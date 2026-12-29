import { describe, expect, test } from 'bun:test'
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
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

function open(profile: string, limit?: number) {
  const store = new DelegationRecoveryStore(profile, { count: 0 }, readCounter, limit)
  return { store, [Symbol.dispose]: () => store.close() }
}
