import { describe, expect, test } from 'bun:test'
import { DelegationRecoveryAuthority, emptyRecoveryState, type RecoveryState } from './delegation-recovery-authority'

describe('isolated recovery authority', () => {
  test('worker policy cannot be reset or changed', () => {
    let state = emptyRecoveryState()
    const store = { read: () => structuredClone(state), replace: (update: (s: RecoveryState) => RecoveryState) => { state = update(structuredClone(state)) } }
    const authority = new DelegationRecoveryAuthority(store)
    const scope = { workspace: 'w', parent: 'p', child: 'c', lifetime: 'l' }
    expect(() => authority.register(scope, 'unknown' as 'worker')).toThrow()
    authority.register(scope, 'worker')
    expect(() => authority.register(scope, 'member')).toThrow()
    expect(() => authority.resetGeneration(scope)).toThrow()
    expect(authority.get(scope).generation).toBe(0)
  })
  test('serializes capture, decision and exact acknowledgement', () => {
    let state = emptyRecoveryState()
    const store = { read: () => structuredClone(state), replace: (update: (s: RecoveryState) => RecoveryState) => { state = update(structuredClone(state)) } }
    const a = new DelegationRecoveryAuthority(store)
    const scope = { workspace: 'w', parent: 'p', child: 'c', lifetime: 'l' }
    a.register(scope)
    a.capture(scope, 0, 'one', 'same')
    expect(() => a.capture(scope, 0, 'two', 'same')).toThrow()
    a.capture(scope, 1, 'two', 'same')
    a.decide(scope, 'one', 0, 'admitted', 'card')
    expect(() => a.acknowledge(scope, 'one', 2, 0)).toThrow()
    a.acknowledge(scope, 'one', 1, 0)
    expect(a.get(scope).outcomes.map(o => o.acknowledged)).toEqual([true, false])
    expect(a.get(scope).charges).toBe(1)
    expect(() => a.decide(scope, 'two', 0, 'admitted', 'card')).toThrow()
    expect(a.get(scope).outcomes[1]?.decision).toBe('pending')
    expect(() => a.get({ ...scope, workspace: 'other' })).toThrow()
  })
})

test('generation, cap, batch and contiguous retirement stay scoped', () => {
  let state = emptyRecoveryState()
  const store = { read: () => structuredClone(state), replace: (update: (s: RecoveryState) => RecoveryState) => { state = update(structuredClone(state)) } }
  const a = new DelegationRecoveryAuthority(store, { lifetimes: 10, active: 10, bytes: 100000, charges: 1 })
  const scope = { workspace: 'w', parent: 'p', child: 'c', lifetime: 'l' }
  a.register(scope)
  a.capture(scope, 0, 'one', 'same'); a.capture(scope, 1, 'two', 'same')
  a.decide(scope, 'one', 0, 'admitted', 'card')
  a.decide(scope, 'two', 0, 'admitted', 'card2')
  expect(a.get(scope).outcomes[1]?.waitReason).toBe('cap')
  a.dispatch(scope, 'batch', [{ id: 'one', sequence: 1 }])
  a.dispatch(scope, 'batch', [{ id: 'one', sequence: 1 }])
  expect(() => a.dispatch(scope, 'batch', [{ id: 'two', sequence: 2 }])).toThrow()
  a.resetGeneration(scope)
  a.acknowledge(scope, 'two', 2, 0); a.retire(scope)
  expect(a.get(scope).retiredThrough).toBe(0)
  a.acknowledge(scope, 'one', 1, 0); a.retire(scope)
  expect(a.get(scope).retiredThrough).toBe(2)
  expect(() => a.capture(scope, 0, 'one', 'same')).toThrow()
  a.capture(scope, 2, 'three', 'same'); a.resetGeneration(scope)
  expect(a.get(scope).outcomes[0]?.waitReason).toBe('generation')
  expect(a.get(scope).charges).toBe(0)
  a.capture(scope, 3, 'four', 'body')
  a.decide(scope, 'four', 2, 'admitted', 'new-card')
  a.holdQueued(scope, 'four', 4)
  expect(a.get(scope).outcomes[1]?.waitReason).toBe('queue')
  expect(() => a.dispatch(scope, 'other', [{ id: 'four', sequence: 4 }])).toThrow()
})
