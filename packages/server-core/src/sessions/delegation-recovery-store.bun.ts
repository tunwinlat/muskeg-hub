// Bun-only persistence. The standalone and Electron entry points do not select an operator store.
import { Database } from 'bun:sqlite'
import { spawnSync } from 'node:child_process'
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync,
  readdirSync, realpathSync, statfsSync, writeFileSync } from 'node:fs'
import type { BigIntStats } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { DELEGATION_RECOVERY_DIRECTORY, DELEGATION_RECOVERY_FENCE } from '@craft-agent/shared/config/paths'
import { assertPrototypeDelegationRecovery } from './delegation-recovery-profile.ts'

const PROTOTYPE_VERSION = 1
const OPERATOR_VERSION = 2
const DEFAULT_LIMIT = 8 * 1024 * 1024
const DB_NAME = 'authority.sqlite'
const AUTHORITY_SCHEMA = 'CREATE TABLE authority (id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL) STRICT'
const OPERATOR_ACCESS = Symbol('protected operator access')
const EXT_FILESYSTEM = 0xef53n
const SEAL_BYTES = 4096

type OpenMode = 'existing' | 'provision' | 'open-or-provision'
type OperatorAccess = { key: typeof OPERATOR_ACCESS; check: () => void }

function checkIdentity(path: string, directory: boolean): BigIntStats {
  const stat = lstatSync(path, { bigint: true })
  const mode = directory ? 0o700n : 0o600n
  const validType = directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n
  if (!validType || stat.uid !== BigInt(process.getuid!()) || (stat.mode & 0o7777n) !== mode) {
    throw new Error('Unsafe delegation recovery storage identity')
  }
  return stat
}

function checkSameFile(before: BigIntStats, after: BigIntStats): void {
  if (before.dev !== after.dev || before.ino !== after.ino) {
    throw new Error('Delegation recovery storage was replaced')
  }
}

function ignoreMissing(error: unknown): void {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
}

function checkSideFiles(databasePath: string): void {
  // DELETE journal mode can retain this file after an interrupted transaction.
  try {
    checkIdentity(databasePath + '-journal', false)
  } catch (error) {
    ignoreMissing(error)
  }
  for (const suffix of ['-wal', '-shm']) {
    try {
      lstatSync(databasePath + suffix)
      throw new Error('Unexpected delegation recovery storage side file')
    } catch (error) {
      ignoreMissing(error)
    }
  }
}

/**
 * The caller validates the snapshot and decides when provisioning is authorized.
 * The default supports isolated fixture callers. Startup should require 'existing'.
 * Path checks detect stable identity changes and require a trusted filesystem boundary
 * that prevents concurrent mutation by untrusted processes, including same-UID runtimes.
 */
export class DelegationRecoveryStore<T> {
  private readonly db: Database
  private readonly profile: string
  private readonly dir: string
  private readonly path: string
  private readonly profileStat: BigIntStats
  private readonly dirStat: BigIntStats
  private readonly dbStat: BigIntStats
  private readonly version: number

  constructor(
    profile: string,
    initial: T,
    private readonly parse: (value: unknown) => T,
    private readonly byteLimit = DEFAULT_LIMIT,
    mode: OpenMode = 'open-or-provision',
    private readonly operator?: OperatorAccess,
  ) {
    if (process.platform !== 'linux' || !process.getuid) throw new Error('Delegation recovery storage unavailable')
    if (!Number.isSafeInteger(byteLimit) || byteLimit < 1 || byteLimit > DEFAULT_LIMIT) {
      throw new Error('Invalid delegation recovery storage limit')
    }
    this.profile = resolve(profile)
    if (this.profile !== realpathSync(this.profile)) throw new Error('Delegation recovery requires a canonical profile')
    this.profileStat = checkIdentity(this.profile, true)
    if (operator && (operator.key !== OPERATOR_ACCESS || mode === 'open-or-provision')) {
      throw new Error('Invalid operator recovery access')
    }
    this.version = operator ? OPERATOR_VERSION : PROTOTYPE_VERSION
    if (!operator) assertPrototypeDelegationRecovery(this.profile)
    this.dir = join(this.profile, DELEGATION_RECOVERY_DIRECTORY)
    // An existing directory may be evidence of interrupted provisioning or lost state.
    let provisioned = false
    if (mode === 'provision' || mode === 'open-or-provision') {
      try {
        mkdirSync(this.dir, { mode: 0o700 })
        provisioned = true
      } catch (error) {
        if (mode === 'provision' || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    } else if (mode !== 'existing') {
      throw new Error('Invalid delegation recovery open mode')
    }
    this.dirStat = checkIdentity(this.dir, true)
    this.path = join(this.dir, DB_NAME)
    checkSideFiles(this.path)
    if (provisioned) {
      const fd = openSync(this.path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)
      try {
        this.dbStat = fstatSync(fd, { bigint: true })
      } finally {
        closeSync(fd)
      }
    } else {
      this.dbStat = checkIdentity(this.path, false)
    }
    this.checkStorage()
    this.db = new Database(this.path, { readwrite: true, strict: true })
    try {
      this.db.exec('PRAGMA busy_timeout = 1000')
      this.db.exec('PRAGMA trusted_schema = OFF')
      this.db.exec('PRAGMA synchronous = FULL')
      const journal = this.db.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get()
      if (journal?.journal_mode !== 'delete') throw new Error('Unexpected delegation recovery journal mode')
      this.db.transaction(() => {
        this.checkStorage()
        const initialized = this.db.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version
        if (initialized === 0 && provisioned) {
          this.db.exec(AUTHORITY_SCHEMA)
          this.db.query('INSERT INTO authority (id, body) VALUES (1, ?)').run(this.serialize(initial))
          this.db.exec(`PRAGMA user_version = ${this.version}`)
        } else if (initialized !== this.version) {
          throw new Error('Unsupported delegation recovery storage version')
        }
        // Only this store emits the versioned DDL, so require its exact persisted form.
        const schema = this.db.query<{ type: string; name: string; tbl_name: string; sql: string }, []>(
          'SELECT type, name, tbl_name, sql FROM main.sqlite_schema LIMIT 2',
        ).all()
        const [table] = schema
        if (schema.length !== 1 || table?.type !== 'table' || table.name !== 'authority'
          || table.tbl_name !== 'authority' || table.sql !== AUTHORITY_SCHEMA) {
          throw new Error('Unexpected delegation recovery storage schema')
        }
        this.read()
      }).immediate()
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  private checkStorage(): void {
    this.operator?.check()
    if (realpathSync(this.profile) !== this.profile) throw new Error('Delegation recovery profile was replaced')
    checkSameFile(this.profileStat, checkIdentity(this.profile, true))
    checkSameFile(this.dirStat, checkIdentity(this.dir, true))
    checkSameFile(this.dbStat, checkIdentity(this.path, false))
    checkSideFiles(this.path)
  }

  private serialize(value: T): string {
    const body = JSON.stringify(this.parse(value))
    if (typeof body !== 'string' || Buffer.byteLength(body) > this.byteLimit) {
      throw new Error('Delegation recovery storage capacity exceeded')
    }
    return body
  }

  read(): T {
    this.checkStorage()
    const version = this.db.query<{ user_version: number }, []>('PRAGMA user_version').get()
    if (version?.user_version !== this.version) throw new Error('Unsupported delegation recovery storage version')
    const snapshot = this.db.query<{ body: string }, [number]>(
      'SELECT body FROM authority WHERE id = 1 AND length(CAST(body AS BLOB)) <= ?',
    ).get(this.byteLimit)
    if (!snapshot) throw new Error('Missing or oversized delegation recovery state')
    const state = this.parse(JSON.parse(snapshot.body))
    this.checkStorage()
    return state
  }

  replace(update: (current: T) => T): void {
    this.checkStorage()
    this.db.transaction(() => {
      const body = this.serialize(update(this.read()))
      this.checkStorage()
      this.db.query('UPDATE authority SET body = ? WHERE id = 1').run(body)
    }).immediate()
  }

  close(): void {
    this.db.close()
  }
}

function acquireOperatorLease(profile: string) {
  if (process.platform !== 'linux' || !process.getuid || process.getuid() !== process.geteuid?.()) {
    throw new Error('Operator recovery requires a Linux process without setuid elevation')
  }
  if (!isAbsolute(profile) || resolve(profile) !== profile || realpathSync(profile) !== profile) {
    throw new Error('Operator recovery requires an absolute canonical profile')
  }
  if (statfsSync(profile, { bigint: true }).type !== EXT_FILESYSTEM) {
    throw new Error('Operator recovery requires a qualified local ext filesystem')
  }
  for (let ancestor = dirname(profile); ; ancestor = dirname(ancestor)) {
    if ((lstatSync(ancestor, { bigint: true }).mode & 0o022n) !== 0n) {
      throw new Error('Operator recovery ancestor is writable by other users')
    }
    if (ancestor === dirname(ancestor)) break
  }
  const identity = checkIdentity(profile, true)
  const fd = openSync(profile, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  let closed = false
  const check = () => {
    if (closed) throw new Error('Operator recovery lease is closed')
    if (realpathSync(profile) !== profile) throw new Error('Operator recovery profile was replaced')
    checkSameFile(identity, checkIdentity(profile, true))
  }
  try {
    checkSameFile(identity, fstatSync(fd, { bigint: true }))
    // flock locks the open file description, which the parent retains after
    // the helper exits. The kernel releases it even if the owner is killed.
    const acquired = spawnSync('/usr/bin/flock', ['-n', '-x', '-E', '75', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd],
      env: {},
      timeout: 2000,
    })
    if (acquired.status === 75) throw new Error('Operator recovery already has a writer')
    if (acquired.error || acquired.status !== 0) throw new Error('Unable to acquire the operator recovery lease')
    check()
  } catch (error) {
    closeSync(fd)
    throw error
  }
  return {
    check,
    sync: () => fsyncSync(fd),
    close: () => {
      if (closed) return
      closed = true
      closeSync(fd)
    },
  }
}

function sealFor(profile: string, fence: BigIntStats): string {
  const directory = join(profile, DELEGATION_RECOVERY_DIRECTORY)
  const fingerprint = ({ dev, ino, birthtimeNs }: BigIntStats) => {
    if (ino <= 0n || birthtimeNs <= 0n) throw new Error('Operator recovery cannot identify a filesystem entry')
    return [String(dev), String(ino), String(birthtimeNs)]
  }
  return JSON.stringify({
    version: OPERATOR_VERSION,
    profile: fingerprint(checkIdentity(profile, true)),
    directory: fingerprint(checkIdentity(directory, true)),
    database: fingerprint(checkIdentity(join(directory, DB_NAME), false)),
    fence: fingerprint(fence),
  }) + '\n'
}

function assertOperatorSeal(profile: string): void {
  const path = join(profile, DELEGATION_RECOVERY_FENCE)
  const expected = checkIdentity(path, false)
  if (readdirSync(profile).some(entry => entry !== DELEGATION_RECOVERY_FENCE && entry !== DELEGATION_RECOVERY_DIRECTORY)) {
    throw new Error('Operator recovery profile must remain dedicated')
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = fstatSync(fd, { bigint: true })
    checkSameFile(expected, opened)
    const buffer = Buffer.alloc(SEAL_BYTES)
    const size = readSync(fd, buffer, 0, buffer.length, 0)
    if (size === buffer.length || buffer.subarray(0, size).toString('utf8') !== sealFor(profile, opened)) {
      throw new Error('Operator recovery seal is incomplete, changed or unsupported')
    }
    checkSameFile(opened, checkIdentity(path, false))
  } finally {
    closeSync(fd)
  }
}

/** A failed or interrupted provision leaves its fence in place for manual disposition. */
export function provisionOperatorDelegationRecovery<T>(profile: string, initial: T, parse: (value: unknown) => T): void {
  const lease = acquireOperatorLease(profile)
  try {
    if (readdirSync(profile).length) throw new Error('Operator recovery provisioning requires an empty profile')
    const path = join(profile, DELEGATION_RECOVERY_FENCE)
    const fence = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)
    try {
      const identity = checkIdentity(path, false)
      checkSameFile(identity, fstatSync(fence, { bigint: true }))
      fsyncSync(fence)
      lease.sync()
      const store = new DelegationRecoveryStore(profile, initial, parse, DEFAULT_LIMIT, 'provision',
        { key: OPERATOR_ACCESS, check: lease.check })
      try {
        lease.check()
        checkSameFile(identity, checkIdentity(path, false))
        const directory = openSync(join(profile, DELEGATION_RECOVERY_DIRECTORY),
          constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
        try {
          fsyncSync(directory)
        } finally {
          closeSync(directory)
        }
        writeFileSync(fence, sealFor(profile, identity))
        fsyncSync(fence)
        lease.sync()
        assertOperatorSeal(profile)
      } finally {
        store.close()
      }
    } finally {
      closeSync(fence)
    }
  } finally {
    lease.close()
  }
}

/** Opens existing operator authority under a process-lifetime lease, with no provision fallback. */
export function openOperatorDelegationRecovery<T>(profile: string, initial: T, parse: (value: unknown) => T) {
  const lease = acquireOperatorLease(profile)
  try {
    const check = () => {
      lease.check()
      assertOperatorSeal(profile)
    }
    check()
    const store = new DelegationRecoveryStore(profile, initial, parse, DEFAULT_LIMIT, 'existing',
      { key: OPERATOR_ACCESS, check })
    return {
      store,
      close: () => {
        try {
          store.close()
        } finally {
          lease.close()
        }
      },
    }
  } catch (error) {
    lease.close()
    throw error
  }
}
