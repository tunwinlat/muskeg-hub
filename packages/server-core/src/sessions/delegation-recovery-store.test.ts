import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DelegationRecoveryStore } from './delegation-recovery-store.bun.ts'

function readCounter(input: unknown): { count: number } {
  if (typeof input !== 'object' || !input || !('count' in input)
    || typeof input.count !== 'number' || !Number.isSafeInteger(input.count) || input.count < 0) {
    throw new Error('Invalid synthetic recovery state')
  }
  return { count: input.count }
}

const createProfile = () => mkdtempSync(join(realpathSync(tmpdir()), 'delegation-store-'))

describe.skipIf(process.platform !== 'linux')('protected recovery persistence', () => {
  test('opens committed state through independent handles and rolls back rejected updates', () => {
    const profile = createProfile()
    using first = open(profile, 20)
    first.store.replace(({ count }) => ({ count: count + 1 }))
    using second = open(profile, 20)
    expect(second.store.read()).toEqual({ count: 1 })
    expect(() => second.store.replace(() => ({ count: -1 }))).toThrow('Invalid synthetic recovery state')
    expect(first.store.read()).toEqual({ count: 1 })
    second.store.replace(({ count }) => ({ count: count + 1 }))
    expect(first.store.read()).toEqual({ count: 2 })
    expect(lstatSync(join(profile, '.delegation-recovery')).mode & 0o777).toBe(0o700)
    expect(lstatSync(join(profile, '.delegation-recovery', 'authority.sqlite')).mode & 0o777).toBe(0o600)
  })

  test('refuses oversized updates without advancing durable state', () => {
    const profile = createProfile()
    using first = open(profile, 11)
    expect(() => first.store.replace(() => ({ count: 10 }))).toThrow('storage capacity exceeded')
    using second = open(profile, 11)
    expect(second.store.read()).toEqual({ count: 0 })
  })

  test('refuses to initialize a pre-existing empty database', () => {
    const profile = createProfile()
    const directory = join(profile, '.delegation-recovery')
    mkdirSync(directory, { mode: 0o700 })
    writeFileSync(join(directory, 'authority.sqlite'), '', { mode: 0o600 })
    expect(() => open(profile)).toThrow('Unsupported delegation recovery storage version')
  })

  test('requires an existing store when requested and provisions only a fresh directory', () => {
    const profile = createProfile()
    const directory = join(profile, '.delegation-recovery')
    expect(() => open(profile, undefined, 'existing')).toThrow('ENOENT')
    expect(existsSync(directory)).toBe(false)
    const database = join(directory, 'authority.sqlite')
    {
      using first = open(profile, undefined, 'provision')
      first.store.replace(() => ({ count: 1 }))
      expect(() => open(profile, undefined, 'provision')).toThrow('EEXIST')
      using second = open(profile, undefined, 'existing')
      expect(second.store.read()).toEqual({ count: 1 })
    }
    renameSync(database, join(directory, 'saved.sqlite'))
    expect(() => open(profile, undefined, 'existing')).toThrow('ENOENT')
    expect(() => open(profile)).toThrow('ENOENT')
    expect(existsSync(database)).toBe(false)
  })

  test.each([
    'ALTER TABLE authority ADD COLUMN extra TEXT',
    'CREATE TRIGGER extra AFTER UPDATE ON authority BEGIN SELECT 1; END',
    'CREATE INDEX extra ON authority (body)',
    'CREATE TABLE extra (id INTEGER)',
    "ALTER TABLE authority RENAME TO snapshots; CREATE VIEW authority AS SELECT id, body FROM snapshots",
    'DROP TABLE authority; CREATE TABLE authority (id INTEGER PRIMARY KEY, body TEXT NOT NULL);'
      + ` INSERT INTO authority VALUES (1, '{"count":0}')`,
  ])('refuses a version 1 database with altered schema (%s)', (change) => {
    const profile = createProfile()
    {
      using first = open(profile)
      expect(first.store.read()).toEqual({ count: 0 })
    }
    const db = new Database(join(profile, '.delegation-recovery', 'authority.sqlite'))
    try {
      db.exec(change)
    } finally {
      db.close()
    }
    expect(() => open(profile, undefined, 'existing')).toThrow('Unexpected delegation recovery storage schema')
  })

  test.each(['-wal', '-shm', '-journal'])('refuses unsafe reserved sidecar %s on open and write', (suffix) => {
    const profile = createProfile()
    using first = open(profile)
    const sidecar = join(profile, '.delegation-recovery', 'authority.sqlite' + suffix)
    if (suffix === '-journal') {
      symlinkSync(join(profile, 'missing'), sidecar)
    } else {
      writeFileSync(sidecar, '', { mode: 0o600 })
    }
    const message = suffix === '-journal' ? 'Unsafe delegation recovery storage identity' : 'Unexpected delegation recovery storage side file'
    expect(() => open(profile, undefined, 'existing')).toThrow(message)
    expect(() => first.store.replace(() => ({ count: 1 }))).toThrow(message)
    expect(lstatSync(sidecar).isSymbolicLink()).toBe(suffix === '-journal')
  })

  test('rejects a replaced database inode even when its bytes and mode match', () => {
    const profile = createProfile()
    using first = open(profile)
    const database = join(profile, '.delegation-recovery', 'authority.sqlite')
    const moved = join(profile, 'moved.sqlite')
    renameSync(database, moved)
    copyFileSync(moved, database)
    expect(() => first.store.read()).toThrow('Delegation recovery storage was replaced')
    expect(() => first.store.replace(() => ({ count: 1 }))).toThrow('Delegation recovery storage was replaced')
  })

  test('refuses a linked database, incorrect modes, and a substituted directory', () => {
    const profile = createProfile()
    using first = open(profile)
    const directory = join(profile, '.delegation-recovery')
    chmodSync(directory, 0o755)
    expect(() => first.store.read()).toThrow('Unsafe delegation recovery storage identity')
    chmodSync(directory, 0o700)
    linkSync(join(directory, 'authority.sqlite'), join(profile, 'linked'))
    expect(() => first.store.read()).toThrow('Unsafe delegation recovery storage identity')
    const moved = join(profile, 'moved')
    renameSync(directory, moved)
    symlinkSync(moved, directory)
    expect(() => open(profile)).toThrow('Unsafe delegation recovery storage identity')
  })
})

function open(profile: string, limit?: number, mode?: ConstructorParameters<typeof DelegationRecoveryStore>[4]) {
  const store = new DelegationRecoveryStore(profile, { count: 0 }, readCounter, limit, mode)
  return { store, [Symbol.dispose]: () => store.close() }
}
