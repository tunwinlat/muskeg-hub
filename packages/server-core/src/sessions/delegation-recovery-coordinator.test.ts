import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DelegationRecoveryStore } from './delegation-recovery-store.bun.ts'
import { DelegationRecoveryCoordinator, emptyCompositeRecoveryState, parseCompositeRecoveryState } from './delegation-recovery-coordinator.ts'

describe.skipIf(process.platform !== 'linux')('composite recovery coordinator', () => {
  test('an interrupted continuation survives restart and cannot reset the wrong registration', () => {
    const profile = mkdtempSync(join(realpathSync(tmpdir()), 'recovery-profile-'))
    const workspace = mkdtempSync(join(realpathSync(tmpdir()), 'recovery-workspace-'))
    for (const id of ['parent', 'child']) mkdirSync(join(workspace, 'sessions', id), { recursive: true })
    const scope = { workspace, parent: 'parent', child: 'child', lifetime: 'interrupted-life' }
    const open = () => new DelegationRecoveryStore(profile, emptyCompositeRecoveryState(), parseCompositeRecoveryState)
    const first = open()
    const recovery = new DelegationRecoveryCoordinator(first)
    recovery.register(scope, 'member', 'original')
    recovery.stageContinuation(workspace, 'parent', 'interrupted', 'original')
    first.close()

    const second = open()
    const reopened = new DelegationRecoveryCoordinator(second)
    const [pending] = reopened.pendingContinuations()
    expect(pending?.continuationId).toBe('interrupted')
    expect(() => reopened.stageContinuation(workspace, 'parent', 'retry', 'original')).toThrow('interrupted')
    expect(() => reopened.resetForUser(workspace, 'parent', 'interrupted', 'new')).toThrow('identity mismatch')
    expect(reopened.get(scope).generation).toBe(0)
    expect(reopened.continuationDirectoryMatches(pending!)).toBe(true)
    reopened.discardContinuation(pending!)
    reopened.stageContinuation(workspace, 'parent', 'accepted', 'original')
    expect(reopened.resetForUser(workspace, 'parent', 'accepted', 'original')).toBe(true)
    expect(reopened.pendingContinuations()).toEqual([])
    expect(reopened.get(scope).generation).toBe(1)
    expect(reopened.resetForUser(workspace, 'parent', 'accepted', 'original')).toBe(false)
    reopened.revokeSession(workspace, 'child')
    expect(() => reopened.get(scope)).toThrow('revoked')
    second.close()
  })

  test('registration loss permanently fences recovered authority, including a reused ID', () => {
    const profile = mkdtempSync(join(realpathSync(tmpdir()), 'recovery-profile-'))
    const workspace = mkdtempSync(join(realpathSync(tmpdir()), 'recovery-workspace-'))
    for (const id of ['parent', 'child']) mkdirSync(join(workspace, 'sessions', id), { recursive: true })
    const scope = { workspace, parent: 'parent', child: 'child', lifetime: 'lifetime' }
    const open = () => new DelegationRecoveryStore(profile, emptyCompositeRecoveryState(), parseCompositeRecoveryState)
    const store = open()
    const recovery = new DelegationRecoveryCoordinator(store)
    recovery.register(scope, 'member', 'original')
    recovery.reconcileRegistrations(new Map([[workspace, 'original']]))
    recovery.preflightContinuation(workspace, 'parent', 'original')
    expect(() => recovery.preflightContinuation(workspace, 'parent', 'other')).toThrow()
    recovery.reconcileRegistrations(new Map())
    store.close()
    const next = open()
    const reopened = new DelegationRecoveryCoordinator(next)
    reopened.reconcileRegistrations(new Map([[workspace, 'original']]))
    expect(() => reopened.get(scope)).toThrow('revoked')
    expect(() => reopened.preflightContinuation(workspace, 'parent', 'original')).toThrow('revoked')
    expect(() => reopened.resetForUser(workspace, 'parent', 'continuation')).toThrow('revoked')
    next.close()
  })

  test('migrates only a preauthorized legacy lifetime and reserves one held identity', () => {
    const profile = mkdtempSync(join(realpathSync(tmpdir()), 'recovery-profile-'))
    const workspace = mkdtempSync(join(realpathSync(tmpdir()), 'recovery-workspace-'))
    for (const id of ['parent', 'ordinary', 'legacy']) mkdirSync(join(workspace, 'sessions', id), { recursive: true })
    const ordinary = { workspace, parent: 'parent', child: 'ordinary', lifetime: 'ordinary-life' }
    const legacy = { ...ordinary, child: 'legacy', lifetime: 'legacy-life' }
    const open = () => new DelegationRecoveryStore(profile, emptyCompositeRecoveryState(), parseCompositeRecoveryState)
    const first = open()
    const recovery = new DelegationRecoveryCoordinator(first)
    recovery.register(ordinary)
    recovery.registerLegacyBinding(legacy)
    expect(recovery.migrateLegacyHeld(ordinary, 'not-authorized', 'workspace hint')).toBe(false)
    expect(recovery.migrateLegacyHeld(legacy, 'protected-new-id', 'legacy hint')).toBe(true)
    first.close()
    const second = open()
    const reopened = new DelegationRecoveryCoordinator(second)
    expect(reopened.migrateLegacyHeld(legacy, 'different-id', 'other text')).toBe(false)
    expect(reopened.get(legacy).outcomes).toEqual([expect.objectContaining({
      id: 'protected-new-id', sequence: 1, decision: 'held', acknowledged: false, charged: false, legacyUnreviewed: true,
    })])
    reopened.acknowledgeHeld(legacy, 'protected-new-id', 1, 0)
    expect(reopened.trimHeldBodies(workspace, 'parent', 0, () => '')).toBe(0)
    expect(reopened.get(legacy).outcomes[0]?.body).toBe('legacy hint')
    expect(reopened.get(ordinary).outcomes).toHaveLength(0)
    second.close()
  })

  test('fences both pending and admitted parent reports without disturbing intent', () => {
    const profile = mkdtempSync(join(realpathSync(tmpdir()), 'recovery-profile-'))
    const workspace = mkdtempSync(join(realpathSync(tmpdir()), 'recovery-workspace-'))
    for (const id of ['parent', 'child']) mkdirSync(join(workspace, 'sessions', id), { recursive: true })
    const scope = { workspace, parent: 'parent', child: 'child', lifetime: 'lifetime' }
    const store = new DelegationRecoveryStore(profile, emptyCompositeRecoveryState(), parseCompositeRecoveryState)
    const recovery = new DelegationRecoveryCoordinator(store)
    recovery.register(scope)
    for (const id of ['intent', 'admission', 'pending']) {
      recovery.reserveNewTurn(scope, id)
      recovery.captureRun(scope, id, 'same')
    }
    recovery.admitWake(scope, 'intent', 1, 0, 'first-card')
    recovery.recordParentDispatchIntent({
      parent: { workspace, parent: 'parent' }, batchId: 'committed-intent',
      entries: [{ scope, outcomeId: 'intent', sequence: 1, generation: 0, cardId: 'first-card' }],
    })
    recovery.admitWake(scope, 'admission', 2, 0, 'second-card')
    expect(recovery.holdParentQueue(workspace, 'parent')).toBe(2)
    expect(recovery.holdParentQueue(workspace, 'parent')).toBe(0)
    expect(recovery.get(scope).outcomes).toEqual([
      expect.objectContaining({ id: 'intent', decision: 'admitted', dispatchBatch: 'committed-intent', charged: true }),
      expect.objectContaining({ id: 'admission', decision: 'held', waitReason: 'queue', cardId: 'second-card', charged: true }),
      expect.objectContaining({ id: 'pending', decision: 'held', charged: false }),
    ])
    store.close()
  })

  test('retains the newest held bodies and persists compact markers atomically', () => {
    const profile = mkdtempSync(join(realpathSync(tmpdir()), 'recovery-profile-'))
    const workspace = mkdtempSync(join(realpathSync(tmpdir()), 'recovery-workspace-'))
    for (const id of ['parent', 'child']) mkdirSync(join(workspace, 'sessions', id), { recursive: true })
    const scope = { workspace, parent: 'parent', child: 'child', lifetime: 'life' }
    const open = () => new DelegationRecoveryStore(profile, emptyCompositeRecoveryState(), parseCompositeRecoveryState)
    let store = open()
    let coordinator = new DelegationRecoveryCoordinator(store)
    coordinator.register(scope)
    for (let n = 1; n <= 22; n++) {
      const id = 'run-' + n
      coordinator.beginRun(scope, n - 1, id)
      coordinator.captureRun(scope, id, 'body number ' + n)
      coordinator.hold(scope, id, n, 0)
      coordinator.acknowledgeHeld(scope, id, n, 0)
    }
    expect(() => coordinator.trimHeldBodies(workspace, 'parent', 20, () => 'x'.repeat(100))).toThrow()
    expect(coordinator.get(scope).outcomes[0]!.bodyRetired).toBeUndefined()
    expect(coordinator.trimHeldBodies(workspace, 'parent', 20, () => 'marker')).toBe(2)
    store.close()
    store = open()
    coordinator = new DelegationRecoveryCoordinator(store)
    const outcomes = coordinator.get(scope).outcomes
    expect(outcomes[0]).toMatchObject({ id: 'run-1', body: 'marker', bodyRetired: true, acknowledged: true })
    expect(outcomes[2]!.body).toBe('body number 3')
    expect(coordinator.trimHeldBodies(workspace, 'parent', 20, () => 'marker')).toBe(0)
    expect(() => coordinator.trimHeldBodies(workspace, 'missing', 20, () => 'marker')).toThrow()
    store.close()
  }, 60_000)
  test('holds only an exact pre-intent queued card and preserves its charge across reopen', () => {
    const profile = mkdtempSync(join(realpathSync(tmpdir()), 'recovery-profile-'))
    const workspace = mkdtempSync(join(realpathSync(tmpdir()), 'recovery-workspace-'))
    for (const id of ['parent', 'child']) mkdirSync(join(workspace, 'sessions', id), { recursive: true })
    const scope = { workspace, parent: 'parent', child: 'child', lifetime: 'life' }
    const open = () => new DelegationRecoveryStore(profile, emptyCompositeRecoveryState(), parseCompositeRecoveryState)
    let store = open()
    let coordinator = new DelegationRecoveryCoordinator(store)
    coordinator.register(scope)
    coordinator.beginRun(scope, 0, 'run')
    coordinator.captureRun(scope, 'run', 'body')
    coordinator.admitWake(scope, 'run', 1, 0, 'card')
    expect(() => coordinator.deferAdmission(scope, 'wrong', 1, 0)).toThrow()
    expect(() => coordinator.deferAdmission(scope, 'run', 1, 1)).toThrow()
    coordinator.deferAdmission(scope, 'run', 1, 0)
    store.close()
    store = open()
    coordinator = new DelegationRecoveryCoordinator(store)
    coordinator.deferAdmission(scope, 'run', 1, 0)
    coordinator.acknowledgeHeld(scope, 'run', 1, 0)
    expect(coordinator.get(scope)).toMatchObject({ charges: 1, outcomes: [{ body: 'body', decision: 'held', waitReason: 'queue', cardId: 'card', charged: true, acknowledged: true }] })
    coordinator.beginRun(scope, 1, 'next')
    coordinator.captureRun(scope, 'next', 'body 2')
    coordinator.admitWake(scope, 'next', 2, 0, 'card-2')
    coordinator.recordParentDispatchIntent({ parent: { workspace, parent: 'parent' }, batchId: 'batch', entries: [{ scope, outcomeId: 'next', sequence: 2, generation: 0, cardId: 'card-2' }] })
    expect(() => coordinator.deferAdmission(scope, 'next', 2, 0)).toThrow()
    store.close()
  })
  for (const [kind, cap] of [['member', 5], ['worker', 1]] as const) {
    test(`${kind} admission is durable, idempotent and capped`, () => {
      const profile = mkdtempSync(join(realpathSync(tmpdir()), 'recovery-profile-'))
      const workspace = mkdtempSync(join(realpathSync(tmpdir()), 'recovery-workspace-'))
      mkdirSync(join(workspace, 'sessions', 'parent'), { recursive: true })
      mkdirSync(join(workspace, 'sessions', 'child'))
      const scope = { workspace, parent: 'parent', child: 'child', lifetime: 'life' }
      const open = () => new DelegationRecoveryStore(profile, emptyCompositeRecoveryState(), parseCompositeRecoveryState)
      let store = open()
      let coordinator = new DelegationRecoveryCoordinator(store)
      coordinator.register(scope, kind)
      expect(() => coordinator.register(scope, kind === 'member' ? 'worker' : 'member')).toThrow()
      for (let n = 1; n <= cap + 1; n++) {
        const id = `run-${n}`
        coordinator.beginRun(scope, n - 1, id)
        coordinator.captureRun(scope, id, 'body')
        expect(() => coordinator.acknowledgeAdmission(scope, id, n, 0)).toThrow()
        expect(() => coordinator.admitWake(scope, id, n, 1, 'wrong')).toThrow()
        const decision = coordinator.admitWake(scope, id, n, 0, `card-${n}`)
        expect(decision.decision).toBe(n <= cap ? 'admitted' : 'held')
        if (n > cap) expect(decision.waitReason).toBe('cap')
        store.close()
        store = open()
        coordinator = new DelegationRecoveryCoordinator(store)
        expect(coordinator.admitWake(scope, id, n, 0, 'different-card')).toEqual(decision)
        expect(() => coordinator.acknowledgeAdmission(scope, id, n + 1, 0)).toThrow()
        if (decision.cardId) {
          expect(() => coordinator.acknowledgeAdmission(scope, id, n, 0)).toThrow('no dispatch intent')
          expect(coordinator.recordParentDispatchIntent({
            parent: { workspace, parent: scope.parent },
            batchId: `batch-${n}`,
            entries: [{ scope, outcomeId: id, sequence: n, generation: 0, cardId: decision.cardId }],
          })).toBe(true)
        }
        coordinator.acknowledgeAdmission(scope, id, n, 0)
        coordinator.acknowledgeAdmission(scope, id, n, 0)
      }
      expect(coordinator.get(scope).charges).toBe(cap)
      store.close()
    })
  }
  test('preserves a parent-wide intent across reset and delayed acknowledgement', () => {
    const profile = mkdtempSync(join(realpathSync(tmpdir()), 'recovery-profile-'))
    const workspace = mkdtempSync(join(realpathSync(tmpdir()), 'recovery-workspace-'))
    for (const id of ['parent', 'first', 'second']) mkdirSync(join(workspace, 'sessions', id), { recursive: true })
    const open = () => new DelegationRecoveryStore(profile, emptyCompositeRecoveryState(), parseCompositeRecoveryState)
    let store = open()
    let coordinator = new DelegationRecoveryCoordinator(store)
    const first = { workspace, parent: 'parent', child: 'first', lifetime: 'first-life' }
    const second = { ...first, child: 'second', lifetime: 'second-life' }
    const add = (scope: typeof first, sequence: number, outcomeId: string) => {
      coordinator.beginRun(scope, sequence - 1, outcomeId)
      coordinator.captureRun(scope, outcomeId, 'same')
      const cardId = `card-${outcomeId}`
      expect(coordinator.admitWake(scope, outcomeId, sequence, 0, cardId).cardId).toBe(cardId)
      return { scope, outcomeId, sequence, generation: 0, cardId }
    }
    coordinator.register(first)
    coordinator.register(second, 'worker')
    const a = add(first, 1, 'one')
    const b = add(second, 1, 'two')
    const intent = { parent: { workspace, parent: 'parent' }, batchId: 'batch', entries: [a, b] }
    expect(coordinator.recordParentDispatchIntent(intent)).toBe(true)
    coordinator.reserveNewTurn(first, 'three')
    coordinator.captureRun(first, 'three', 'same')
    coordinator.admitWake(first, 'three', 2, 0, 'card-three')
    expect(coordinator.resetForUser(workspace, 'parent', 'continuation')).toBe(true)
    store.close()
    store = open()
    coordinator = new DelegationRecoveryCoordinator(store)
    expect(coordinator.resetForUser(workspace, 'parent', 'continuation')).toBe(false)
    expect(coordinator.recordParentDispatchIntent(intent)).toBe(false)
    expect(() => coordinator.recordParentDispatchIntent({ ...intent, entries: [b, a] })).toThrow()
    coordinator.acknowledgeAdmission(first, 'one', 1, 0)
    expect(coordinator.get(first).activeRun?.id).toBe('three')
    expect(coordinator.get(first)).toMatchObject({ generation: 1, charges: 0 })
    expect(coordinator.get(second)).toMatchObject({ generation: 0, charges: 1 })
    expect(coordinator.get(first).outcomes[1]).toMatchObject({ decision: 'held', waitReason: 'queue', charged: true })
    store.close()
  })
  test('persists run reservation and retries the exact capture after reopen', () => {
    const profile = mkdtempSync(join(realpathSync(tmpdir()), 'recovery-profile-'))
    const workspace = mkdtempSync(join(realpathSync(tmpdir()), 'recovery-workspace-'))
    mkdirSync(join(workspace, 'sessions', 'parent'), { recursive: true })
    mkdirSync(join(workspace, 'sessions', 'child'))
    const scope = { workspace, parent: 'parent', child: 'child', lifetime: 'life' }
    const open = () => new DelegationRecoveryStore(profile, emptyCompositeRecoveryState(), parseCompositeRecoveryState)
    let store = open()
    let coordinator = new DelegationRecoveryCoordinator(store)
    coordinator.register(scope)
    coordinator.beginRun(scope, 0, 'run-one')
    expect(() => coordinator.beginRun(scope, 0, 'other')).toThrow()
    store.close()
    store = open()
    coordinator = new DelegationRecoveryCoordinator(store)
    expect(coordinator.get(scope).activeRun).toEqual({ id: 'run-one', sequence: 1 })
    coordinator.beginRun(scope, 0, 'run-one')
    coordinator.captureRun(scope, 'run-one', 'body')
    coordinator.captureRun(scope, 'run-one', 'body')
    expect(() => coordinator.captureRun(scope, 'run-one', 'different')).toThrow()
    expect(() => coordinator.captureRun(scope, 'other', 'body')).toThrow()
    expect(coordinator.get(scope).outcomes).toHaveLength(1)
    coordinator.endRun(scope, 'run-one')
    expect(() => coordinator.beginRun(scope, 0, 'stale')).toThrow()
    coordinator.beginRun(scope, 1, 'run-two')
    expect(coordinator.get(scope).activeRun?.sequence).toBe(2)
    store.close()
  })
  test('commits binding and outcome together, survives reopen and refuses replaced directories', () => {
    const profile = mkdtempSync(join(realpathSync(tmpdir()), 'recovery-profile-'))
    const workspace = mkdtempSync(join(realpathSync(tmpdir()), 'recovery-workspace-'))
    mkdirSync(join(workspace, 'sessions', 'parent'), { recursive: true })
    mkdirSync(join(workspace, 'sessions', 'child'))
    const scope = { workspace, parent: 'parent', child: 'child', lifetime: 'life' }
    const open = () => new DelegationRecoveryStore(profile, emptyCompositeRecoveryState(), parseCompositeRecoveryState)
    const first = open()
    const coordinator = new DelegationRecoveryCoordinator(first)
    expect(() => first.replace(state => ({
      ...state,
      authority: { version: 1, lifetimes: [{ scope: { ...scope, child: 'foreign' }, sequence: 0, generation: 0, charges: 0, outcomes: [] }] },
    }))).toThrow('Invalid composite recovery state')
    expect(first.read().binding.bindings).toHaveLength(0)
    coordinator.register(scope)
    coordinator.beginRun(scope, 0, 'report')
    coordinator.captureRun(scope, 'report', 'result')
    expect(() => coordinator.register({ ...scope, lifetime: 'other' })).toThrow()
    first.close()
    const second = open()
    const reopened = new DelegationRecoveryCoordinator(second)
    expect(reopened.get(scope).outcomes[0]?.body).toBe('result')
    const readOnly = new DelegationRecoveryCoordinator({
      read: () => second.read(),
      replace: () => { throw new Error('A read must not open a write transaction') },
    })
    expect(readOnly.lookup(workspace, 'parent', 'child')).toEqual(scope)
    expect(readOnly.get(scope).outcomes[0]?.body).toBe('result')
    expect(second.read().binding.bindings).toHaveLength(1)
    expect(second.read().authority.lifetimes).toHaveLength(1)
    expect(() => reopened.beginRun(scope, 0, 'stale')).toThrow()
    renameSync(join(workspace, 'sessions', 'child'), join(workspace, 'sessions', 'old'))
    mkdirSync(join(workspace, 'sessions', 'child'))
    expect(() => reopened.get(scope)).toThrow('Directory identity changed')
    expect(second.read().authority.lifetimes[0]?.sequence).toBe(1)
    second.close()
  })
})
