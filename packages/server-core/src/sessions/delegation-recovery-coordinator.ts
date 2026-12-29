// The composite store must serialize replace callbacks atomically.
import { getSessionPath } from '@craft-agent/shared/sessions/storage'
import { DelegationRecoveryBindings, emptyBindingState, identifyRecoveryDirectory, sameRecoveryDirectory,
  type BindingState, type DirectoryIdentity } from './delegation-recovery-bindings.ts'
import { DelegationRecoveryAuthority, emptyRecoveryState, type Outcome, type RecoveryState, type Scope } from './delegation-recovery-authority.ts'
import { parseCompositeRecoveryState } from './delegation-recovery-validation.ts'
import { recordDispatchIntent, type DispatchIntent, type DispatchLedger } from './delegation-recovery-dispatch.ts'

export { parseCompositeRecoveryState } from './delegation-recovery-validation.ts'

export type ResetReceipt = { workspace: string; session: string; continuationId: string }
export type PendingContinuation = ResetReceipt & { registrationId: string; directory: DirectoryIdentity }
export type CompositeRecoveryState = {
  version: 1
  binding: BindingState
  authority: RecoveryState
  lastCaptureOrder?: number
  dispatchLedger?: DispatchLedger
  resets?: ResetReceipt[]
  pendingContinuations?: PendingContinuation[]
}
export type OrderedOutcome = { scope: Scope; outcome: Outcome & { captureOrder: number } }
export interface CompositeRecoveryStore {
  read(): CompositeRecoveryState
  replace(update: (state: CompositeRecoveryState) => CompositeRecoveryState): void
}
export const emptyCompositeRecoveryState = (): CompositeRecoveryState => ({ version: 1, binding: emptyBindingState(), authority: emptyRecoveryState() })

export class DelegationRecoveryCoordinator {
  constructor(private readonly store: CompositeRecoveryStore) {}
  private transact<T>(fn: (bindings: DelegationRecoveryBindings, authority: DelegationRecoveryAuthority, state: CompositeRecoveryState) => T): T {
    let result!: T
    this.store.replace(raw => {
      const state = parseCompositeRecoveryState(raw)
      const bindings = new DelegationRecoveryBindings({ read: () => state.binding, replace: update => { state.binding = update(state.binding) } })
      const authority = new DelegationRecoveryAuthority({ read: () => state.authority, replace: update => { state.authority = update(state.authority) } })
      result = fn(bindings, authority, state)
      return parseCompositeRecoveryState(state)
    })
    return result
  }
  register(scope: Scope, kind: 'member' | 'worker' = 'member', registrationId?: string): void {
    this.transact((bindings, authority) => {
      bindings.register(scope.workspace, scope.parent, scope.child, scope.lifetime, registrationId)
      authority.register(scope, kind)
    })
  }
  /** Only a trusted migration bootstrap can opt a canonical legacy lifetime in. */
  registerLegacyBinding(scope: Scope, registrationId?: string): void {
    this.transact((bindings, authority) => {
      bindings.register(scope.workspace, scope.parent, scope.child, scope.lifetime, registrationId)
      authority.register(scope, 'member', true)
    })
  }
  lookup(workspace: string, parent: string, child: string): Scope {
    const state = parseCompositeRecoveryState(this.store.read())
    return this.lookupFromState(state, workspace, parent, child)
  }
  beginRun(scope: Scope, expectedSequence: number, id: string): void { this.withScope(scope, (authority, checked) => authority.beginRun(checked, expectedSequence, id)) }
  reserveNewTurn(scope: Scope, id: string): string {
    return this.withScope(scope, (authority, checked) => {
      const { sequence, activeRun } = authority.get(checked)
      if (activeRun?.sequence === sequence + 1) return activeRun.id
      if (activeRun) authority.endRun(checked, activeRun.id)
      authority.beginRun(checked, sequence, id)
      return id
    })
  }
  captureRun(scope: Scope, id: string, body: string, parentWaitToken?: string): void {
    this.withScope(scope, (authority, checked, state) => {
      const order = (state.lastCaptureOrder ?? 0) + 1
      if (!Number.isSafeInteger(order)) throw new Error('Recovery capture order exhausted')
      if (authority.captureRun(checked, id, body, order, parentWaitToken)) state.lastCaptureOrder = order
    })
  }
  migrateLegacyHeld(scope: Scope, id: string, body: string): boolean {
    return this.withScope(scope, (authority, checked, state) => {
      const lifetime = authority.get(checked)
      if (!lifetime.legacyEligible || lifetime.sequence !== 0 || lifetime.activeRun || lifetime.kind === 'worker') return false
      const order = (state.lastCaptureOrder ?? 0) + 1
      if (!Number.isSafeInteger(order)) throw new Error('Recovery capture order exhausted')
      authority.beginRun(checked, 0, id)
      authority.captureRun(checked, id, body, order)
      authority.decide(checked, id, lifetime.generation, 'held')
      authority.markLegacyUnreviewed(checked, id)
      state.lastCaptureOrder = order
      return true
    })
  }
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
  orderedOutcomes(): OrderedOutcome[] {
    const state = parseCompositeRecoveryState(this.store.read())
    const outcomes: OrderedOutcome[] = []
    for (const lifetime of state.authority.lifetimes) {
      for (const outcome of lifetime.outcomes) {
        if (outcome.captureOrder === undefined && !outcome.acknowledged) {
          throw new Error('Unordered prototype recovery data requires offline migration')
        }
        if (outcome.captureOrder !== undefined) {
          outcomes.push({ scope: lifetime.scope, outcome: { ...outcome, captureOrder: outcome.captureOrder } })
        }
      }
    }
    // This is an index of protected state. The caller must reverify directory
    // identity with get() before reading bodies or reconciling a record.
    return outcomes.sort((a, b) => a.outcome.captureOrder - b.outcome.captureOrder)
  }
  /** Compact acknowledged held bodies outside the newest visible window atomically. */
  trimHeldBodies(workspace: string, parent: string, limit: number, summarizeBody: (body: string) => string): number {
    if (!Number.isSafeInteger(limit) || limit < 0 || typeof summarizeBody !== 'function') throw new Error('Invalid retention limit')
    return this.transact((bindings, _authority, state) => {
      const lifetimes = state.authority.lifetimes.filter(l => l.scope.workspace === workspace && l.scope.parent === parent)
      if (!lifetimes.length) throw new Error('Unknown recovery parent')
      const visible: Outcome[] = []
      for (const lifetime of lifetimes) {
        const scope = lifetime.scope
        const checked = bindings.lookup(scope.workspace, scope.parent, scope.child)
        if (checked.lifetime !== scope.lifetime) throw new Error('Binding lifetime mismatch')
        for (const outcome of lifetime.outcomes) {
          if (outcome.decision !== 'held' || outcome.bodyRetired) continue
          if (outcome.captureOrder === undefined) throw new Error('Unordered recovery data requires offline migration')
          visible.push(outcome)
        }
      }
      visible.sort((a, b) => a.captureOrder! - b.captureOrder!)
      let retired = 0
      for (const outcome of visible.slice(0, Math.max(0, visible.length - limit))) {
        if (!outcome.acknowledged || outcome.manualRecovery || outcome.legacyUnreviewed) continue
        const summary = summarizeBody(outcome.body)
        if (typeof summary !== 'string' || Buffer.byteLength(summary) > Buffer.byteLength(outcome.body)) throw new Error('Invalid compact recovery body')
        outcome.body = summary
        outcome.bodyRetired = true
        retired++
      }
      return retired
    })
  }
  hold(scope: Scope, id: string, sequence: number, generation: number): void {
    this.withScope(scope, (authority, checked) => {
      const outcome = this.exactOutcome(authority, checked, id, sequence, generation)
      if (outcome.decision === 'held') return
      if (outcome.decision !== 'pending') throw new Error('Protected completion cannot be held')
      if (authority.get(checked).outcomes.some(record => record.sequence < sequence && record.decision === 'pending')) {
        throw new Error('Earlier protected completion is pending')
      }
      authority.decide(checked, id, generation, 'held')
    })
  }
  /** Move only the exact pre-dispatch queued card to durable manual delivery. */
  deferAdmission(scope: Scope, id: string, sequence: number, generation: number): Outcome {
    return this.withScope(scope, (authority, checked) => {
      const outcome = this.exactOutcome(authority, checked, id, sequence, generation)
      if (!outcome.cardId || !outcome.charged || outcome.dispatchBatch) {
        throw new Error('Protected queued card does not match')
      }
      if (outcome.decision === 'held' && outcome.waitReason === 'queue') return outcome
      if (outcome.acknowledged || outcome.decision !== 'admitted') throw new Error('Protected queued card cannot be held')
      authority.holdQueued(checked, id, sequence)
      return this.exactOutcome(authority, checked, id, sequence, generation)
    })
  }

  /** Stop and archive fence current work before returning to the caller. */
  holdParentQueue(workspace: string, parent: string): number {
    return this.transact((bindings, authority, state) => {
      const work = state.authority.lifetimes.flatMap(lifetime => {
        const { scope, outcomes } = lifetime
        if (scope.workspace !== workspace || scope.parent !== parent) return []
        return outcomes.filter(outcome => !outcome.acknowledged && !outcome.dispatchBatch
          && (outcome.decision === 'pending' || outcome.decision === 'admitted')).map(outcome => ({ scope, outcome }))
      })
      let held = 0
      for (const { scope, outcome } of work) {
        let bound
        try {
          bound = bindings.lookup(scope.workspace, scope.parent, scope.child)
        } catch {
          continue
        }
        if (bound.lifetime !== scope.lifetime) continue
        if (outcome.decision === 'admitted') authority.holdQueued(scope, outcome.id, outcome.sequence)
        else authority.decide(scope, outcome.id, outcome.generation, 'held')
        held++
      }
      return held
    })
  }
  admitWake(scope: Scope, id: string, sequence: number, generation: number, cardId: string): Outcome {
    return this.withScope(scope, (authority, checked) => {
      const outcome = this.exactOutcome(authority, checked, id, sequence, generation)
      if (outcome.decision !== 'pending') return outcome
      if (authority.get(checked).outcomes.some(record => record.sequence < sequence && record.decision === 'pending')) {
        throw new Error('Earlier protected completion is pending')
      }
      authority.decide(checked, id, generation, 'admitted', cardId)
      return this.exactOutcome(authority, checked, id, sequence, generation)
    })
  }
  recordParentDispatchIntent(request: DispatchIntent): boolean {
    return this.transact((bindings, authority, state) => {
      for (const entry of request.entries) {
        const checked = bindings.lookup(entry.scope.workspace, entry.scope.parent, entry.scope.child)
        if (checked.lifetime !== entry.scope.lifetime) throw new Error('Binding lifetime mismatch')
      }
      const { ledger, recorded } = recordDispatchIntent(state.authority, state.dispatchLedger ?? [], request)
      if (!recorded) return false
      const groups = new Map<string, { scope: Scope; entries: Array<{ id: string; sequence: number }> }>()
      for (const entry of request.entries) {
        const group: { scope: Scope; entries: Array<{ id: string; sequence: number }> } =
          groups.get(entry.scope.lifetime) ?? { scope: entry.scope, entries: [] }
        group.entries.push({ id: entry.outcomeId, sequence: entry.sequence })
        groups.set(entry.scope.lifetime, group)
      }
      for (const group of groups.values()) authority.dispatch(group.scope, request.batchId, group.entries)
      state.dispatchLedger = ledger
      return true
    })
  }
  // A disappeared or ambiguous registration cannot be revived by reusing its path.
  reconcileRegistrations(roots: ReadonlyMap<string, string | null>): void {
    const stale = (binding: BindingState['bindings'][number]) =>
      !binding.revoked && (!binding.registrationId || roots.get(binding.workspace.path) !== binding.registrationId)
    if (!this.store.read().binding.bindings.some(stale)) return
    this.transact((_bindings, _authority, state) => {
      for (const binding of state.binding.bindings) {
        if (stale(binding)) binding.revoked = true
      }
    })
  }

  revokeSession(workspace: string, session: string): void {
    this.transact((_bindings, _authority, state) => {
      for (const binding of state.binding.bindings) {
        if (binding.workspace.path === workspace && (binding.parentId === session || binding.childId === session)) {
          binding.revoked = true
        }
      }
    })
  }

  // Check the same directory identities as resetForUser before persisting a prompt.
  // The transaction still validates them again after the asynchronous flush.
  preflightContinuation(workspace: string, session: string, registrationId: string): void {
    const state = parseCompositeRecoveryState(this.store.read())
    const bindings = new DelegationRecoveryBindings({ read: () => state.binding, replace: () => { throw new Error('Read only') } })
    for (const { scope, kind } of state.authority.lifetimes) {
      if (kind === 'worker' || scope.workspace !== workspace || (scope.parent !== session && scope.child !== session)) continue
      const binding = bindings.lookup(workspace, scope.parent, scope.child)
      if (binding.lifetime !== scope.lifetime || binding.registrationId !== registrationId) throw new Error('Stale delegation binding')
    }
  }

  stageContinuation(workspace: string, session: string, continuationId: string, registrationId: string): PendingContinuation {
    const directory = identifyRecoveryDirectory(getSessionPath(workspace, session))
    return this.transact((_bindings, _authority, state) => {
      const staged = state.pendingContinuations ?? []
      if (staged.some(entry => entry.workspace === workspace && entry.session === session)) {
        throw new Error('An interrupted user continuation still requires recovery')
      }
      const pending = { workspace, session, continuationId, registrationId, directory }
      state.pendingContinuations = [...staged, pending]
      return pending
    })
  }

  pendingContinuations(): PendingContinuation[] {
    return this.store.read().pendingContinuations ?? []
  }

  continuationDirectoryMatches(pending: PendingContinuation): boolean {
    return sameRecoveryDirectory(pending.directory, identifyRecoveryDirectory(pending.directory.path))
  }

  discardContinuation(pending: PendingContinuation): void {
    this.transact((_bindings, _authority, state) => {
      state.pendingContinuations = (state.pendingContinuations ?? []).filter(entry => entry.continuationId !== pending.continuationId)
    })
  }

  resetForUser(workspace: string, session: string, continuationId: string, registrationId?: string): boolean {
    return this.transact((bindings, authority, state) => {
      const receipts = state.resets ?? []
      const previous = receipts.find(receipt => receipt.continuationId === continuationId)
      if (previous) {
        if (previous.workspace !== workspace || previous.session !== session) throw new Error('Continuation identity mismatch')
        return false
      }
      if (registrationId !== undefined) {
        const staged = state.pendingContinuations ?? []
        const pending = staged.find(entry => entry.continuationId === continuationId)
        if (!pending || pending.workspace !== workspace || pending.session !== session
          || pending.registrationId !== registrationId || !this.continuationDirectoryMatches(pending)) {
          throw new Error('Pending user continuation identity mismatch')
        }
        state.pendingContinuations = staged.filter(entry => entry !== pending)
      }
      const targets = state.authority.lifetimes.filter(({ scope, kind }) => kind !== 'worker'
        && scope.workspace === workspace && (scope.parent === session || scope.child === session))
      if (!targets.length) return false
      for (const { scope } of targets) {
        const checked = bindings.lookup(scope.workspace, scope.parent, scope.child)
        if (checked.lifetime !== scope.lifetime || (registrationId !== undefined && checked.registrationId !== registrationId)) {
          throw new Error('Binding lifetime mismatch')
        }
        authority.resetGeneration(scope)
      }
      state.resets = [...receipts, { workspace, session, continuationId }]
      return true
    })
  }
  hasCurrentManualWait(workspace: string, parent: string, token: string, includesChild: (childId: string) => boolean): boolean {
    const state = parseCompositeRecoveryState(this.store.read())
    return state.authority.lifetimes.some(({ scope, generation, outcomes }) => {
      if (scope.workspace !== workspace || scope.parent !== parent || !includesChild(scope.child)
        || !outcomes.some(outcome => outcome.generation === generation && outcome.parentWaitToken === token
          && (outcome.waitReason === 'cap' || outcome.manualRecovery))) return false
      const checked = this.lookupFromState(state, scope.workspace, scope.parent, scope.child)
      return checked.lifetime === scope.lifetime
    })
  }
  acknowledgeAdmission(scope: Scope, id: string, sequence: number, generation: number, manualRecovery = false): void {
    this.withScope(scope, (authority, checked, state) => {
      const outcome = this.exactOutcome(authority, checked, id, sequence, generation)
      if (outcome.decision !== 'held' && outcome.decision !== 'admitted') throw new Error('Protected completion has no durable decision')
      if (outcome.decision === 'admitted' && (!outcome.dispatchBatch || !state.dispatchLedger?.some(intent =>
        intent.batchId === outcome.dispatchBatch && intent.entries.some(entry => entry.scope.lifetime === checked.lifetime
          && entry.sequence === sequence && entry.outcomeId === id && entry.generation === generation)))) {
        throw new Error('Protected admission has no dispatch intent')
      }
      if (!outcome.acknowledged) authority.acknowledge(checked, id, sequence, generation, manualRecovery)
      if (authority.get(checked).activeRun?.sequence === sequence) authority.endRun(checked, id)
    })
  }
  acknowledgeHeld(scope: Scope, id: string, sequence: number, generation: number): void {
    this.withScope(scope, (authority, checked) => {
      const outcome = this.exactOutcome(authority, checked, id, sequence, generation)
      if (outcome.decision !== 'held') throw new Error('Protected completion is not durably held')
      if (!outcome.acknowledged) authority.acknowledge(checked, id, sequence, generation)
      if (authority.get(checked).activeRun?.sequence === sequence) authority.endRun(checked, id)
    })
  }
  private exactOutcome(authority: DelegationRecoveryAuthority, scope: Scope, id: string, sequence: number, generation: number): Outcome {
    const match = authority.get(scope).outcomes.find(outcome => outcome.id === id && outcome.sequence === sequence
      && outcome.generation === generation && outcome.captureOrder !== undefined)
    if (!match) throw new Error('Protected completion does not match')
    return match
  }
  private withScope<T>(scope: Scope, operation: (authority: DelegationRecoveryAuthority, scope: Scope, state: CompositeRecoveryState) => T): T {
    return this.transact((bindings, authority, state) => {
      const binding = bindings.lookup(scope.workspace, scope.parent, scope.child)
      if (binding.lifetime !== scope.lifetime) throw new Error('Binding lifetime mismatch')
      return operation(authority, scope, state)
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
