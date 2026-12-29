// The composite store must serialize replace callbacks atomically.
import { DelegationRecoveryBindings, emptyBindingState, type BindingState } from './delegation-recovery-bindings.ts'
import { DelegationRecoveryAuthority, emptyRecoveryState, type RecoveryState, type Scope } from './delegation-recovery-authority.ts'
import { parseCompositeRecoveryState } from './delegation-recovery-validation.ts'

export { parseCompositeRecoveryState } from './delegation-recovery-validation.ts'

export type CompositeRecoveryState = { version: 1; binding: BindingState; authority: RecoveryState }
export interface CompositeRecoveryStore {
  read(): CompositeRecoveryState
  replace(update: (state: CompositeRecoveryState) => CompositeRecoveryState): void
}
export const emptyCompositeRecoveryState = (): CompositeRecoveryState => ({ version: 1, binding: emptyBindingState(), authority: emptyRecoveryState() })

export class DelegationRecoveryCoordinator {
  constructor(private readonly store: CompositeRecoveryStore) {}
  private transact<T>(fn: (bindings: DelegationRecoveryBindings, authority: DelegationRecoveryAuthority) => T): T {
    let result!: T
    this.store.replace(raw => {
      const state = parseCompositeRecoveryState(raw)
      const bindings = new DelegationRecoveryBindings({ read: () => state.binding, replace: update => { state.binding = update(state.binding) } })
      const authority = new DelegationRecoveryAuthority({ read: () => state.authority, replace: update => { state.authority = update(state.authority) } })
      result = fn(bindings, authority)
      return parseCompositeRecoveryState(state)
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
    const state = parseCompositeRecoveryState(this.store.read())
    return this.lookupFromState(state, workspace, parent, child)
  }
  capture(scope: Scope, sequence: number, id: string, body: string): void {
    this.withScope(scope, (authority, checked) => authority.capture(checked, sequence, id, body))
  }
  beginRun(scope: Scope, expectedSequence: number, id: string): void { this.withScope(scope, (authority, checked) => authority.beginRun(checked, expectedSequence, id)) }
  captureRun(scope: Scope, id: string, body: string): void { this.withScope(scope, (authority, checked) => authority.captureRun(checked, id, body)) }
  endRun(scope: Scope, id: string): void { this.withScope(scope, (authority, checked) => authority.endRun(checked, id)) }
  get(scope: Scope) {
    const state = parseCompositeRecoveryState(this.store.read())
    const checked = this.lookupFromState(state, scope.workspace, scope.parent, scope.child)
    if (checked.lifetime !== scope.lifetime) throw new Error('Binding lifetime mismatch')
    return new DelegationRecoveryAuthority({
      read: () => state.authority,
      replace: () => { throw new Error('Read-only recovery state') },
    }).get(checked)
  }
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
  private lookupFromState(state: CompositeRecoveryState, workspace: string, parent: string, child: string): Scope {
    const bindings = new DelegationRecoveryBindings({
      read: () => state.binding,
      replace: () => { throw new Error('Read-only recovery state') },
    })
    return { workspace, parent, child, lifetime: bindings.lookup(workspace, parent, child).lifetime }
  }
}
