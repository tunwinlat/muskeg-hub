import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WindowsInstallerOperationGrants, type InstallerGrantBinding } from './windows-installer-operation-grants.ts'

const original: InstallerGrantBinding = { operationId: 'operation', workspaceId: 'canonical-workspace',
  attachmentGeneration: 'attachment-1', provider: 'muse', action: 'install', catalogRevision: 'revision-7', expectedGeneration: 3 }
function fixture() {
  let current = { ...original }
  let time = 100
  const peer = {}, other = {}, controller = new AbortController()
  const grants = new WindowsInstallerOperationGrants({
    resolve: () => current,
    current: (binding, candidate) => candidate === peer && Object.keys(original).every(key =>
      binding[key as keyof InstallerGrantBinding] === current[key as keyof InstallerGrantBinding]),
    now: () => time,
  })
  return { grants, peer, other, controller, set: (value: InstallerGrantBinding) => { current = { ...value } },
    time: (value: number) => { time = value }, issue: () => grants.issue(peer, controller.signal, 50)! }
}

test('trusted exact operation is consumed before dispatch, and cannot be issued or dispatched twice', () => {
  const f = fixture(), id = f.issue()
  assert.ok(id)
  assert.equal(f.grants.issue(f.peer, f.controller.signal, 50), undefined)
  let calls = 0
  assert.equal(f.grants.dispatch(id, f.peer, binding => {
    calls++
    assert.deepEqual(binding, original)
    assert.ok(Object.isFrozen(binding))
    assert.equal(f.grants.dispatch(id, f.peer, () => { calls++ }), 'refused')
  }), 'dispatched')
  assert.equal(calls, 1)
  assert.equal(f.grants.dispatch(id, f.peer, () => { calls++ }), 'refused')
  assert.equal(f.grants.status(id, f.other), undefined)
  assert.equal(f.grants.lost(id, f.other), false)
  assert.equal(f.grants.lost(id, f.peer), true)
  assert.equal(f.grants.status(id, f.peer), 'uncertain')
})

test('all trusted binding changes and foreign peers refuse side effects', () => {
  for (const [key, value] of Object.entries({ operationId: 'other', workspaceId: 'other', attachmentGeneration: 'other',
    provider: 'antigravity', action: 'update', catalogRevision: 'other', expectedGeneration: 4 })) {
    const f = fixture(), id = f.issue()
    f.set({ ...original, [key]: value })
    let calls = 0
    assert.equal(f.grants.dispatch(id, f.peer, () => { calls++ }), 'cancelled', key)
    assert.equal(calls, 0, key)
  }
  const f = fixture(), id = f.issue()
  assert.equal(f.grants.dispatch(id, f.other, () => assert.fail()), 'refused')
  assert.equal(f.grants.status(id, f.peer), 'issued')
})

test('abort, expiry, clock rollback, dispatch loss and thrown authorization fail closed', () => {
  const cancelled = fixture(), id = cancelled.issue()
  cancelled.controller.abort()
  assert.equal(cancelled.grants.dispatch(id, cancelled.peer, () => assert.fail()), 'refused')
  assert.equal(cancelled.grants.status(id, cancelled.peer), 'cancelled')
  const expired = fixture(), expiryId = expired.issue()
  expired.time(150)
  assert.equal(expired.grants.dispatch(expiryId, expired.peer, () => assert.fail()), 'expired')
  const rollback = fixture(), rollbackId = rollback.issue()
  rollback.time(99)
  assert.equal(rollback.grants.dispatch(rollbackId, rollback.peer, () => assert.fail()), 'expired')
  const failed = fixture(), failedId = failed.issue()
  assert.equal(failed.grants.dispatch(failedId, failed.peer, () => { throw Error('transport lost') }), 'uncertain')
  const running = fixture(), runningId = running.issue()
  assert.equal(running.grants.dispatch(runningId, running.peer, () => running.controller.abort()), 'uncertain')
  const invalid = new WindowsInstallerOperationGrants({ resolve: () => original, current: () => { throw Error('no state') }, now: () => 1 })
  assert.equal(invalid.issue({}, new AbortController().signal, 10), undefined)
})

test('reentrant trusted current callback cannot dispatch twice', () => {
  const peer = {}, signal = new AbortController().signal
  let id = '', enter = false, calls = 0
  const grants = new WindowsInstallerOperationGrants({ resolve: () => original, now: () => 10,
    current: () => { if (enter) { enter = false; grants.dispatch(id, peer, () => { calls++ }) } return true } })
  id = grants.issue(peer, signal, 10)!
  enter = true
  assert.equal(grants.dispatch(id, peer, () => { calls++ }), 'dispatched')
  assert.equal(calls, 1)
})

test('attachment loss after dispatch quarantines its outcome', () => {
  const f = fixture(), id = f.issue()
  assert.equal(f.grants.dispatch(id, f.peer, () => {}), 'dispatched')
  f.set({ ...original, attachmentGeneration: 'replaced' })
  f.grants.revokeStale()
  assert.equal(f.grants.status(id, f.peer), 'uncertain')
  assert.equal(f.grants.dispatch(id, f.peer, () => assert.fail()), 'refused')
})

test('async dispatch cannot silently establish a successful dispatch', async () => {
  const f = fixture(), id = f.issue()
  assert.equal(f.grants.dispatch(id, f.peer, async () => { throw Error('late failure') }), 'uncertain')
  await Promise.resolve()
  assert.equal(f.grants.status(id, f.peer), 'uncertain')
})

test('final clock cannot reenter dispatch or overwrite revocation', () => {
  for (const mode of ['reenter', 'cancel', 'stale', 'expire'] as const) {
    const peer = {}, controller = new AbortController()
    let clockCalls = 0, current = true, starts = 0, id = ''
    let inner: string | undefined
    const grants = new WindowsInstallerOperationGrants({
      resolve: () => original,
      current: () => current,
      now: () => {
        clockCalls++
        if (clockCalls === 3) {
          if (mode === 'reenter') inner = grants.dispatch(id, peer, () => { starts++ })
          if (mode === 'cancel') controller.abort()
          if (mode === 'stale') { current = false; grants.revokeStale() }
          if (mode === 'expire') return 60
        }
        return 10
      },
    })
    id = grants.issue(peer, controller.signal, 50)!
    const result = grants.dispatch(id, peer, () => { starts++ })
    if (mode === 'reenter') {
      assert.equal(inner, 'refused')
      assert.equal(result, 'dispatched')
      assert.equal(starts, 1)
    } else {
      assert.equal(result, mode === 'expire' ? 'expired' : 'cancelled')
      assert.equal(starts, 0)
    }
  }
})
