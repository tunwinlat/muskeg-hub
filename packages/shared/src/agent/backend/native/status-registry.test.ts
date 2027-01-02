import { expect, test } from 'bun:test'
import { closeSync, fsyncSync, mkdtempSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decodeStatusSnapshot, DurableStatusRegistry, encodeStatusSnapshot, type DurableStatusSnapshot, type TrustedDrainReceipt, type TrustedStatusStore } from './status-registry.ts'

// Disposable synthetic store only: no authentication, Windows locking or
// reparse protection. Production must supply a separately trusted native store.
class FixtureStore implements TrustedStatusStore {
  readonly dir = mkdtempSync(join(tmpdir(), 'native-status-registry-'))
  fail = false
  failAfterPublish = false
  constructor() { writeFileSync(join(this.dir, 'current'), JSON.stringify({ version: 1, unresolved: [], used: [] })) }
  async read() { return decodeStatusSnapshot(readFileSync(join(this.dir, 'current'))) }
  async consumeVerifiedDrain(token: unknown) { return token as TrustedDrainReceipt }
  async commit(snapshot: DurableStatusSnapshot) {
    const fd = openSync(join(this.dir, 'pending'), 'wx', 0o600)
    try { writeFileSync(fd, encodeStatusSnapshot(snapshot)); fsyncSync(fd) } finally { closeSync(fd) }
    if (this.fail) throw new Error('interrupted before publish')
    renameSync(join(this.dir, 'pending'), join(this.dir, 'current'))
    if (this.failAfterPublish) throw new Error('acknowledgement lost')
    // Node cannot portably fsync a directory on Windows. This synthetic store
    // tests transaction decisions, not native crash durability.
    if (process.platform !== 'win32') {
      const dir = openSync(this.dir, 'r')
      try { fsyncSync(dir) } finally { closeSync(dir) }
    }
  }
}
const scope = { provider: 'muse' as const, workspaceId: 'w', profileId: 'p' }
const a = 'a'.repeat(32), b = 'b'.repeat(32)

test('synthetic reserve, reopen and exact drain preserve the operation fence', async () => {
  const store = new FixtureStore(), first = new DurableStatusRegistry(store)
  await first.open()
  expect(await Promise.all([first.reserve(scope, a), first.reserve(scope, b)])).toEqual([true, false])
  const reopened = new DurableStatusRegistry(store)
  expect((await reopened.open()).unresolved).toEqual([{ scope, launchId: a }])
  expect(await reopened.reserve(scope, b)).toBe(false)
  expect(await reopened.settle({ kind: 'Drained', scope, launchId: b })).toBe(false)
  expect(await reopened.settle({ kind: 'Drained', scope, launchId: a })).toBe(true)
  expect(await reopened.reserve(scope, a)).toBe(false)
  expect(await reopened.reserve(scope, b)).toBe(true)
  const afterSecondRestart = new DurableStatusRegistry(store)
  expect((await afterSecondRestart.open()).unresolved).toEqual([{ scope, launchId: b }])
  expect(await afterSecondRestart.reserve({ ...scope, profileId: 'other' }, a)).toBe(false)
})

test('malformed persisted state prevents opening', async () => {
  const store = new FixtureStore()
  writeFileSync(join(store.dir, 'current'), '{"version":1,"unresolved":[],"used":["bad"]}')
  const registry = new DurableStatusRegistry(store)
  expect(await registry.open().catch(() => false)).toBe(false)
  expect(await registry.reserve(scope, a).catch(() => false)).toBe(false)
})

test('queued reservation snapshots caller scope before it can be mutated', async () => {
  const store = new FixtureStore()
  const commit = store.commit.bind(store)
  let release!: () => void, entered!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  const started = new Promise<void>(resolve => { entered = resolve })
  let first = true
  store.commit = async snapshot => {
    if (first) { first = false; entered(); await blocked }
    await commit(snapshot)
  }
  const registry = new DurableStatusRegistry(store)
  await registry.open()
  const pending = registry.reserve(scope, a)
  await started
  const mutable = { ...scope, profileId: 'original' }
  const queued = registry.reserve(mutable, b)
  mutable.profileId = 'changed'
  release()
  expect(await pending).toBe(true)
  expect(await queued).toBe(true)
  const reopened = new DurableStatusRegistry(store)
  const records = (await reopened.open()).unresolved
  expect(records.find(record => record.launchId === b)?.scope.profileId).toBe('original')
})

test('settlement commits the verified receipt snapshot even if its object changes', async () => {
  const store = new FixtureStore(), registry = new DurableStatusRegistry(store)
  await registry.open()
  expect(await registry.reserve(scope, a)).toBe(true)
  const commit = store.commit.bind(store)
  let release!: () => void, entered!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  const started = new Promise<void>(resolve => { entered = resolve })
  store.commit = async snapshot => { entered(); await blocked; await commit(snapshot) }
  const receipt = { kind: 'Drained' as const, scope: { ...scope }, launchId: a }
  const pending = registry.settle(receipt)
  await started
  receipt.scope.profileId = 'changed'
  receipt.launchId = b
  release()
  expect(await pending).toBe(true)
  expect((await new DurableStatusRegistry(store).open()).unresolved).toEqual([])
})

test('lost acknowledgement after publication cannot open a duplicate scope', async () => {
  const store = new FixtureStore(), first = new DurableStatusRegistry(store)
  await first.open()
  store.failAfterPublish = true
  expect(await first.reserve(scope, a).catch(() => false)).toBe(false)
  const reopened = new DurableStatusRegistry(store)
  expect((await reopened.open()).unresolved).toEqual([{ scope, launchId: a }])
  expect(await reopened.reserve(scope, b)).toBe(false)
})

test('interrupted publication closes the instance and reopen keeps committed holds', async () => {
  const store = new FixtureStore(), first = new DurableStatusRegistry(store)
  await first.open()
  expect(await first.reserve(scope, a)).toBe(true)
  store.fail = true
  expect(await first.settle({ kind: 'Drained', scope, launchId: a }).catch(() => false)).toBe(false)
  expect(await first.reserve({ ...scope, profileId: 'other' }, b).catch(() => false)).toBe(false)
  const reopened = new DurableStatusRegistry(store)
  expect((await reopened.open()).unresolved).toEqual([{ scope, launchId: a }])
  expect(await reopened.reserve(scope, b)).toBe(false)
})
