// Unrouted lifecycle prototype. The composite store must serialize replace callbacks atomically.
import { DelegationRecoveryBindings, emptyBindingState, type BindingState } from './delegation-recovery-bindings.ts'
import { DelegationRecoveryAuthority, emptyRecoveryState, type RecoveryState, type Scope } from './delegation-recovery-authority.ts'

export type CompositeRecoveryState = { version: 1; binding: BindingState; authority: RecoveryState }
export interface CompositeRecoveryStore {
  read(): CompositeRecoveryState
  replace(update: (state: CompositeRecoveryState) => CompositeRecoveryState): void
}
export const emptyCompositeRecoveryState = (): CompositeRecoveryState => ({ version: 1, binding: emptyBindingState(), authority: emptyRecoveryState() })

// Reject malformed envelopes; the individual prototypes validate their own state during use.
export function parseCompositeRecoveryState(value: unknown): CompositeRecoveryState {
  if (!value || typeof value !== 'object') throw new Error('Invalid composite recovery state')
  const s = value as CompositeRecoveryState
  if (s.version !== 1 || s.binding?.version !== 1 || !Array.isArray(s.binding.bindings) || s.authority?.version !== 1 || !Array.isArray(s.authority.lifetimes)) throw new Error('Invalid composite recovery state')
  return structuredClone(s)
}

export class DelegationRecoveryCoordinator {
  constructor(private readonly store: CompositeRecoveryStore) {}
  private transact<T>(fn: (bindings: DelegationRecoveryBindings, authority: DelegationRecoveryAuthority) => T): T {
    let result!: T
    this.store.replace(raw => {
      const state = parseCompositeRecoveryState(raw)
      const bindings = new DelegationRecoveryBindings({ read: () => state.binding, replace: update => { state.binding = update(state.binding) } })
      const authority = new DelegationRecoveryAuthority({ read: () => state.authority, replace: update => { state.authority = update(state.authority) } })
      result = fn(bindings, authority)
      return state
    })
    return result
  }
  register(scope: Scope): void {
    this.transact((bindings, authority) => {
      bindings.register(scope.workspace, scope.parent, scope.child, scope.lifetime)
      authority.register(scope)
    })
  }
  lookup(workspace: string, parent: string, child: string): Scope {
    return this.transact((bindings) => ({ workspace, parent, child, lifetime: bindings.lookup(workspace, parent, child).lifetime }))
  }
  capture(scope: Scope, sequence: number, id: string, body: string): void {
    this.withScope(scope, (authority, checked) => authority.capture(checked, sequence, id, body))
  }
  get(scope: Scope) { return this.withScope(scope, (authority, checked) => authority.get(checked)) }
  decide(scope: Scope, id: string, generation: number, decision: 'held' | 'admitted', cardId?: string): void {
    this.withScope(scope, (authority, checked) => authority.decide(checked, id, generation, decision, cardId))
  }
  private withScope<T>(scope: Scope, operation: (authority: DelegationRecoveryAuthority, scope: Scope) => T): T {
    return this.transact((bindings, authority) => {
      const binding = bindings.lookup(scope.workspace, scope.parent, scope.child)
      if (binding.lifetime !== scope.lifetime) throw new Error('Binding lifetime mismatch')
      return operation(authority, scope)
    })
  }
}
