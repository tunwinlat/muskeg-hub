import { describe, expect, test } from 'bun:test'
import { DelegationRecoveryAuthority, emptyRecoveryState, type RecoveryState } from './delegation-recovery-authority'

describe('isolated recovery authority', () => {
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
