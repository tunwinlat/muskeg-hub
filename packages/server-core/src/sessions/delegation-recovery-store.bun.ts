// Bun-only persistence for the isolated recovery candidate. Do not import from
// Electron or wire into bootstrap until the instance's filesystem boundary is qualified.
import { Database } from 'bun:sqlite'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs'
import type { BigIntStats } from 'node:fs'
import { join, resolve } from 'node:path'
import { DELEGATION_RECOVERY_DIRECTORY } from '@craft-agent/shared/config/paths'

const VERSION = 1
const DEFAULT_LIMIT = 8 * 1024 * 1024
const DB_NAME = 'authority.sqlite'
const AUTHORITY_SCHEMA = 'CREATE TABLE authority (id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL) STRICT'

type OpenMode = 'existing' | 'provision' | 'open-or-provision'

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

  constructor(
    profile: string,
    initial: T,
    private readonly parse: (value: unknown) => T,
    private readonly byteLimit = DEFAULT_LIMIT,
    mode: OpenMode = 'open-or-provision',
  ) {
    if (process.platform !== 'linux' || !process.getuid) throw new Error('Delegation recovery storage unavailable')
    if (!Number.isSafeInteger(byteLimit) || byteLimit < 1 || byteLimit > DEFAULT_LIMIT) {
      throw new Error('Invalid delegation recovery storage limit')
    }
    this.profile = resolve(profile)
    if (this.profile !== realpathSync(this.profile)) throw new Error('Delegation recovery requires a canonical profile')
    this.profileStat = checkIdentity(this.profile, true)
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
          this.db.exec('PRAGMA user_version = 1')
        } else if (initialized !== VERSION) {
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
    if (version?.user_version !== VERSION) throw new Error('Unsupported delegation recovery storage version')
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
