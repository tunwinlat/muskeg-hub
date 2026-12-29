import { expect, test } from 'bun:test'
import { DelegationRecoveryAuthority, type RecoveryState } from './delegation-recovery-authority.ts'
import type { CompositeRecoveryState } from './delegation-recovery-coordinator.ts'
import { parseCompositeRecoveryState } from './delegation-recovery-validation.ts'

const scope = { workspace: '/recovery/workspace', parent: 'lead', child: 'member', lifetime: 'assignment' }

function fixture(): CompositeRecoveryState {
  const directory = (path: string, ino: string) => ({ path, dev: '0', ino, birth: '1720000000000000000' })
  let authority: RecoveryState = { version: 1, lifetimes: [] }
  const recovery = new DelegationRecoveryAuthority({
    read: () => authority,
    replace: update => { authority = update(authority) },
  })
  recovery.register(scope)
  for (let index = 0; index < 5; index++) recovery.capture(scope, index, `report-${index}`, 'report body')
  for (let index = 0; index < 4; index++) recovery.decide(scope, `report-${index}`, 0, 'admitted', `card-${index}`)
  recovery.dispatch(scope, 'batch', [{ id: 'report-0', sequence: 1 }, { id: 'report-1', sequence: 2 }])
  recovery.acknowledge(scope, 'report-0', 1, 0)
  recovery.retire(scope)
  recovery.holdQueued(scope, 'report-2', 3)
  recovery.resetGeneration(scope)
  recovery.capture(scope, 5, 'current', 'current body')
  return {
    version: 1,
    binding: { version: 1, bindings: [{
      workspace: directory(scope.workspace, '10'),
      parent: directory(scope.workspace + '/sessions/lead', '11'),
      child: directory(scope.workspace + '/sessions/member', '12'),
      parentId: scope.parent,
      childId: scope.child,
      lifetime: scope.lifetime,
    }] },
    authority,
  }
}

test('accepts real authority transitions and detaches the persisted state', () => {
  const state = fixture()
  const parsed = parseCompositeRecoveryState(JSON.parse(JSON.stringify(state)))
  expect(parsed).toEqual(state)
  const detached = parseCompositeRecoveryState(state)
  detached.authority.lifetimes[0]!.outcomes[0]!.body = 'updated'
  expect(state.authority.lifetimes[0]!.outcomes[0]!.body).toBe('report body')
})

test('accepts a current-generation charge whose acknowledgement was retired', () => {
  const state = fixture()
  const lifetime = state.authority.lifetimes[0]!
  lifetime.generation = 0
  lifetime.charges = 3
  lifetime.sequence = 4
  lifetime.outcomes = lifetime.outcomes.slice(0, 3)
  expect(parseCompositeRecoveryState(state)).toEqual(state)
})

const invalid: Array<[string, (state: CompositeRecoveryState) => void]> = [
  ['unknown nested version', state => Object.assign(state.authority, { version: 2 })],
  ['missing lifetime', state => { state.authority.lifetimes = [] }],
  ['duplicate lifetime', state => {
    state.binding.bindings.push(structuredClone(state.binding.bindings[0]!))
    state.authority.lifetimes.push(structuredClone(state.authority.lifetimes[0]!))
  }],
  ['duplicate authority scope with distinct bindings', state => {
    const binding = structuredClone(state.binding.bindings[0]!)
    binding.lifetime = 'second'
    binding.childId = 'other'
    binding.child.path = scope.workspace + '/sessions/other'
    state.binding.bindings.push(binding)
    state.authority.lifetimes.push(structuredClone(state.authority.lifetimes[0]!))
  }],
  ['cross-workspace scope', state => { state.authority.lifetimes[0]!.scope.workspace = '/other' }],
  ['noncanonical directory', state => { state.binding.bindings[0]!.workspace.path += '/.' }],
  ['foreign child path', state => { state.binding.bindings[0]!.child.path = '/other/sessions/member' }],
  ['same child bound twice', state => {
    const binding = structuredClone(state.binding.bindings[0]!)
    const lifetime = structuredClone(state.authority.lifetimes[0]!)
    binding.lifetime = lifetime.scope.lifetime = 'second'
    binding.parentId = lifetime.scope.parent = 'other-lead'
    binding.parent.path = scope.workspace + '/sessions/other-lead'
    state.binding.bindings.push(binding)
    state.authority.lifetimes.push(lifetime)
  }],
  ['unsafe session ID', state => { state.binding.bindings[0]!.childId = '../member' }],
  ['invalid inode', state => { state.binding.bindings[0]!.child.ino = '0' }],
  ['unsafe generation', state => { state.authority.lifetimes[0]!.generation = Number.MAX_SAFE_INTEGER + 1 }],
  ['unsafe sequence', state => { state.authority.lifetimes[0]!.sequence = Infinity }],
  ['sequence gap', state => { state.authority.lifetimes[0]!.outcomes[1]!.sequence = 4 }],
  ['duplicate outcome ID', state => { state.authority.lifetimes[0]!.outcomes[1]!.id = 'report-1' }],
  ['nontext body', state => Object.assign(state.authority.lifetimes[0]!.outcomes[0]!, { body: [] })],
  ['unknown decision', state => Object.assign(state.authority.lifetimes[0]!.outcomes[0]!, { decision: 'unknown' })],
  ['forged charge from an older retirement', state => { state.authority.lifetimes[0]!.charges = 1 }],
  ['fence covers active outcome', state => { state.authority.lifetimes[0]!.retiredThrough = 2 }],
  ['missing admitted card', state => { delete state.authority.lifetimes[0]!.outcomes[0]!.cardId }],
  ['duplicate card', state => { state.authority.lifetimes[0]!.outcomes[1]!.cardId = 'card-1' }],
  ['queued charge erased', state => { state.authority.lifetimes[0]!.outcomes[1]!.charged = false }],
  ['pending acknowledgement', state => { state.authority.lifetimes[0]!.outcomes[4]!.acknowledged = true }],
  ['nonboolean acknowledgement', state => Object.assign(state.authority.lifetimes[0]!.outcomes[0]!, { acknowledged: 1 })],
  ['empty dispatch batch', state => { state.authority.lifetimes[0]!.outcomes[0]!.dispatchBatch = '' }],
  ['held dispatch batch', state => { state.authority.lifetimes[0]!.outcomes[1]!.dispatchBatch = 'batch' }],
  ['stale pending outcome', state => { state.authority.lifetimes[0]!.outcomes[4]!.generation = 0 }],
]

test.each(invalid)('rejects %s', (_label, mutate) => {
  const state = fixture()
  mutate(state)
  expect(() => parseCompositeRecoveryState(state)).toThrow('Invalid composite recovery state')
})
