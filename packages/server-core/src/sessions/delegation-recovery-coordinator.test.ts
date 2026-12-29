import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DelegationRecoveryStore } from './delegation-recovery-store.bun.ts'
import { DelegationRecoveryCoordinator, emptyCompositeRecoveryState, parseCompositeRecoveryState } from './delegation-recovery-coordinator.ts'

describe.skipIf(process.platform !== 'linux')('composite recovery coordinator', () => {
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
    coordinator.capture(scope, 0, 'report', 'result')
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
    expect(() => reopened.capture(scope, 0, 'stale', 'bad')).toThrow()
    renameSync(join(workspace, 'sessions', 'child'), join(workspace, 'sessions', 'old'))
    mkdirSync(join(workspace, 'sessions', 'child'))
    expect(() => reopened.get(scope)).toThrow('Directory identity changed')
    expect(second.read().authority.lifetimes[0]?.sequence).toBe(1)
    second.close()
  })
})
