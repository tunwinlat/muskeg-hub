import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { SyntheticLaunchReceipts, WindowsLaunchGrants } from './windows-launch-grants.ts'
import type { LaunchBinding } from './windows-launch-grants.ts'

const binding: LaunchBinding = {
  userSid: 'S-1-5-21-11-22-33-1001',
  connectionId: 'fixture-connection',
  workspaceId: 'fixture-workspace',
  attachmentGeneration: 'fixture-generation',
  operationId: 'fixture-operation',
  action: 'turn',
  provider: 'muse',
  catalogRevision: 'fixture-catalog',
}

function fixture(capacity = 4, initial = binding) {
  const store = new SyntheticLaunchReceipts({ unresolved: capacity, completed: capacity })
  let now = 0
  let current = initial
  const grants = new WindowsLaunchGrants({
    store,
    now: () => now,
    isAuthorized: candidate => Object.keys(current).every(key =>
      candidate[key as keyof LaunchBinding] === current[key as keyof LaunchBinding]),
    redemptionMs: 10,
    operationMs: 30,
  })
  let resumes = 0
  let stops = 0
  const child = { resume: () => { resumes++; return true }, requestStop: () => { stops++ } }
  const advance = (ms: number) => { now += ms }
  const updateAuthorization = (next: LaunchBinding) => { current = next }
  const counts = () => ({ resumes, stops })
  const issue = (request = initial) => {
    const id = grants.issue(request)
    assert.ok(id)
    return id
  }
  return { grants, store, child, advance, updateAuthorization, counts, issue }
}

test('expires before claim and while suspended preparation is pending', async () => {
  const f = fixture()
  const expired = f.issue()
  f.advance(10)
  assert.equal(await f.grants.redeem(expired, binding, async () => assert.fail('expired')), false)
  const pending = f.issue()
  const ready = Promise.withResolvers<typeof f.child>()
  const attempt = f.grants.redeem(pending, binding, () => ready.promise)
  f.advance(10)
  ready.resolve(f.child)
  assert.equal(await attempt, false)
  assert.deepEqual(f.counts(), { resumes: 0, stops: 1 })
})

test('claims once, refuses foreign binding and replay, and expires a running operation', async () => {
  const status = { ...binding, action: 'status' as const }
  const f = fixture(4, status)
  const id = f.issue()
  for (const other of [
    { ...status, workspaceId: 'foreign' },
    { ...status, operationId: 'foreign-session' },
    { ...status, action: 'login' as const },
  ]) {
    assert.equal(await f.grants.redeem(id, other, async () => assert.fail('wrong binding')), false)
    assert.equal(f.grants.cancel(id, other), false)
  }
  const ready = Promise.withResolvers<typeof f.child>()
  const first = f.grants.redeem(id, status, () => ready.promise)
  assert.equal(await f.grants.redeem(id, status, async () => assert.fail('second claim')), false)
  ready.resolve(f.child)
  assert.equal(await first, true)
  f.advance(10)
  f.grants.expire()
  assert.deepEqual(f.counts(), { resumes: 1, stops: 0 })
  f.advance(20)
  f.grants.expire()
  assert.equal(await f.grants.redeem(id, status, async () => assert.fail('replay')), false)
  assert.deepEqual(f.counts(), { resumes: 1, stops: 1 })
})

test('cancels a pending launch before resume and requests stop of a running launch', async () => {
  const f = fixture()
  const pending = f.issue()
  const ready = Promise.withResolvers<typeof f.child>()
  let signal: AbortSignal | undefined
  const attempt = f.grants.redeem(pending, binding, abort => { signal = abort; return ready.promise })
  assert.equal(f.grants.cancel(pending, binding), true)
  assert.equal(signal?.aborted, true)
  ready.resolve(f.child)
  assert.equal(await attempt, false)
  const running = f.issue()
  assert.equal(await f.grants.redeem(running, binding, async () => f.child), true)
  assert.equal(f.grants.cancel(running, binding), true)
  assert.equal(f.grants.cancel(running, binding), false)
  assert.deepEqual(f.counts(), { resumes: 1, stops: 2 })
})

test('workspace rotation revokes old attachment grants and requires a fresh launch', async () => {
  const f = fixture()
  const pending = f.issue()
  const running = f.issue()
  const ready = Promise.withResolvers<typeof f.child>()
  const attempt = f.grants.redeem(pending, binding, () => ready.promise)
  assert.equal(await f.grants.redeem(running, binding, async () => f.child), true)
  const newBinding = { ...binding, workspaceId: 'new-workspace', attachmentGeneration: 'new-generation' }
  f.updateAuthorization(newBinding)
  f.grants.revokeAttachment(binding.connectionId, binding.attachmentGeneration)
  ready.resolve(f.child)
  assert.equal(await attempt, false)
  assert.equal(f.grants.issue(binding), undefined)
  assert.equal(f.grants.recover(running, newBinding), undefined)
  assert.ok(f.grants.issue(newBinding))
  assert.deepEqual(f.counts(), { resumes: 1, stops: 2 })
})

test('checks the current authorization immediately before resume', async () => {
  const f = fixture()
  const id = f.issue()
  const ready = Promise.withResolvers<typeof f.child>()
  const attempt = f.grants.redeem(id, binding, () => ready.promise)
  f.updateAuthorization({ ...binding, operationId: 'other-operation' })
  ready.resolve(f.child)
  assert.equal(await attempt, false)
  assert.deepEqual(f.counts(), { resumes: 0, stops: 1 })
})

test('refuses resume when the authorization recheck reaches the deadline', async () => {
  let now = 0
  let authorizations = 0
  let stops = 0
  const grants = new WindowsLaunchGrants({
    store: { reserve: () => true, find: () => undefined, settle: () => false },
    now: () => now,
    isAuthorized() {
      if (++authorizations === 3) now = 10
      return true
    },
    redemptionMs: 10,
    operationMs: 30,
  })
  const id = grants.issue(binding)
  assert.ok(id)
  const result = await grants.redeem(id, binding, async () => ({
    resume: () => assert.fail('deadline elapsed during the authorization check'),
    requestStop: () => { stops++ },
  }))
  assert.equal(result, false)
  assert.equal(stops, 1)
})

test('bounded storage refuses new work while cancellation awaits drain evidence', async () => {
  const f = fixture(1)
  const id = f.issue()
  assert.equal(await f.grants.redeem(id, binding, async () => f.child), true)
  assert.equal(f.grants.cancel(id, binding), true)
  assert.equal(f.grants.issue(binding), undefined)
  assert.equal(f.grants.recover(id, binding)?.state, 'unresolved')
  assert.equal(f.grants.reportDrain(id, 'completed'), true)
  assert.equal(f.grants.recover(id, binding)?.state, 'completed')
  assert.ok(f.grants.issue(binding))
  const unavailable = new WindowsLaunchGrants({
    store: {
      reserve() { throw new Error('unavailable') },
      find() { throw new Error('unavailable') },
      settle() { throw new Error('unavailable') },
    },
    now: () => 0,
    isAuthorized: () => true,
    redemptionMs: 10,
    operationMs: 30,
  })
  assert.equal(unavailable.issue(binding), undefined)
  assert.equal(unavailable.recover(id, binding), undefined)
})

test('a fresh process can read the persisted receipt but cannot redeem the old launch ID', async () => {
  const f = fixture(2)
  const id = f.issue()
  const pending = f.issue()
  assert.equal(await f.grants.redeem(id, binding, async () => f.child), true)
  const root = mkdtempSync(join(tmpdir(), 'muskeg-launch-grants-'))
  const path = join(root, 'receipts.json')
  writeFileSync(path, JSON.stringify([f.store.find(id), f.store.find(pending)]), { flag: 'wx', mode: 0o600, flush: true })
  const proof = String.raw`
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    const { WindowsLaunchGrants } = await import(process.argv[1]);
    const receipts = JSON.parse(readFileSync(process.argv[2], "utf8"));
    const [used, unclaimed] = receipts;
    const current = { ...used.binding, connectionId: "fresh-connection", attachmentGeneration: "fresh-generation" };
    const grants = new WindowsLaunchGrants({
      store: { reserve: () => false, find: id => receipts.find(receipt => receipt.id === id), settle: () => false },
      now: () => 0, isAuthorized: request => request === current, redemptionMs: 10, operationMs: 30,
    });
    for (const receipt of [used, unclaimed]) {
      assert.deepEqual(grants.recover(receipt.id, current), receipt);
      const prepare = async () => assert.fail("replay after restart");
      assert.equal(await grants.redeem(receipt.id, current, prepare), false);
      assert.equal(await grants.redeem(receipt.id, receipt.binding, prepare), false);
    }
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', proof,
    new URL('./windows-launch-grants.ts', import.meta.url).href, path], { encoding: 'utf8', timeout: 15000 })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(f.store.find(id)?.state, 'unresolved')
  assert.equal(f.store.find(pending)?.state, 'unresolved')
})

test('320 completed status requests rotate without displacing unresolved data or stopping a long turn', async () => {
  let now = 0
  const store = new SyntheticLaunchReceipts({ unresolved: 4, completed: 256 })
  const grants = new WindowsLaunchGrants({
    store, now: () => now, redemptionMs: 30_000, operationMs: 60_000,
    isAuthorized: candidate => candidate.workspaceId === binding.workspaceId,
  })
  let turnStopped = false
  const active = grants.issue(binding)
  assert.ok(active)
  assert.equal(await grants.redeem(active, binding, async () => ({
    resume: () => true, requestStop: () => { turnStopped = true },
  })), true)
  assert.equal(grants.reportDrain('unknown', 'completed'), false)
  const missingDrain = grants.issue(binding)
  const quarantined = grants.issue(binding)
  assert.ok(missingDrain && quarantined)
  const process = async () => ({ resume: () => true, requestStop() {} })
  for (const id of [missingDrain, quarantined]) {
    assert.equal(await grants.redeem(id, binding, process), true)
    assert.equal(grants.cancel(id, binding), true)
  }
  assert.equal(grants.reportDrain(quarantined, 'quarantined'), true)
  assert.equal(grants.reportDrain(quarantined, 'completed'), false)
  const completed: { id: string; status: LaunchBinding }[] = []
  for (let index = 0; index < 320; index++) {
    const status: LaunchBinding = { ...binding, action: 'status', operationId: 'status-' + index }
    const id = grants.issue(status)
    assert.ok(id)
    assert.equal(await grants.redeem(id, status, process), true)
    assert.equal(grants.reportDrain(id, 'completed'), true)
    completed.push({ id, status })
    now += 8_000
    grants.expire()
    assert.equal(grants.recover(active, binding)?.state, 'unresolved')
  }
  assert.ok(now > 40 * 60_000)
  assert.equal(turnStopped, false)
  assert.equal(store.find(missingDrain)?.state, 'unresolved')
  assert.equal(store.find(quarantined)?.state, 'quarantined')
  assert.equal(completed.filter(({ id }) => store.find(id)).length, 256)
  const oldest = completed[0]!
  assert.equal(grants.recover(oldest.id, oldest.status), undefined)
  assert.equal(await grants.redeem(oldest.id, oldest.status, async () => assert.fail('evicted ID replay')), false)
  assert.equal(grants.cancel(active, binding), true)
  assert.equal(turnStopped, true)
  assert.equal(grants.recover(active, binding)?.state, 'unresolved')
  assert.equal(grants.reportDrain(active, 'completed'), true)
})
