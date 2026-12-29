// Isolated prototype: bindings and identities must be supplied by server lifecycle code.
export type Scope = { workspace: string; parent: string; child: string; lifetime: string }
export type Outcome = { id: string; sequence: number; body: string; generation: number; decision: 'pending' | 'held' | 'admitted'; cardId?: string; charged: boolean; acknowledged: boolean; waitReason?: 'cap' | 'generation' | 'queue'; dispatchBatch?: string; captureOrder?: number; manualRecovery?: true; bodyRetired?: true; legacyUnreviewed?: true; parentWaitToken?: string }
export type Lifetime = { kind?: 'member' | 'worker'; scope: Scope; sequence: number; generation: number; charges: number; outcomes: Outcome[]; retiredThrough?: number; activeRun?: { id: string; sequence: number }; legacyEligible?: true }
export type RecoveryState = { version: 1; lifetimes: Lifetime[] }
export interface RecoveryStore { read(): RecoveryState; replace(update: (state: RecoveryState) => RecoveryState): void }
export const emptyRecoveryState = (): RecoveryState => ({ version: 1, lifetimes: [] })
const same = (a: Scope, b: Scope) => a.workspace === b.workspace && a.parent === b.parent && a.child === b.child && a.lifetime === b.lifetime
const valid = (s: string) => typeof s === 'string' && s.length > 0 && s.length <= 512

export class DelegationRecoveryAuthority {
  constructor(private store: RecoveryStore, private limits = { lifetimes: 10000, active: 10000, bytes: 8 * 1024 * 1024, charges: 5 }) {}
  private mutate(fn: (state: RecoveryState) => void): void {
    this.store.replace(current => {
      const state = structuredClone(current)
      if (state.version !== 1 || !Array.isArray(state.lifetimes)) throw new Error('Invalid recovery state')
      fn(state)
      if (state.lifetimes.length > this.limits.lifetimes || state.lifetimes.reduce((n, l) => n + l.outcomes.length, 0) > this.limits.active || new TextEncoder().encode(JSON.stringify(state)).length > this.limits.bytes) throw new Error('Recovery capacity exceeded')
      return state
    })
  }
  private lifetime(state: RecoveryState, scope: Scope): Lifetime {
    const found = state.lifetimes.find(l => same(l.scope, scope))
    if (!found) throw new Error('Unknown recovery scope')
    return found
  }
  register(scope: Scope, kind: 'member' | 'worker' = 'member', legacyEligible = false): void {
    if (kind !== 'member' && kind !== 'worker') throw new Error('Invalid lifetime kind')
    if (![scope.workspace, scope.parent, scope.child, scope.lifetime].every(valid)) throw new Error('Invalid recovery scope')
    this.mutate(s => {
      const existing = s.lifetimes.find(l => same(l.scope, scope))
      if (existing) {
        if ((existing.kind ?? 'member') !== kind || (existing.legacyEligible === true) !== legacyEligible) throw new Error('Lifetime registration mismatch')
        return
      }
      if (s.lifetimes.some(l => l.scope.lifetime === scope.lifetime)) throw new Error('Lifetime already bound')
      s.lifetimes.push({ kind, scope: { ...scope }, sequence: 0, generation: 0, charges: 0, outcomes: [],
        ...(legacyEligible ? { legacyEligible: true } : {}) })
    })
  }
  get(scope: Scope): Lifetime { return structuredClone(this.lifetime(this.store.read(), scope)) }
  /** Reserve the identity before dispatch. Repeating the same reservation is harmless. */
  beginRun(scope: Scope, expectedSequence: number, id: string): void {
    if (!valid(id)) throw new Error('Invalid run identity')
    this.mutate(s => {
      const l = this.lifetime(s, scope)
      if (l.activeRun) {
        if (l.activeRun.id === id && l.activeRun.sequence === expectedSequence + 1) return
        throw new Error('Another run is active')
      }
      if (l.sequence !== expectedSequence) throw new Error('Stale run reservation')
      if (l.outcomes.some(o => o.id === id) || !Number.isSafeInteger(l.sequence + 1)) throw new Error('Invalid run identity')
      l.activeRun = { id, sequence: l.sequence + 1 }
    })
  }
  captureRun(scope: Scope, id: string, body: string, captureOrder?: number, parentWaitToken?: string): boolean {
    if (!valid(id) || typeof body !== 'string') throw new Error('Invalid completion')
    let captured = false
    this.mutate(s => {
      const l = this.lifetime(s, scope)
      const run = l.activeRun
      if (!run || run.id !== id) throw new Error('Run identity mismatch')
      const existing = l.outcomes.find(o => o.id === id && o.sequence === run.sequence)
      if (existing) {
        if (existing.body !== body) throw new Error('Completion mismatch')
        return
      }
      if (run.sequence !== l.sequence + 1) throw new Error('Stale run')
      l.sequence = run.sequence
      l.outcomes.push({ id, sequence: run.sequence, body, generation: l.generation, decision: 'pending', charged: false, acknowledged: false,
        ...(captureOrder === undefined ? {} : { captureOrder }),
        ...(parentWaitToken === undefined ? {} : { parentWaitToken }) })
      captured = true
    })
    return captured
  }
  endRun(scope: Scope, id: string): void {
    this.mutate(s => {
      const l = this.lifetime(s, scope)
      if (!l.activeRun || l.activeRun.id !== id || l.sequence !== l.activeRun.sequence) throw new Error('Run is not captured')
      delete l.activeRun
    })
  }
  capture(scope: Scope, expectedSequence: number, id: string, body: string): void {
    if (!valid(id) || typeof body !== 'string') throw new Error('Invalid completion')
    this.mutate(s => {
      const l = this.lifetime(s, scope)
      if (l.activeRun) throw new Error('Run is active')
      if (l.sequence !== expectedSequence || l.outcomes.some(o => o.id === id)) throw new Error('Stale or duplicate completion')
      if (!Number.isSafeInteger(l.sequence + 1)) throw new Error('Sequence exhausted')
      l.sequence++
      l.outcomes.push({ id, sequence: l.sequence, body, generation: l.generation, decision: 'pending', charged: false, acknowledged: false })
    })
  }
  resetGeneration(scope: Scope): void {
    this.mutate(s => {
      const l = this.lifetime(s, scope)
      if (l.kind === 'worker') throw new Error('Worker generation cannot reset')
      if (!Number.isSafeInteger(l.generation + 1)) throw new Error('Generation exhausted')
      for (const outcome of l.outcomes) {
        if (outcome.decision === 'pending') {
          outcome.decision = 'held'
          outcome.waitReason = 'generation'
        } else if (outcome.decision === 'admitted' && !outcome.dispatchBatch && !outcome.acknowledged) {
          outcome.decision = 'held'
          outcome.waitReason = 'queue'
        }
      }
      l.generation++; l.charges = 0
    })
  }
  decide(scope: Scope, id: string, generation: number, decision: 'held' | 'admitted', cardId?: string): void {
    this.mutate(s => {
      const l = this.lifetime(s, scope); const o = l.outcomes.find(x => x.id === id)
      if (!o || o.acknowledged || l.generation !== generation || o.generation !== generation || o.decision !== 'pending') throw new Error('Stale recovery decision')
      if (decision !== 'held' && decision !== 'admitted') throw new Error('Invalid decision')
      if (decision === 'admitted' && l.charges >= (l.kind === 'worker' ? 1 : (this.limits.charges ?? 5))) { o.decision = 'held'; o.waitReason = 'cap'; return }
      if (decision === 'admitted') {
        if (!cardId || !valid(cardId) || s.lifetimes.some(x => x.outcomes.some(y => y.cardId === cardId))) throw new Error('Invalid or duplicate card')
        o.cardId = cardId; o.charged = true; l.charges++
      }
      o.decision = decision
    })
  }
  acknowledge(scope: Scope, id: string, sequence: number, generation: number, manualRecovery = false): void {
    this.mutate(s => {
      const l = this.lifetime(s, scope); const o = l.outcomes.find(x => x.id === id && x.sequence === sequence)
      if (!o || o.decision === 'pending' || o.generation !== generation) throw new Error('Invalid acknowledgement')
      if (manualRecovery) {
        if (o.decision !== 'admitted' || !o.dispatchBatch) throw new Error('Protected report has no ambiguous dispatch intent')
        o.manualRecovery = true
      }
      o.acknowledged = true
    })
  }
  holdQueued(scope: Scope, id: string, sequence: number): void {
    this.mutate(s => {
      const o = this.lifetime(s, scope).outcomes.find(x => x.id === id && x.sequence === sequence)
      if (!o || o.decision !== 'admitted' || o.acknowledged || o.dispatchBatch) throw new Error('Invalid queued outcome')
      o.decision = 'held'; o.waitReason = 'queue'
    })
  }
  markLegacyUnreviewed(scope: Scope, id: string): void {
    this.mutate(state => {
      const lifetime = this.lifetime(state, scope)
      const outcome = lifetime.outcomes.find(value => value.id === id && value.sequence === 1)
      if (!lifetime.legacyEligible || !outcome || outcome.decision !== 'held' || outcome.charged || outcome.acknowledged) {
        throw new Error('Invalid protected legacy hold')
      }
      outcome.legacyUnreviewed = true
    })
  }
  dispatch(scope: Scope, batch: string, entries: { id: string; sequence: number }[]): void {
    if (!valid(batch) || !entries.length || new Set(entries.map(e => e.sequence)).size !== entries.length) throw new Error('Invalid batch')
    this.mutate(s => {
      const l = this.lifetime(s, scope)
      const existing = l.outcomes.filter(o => o.dispatchBatch === batch)
      if (existing.length) {
        if (existing.length !== entries.length || !entries.every(e => existing.some(o => o.id === e.id && o.sequence === e.sequence))) throw new Error('Batch mismatch')
        return
      }
      const outcomes = entries.map(e => l.outcomes.find(o => o.id === e.id && o.sequence === e.sequence))
      if (outcomes.some(o => !o || o.decision !== 'admitted' || o.acknowledged || o.dispatchBatch)) throw new Error('Invalid dispatch')
      for (const o of outcomes) o!.dispatchBatch = batch
    })
  }
  retire(scope: Scope): void {
    this.mutate(s => {
      const l = this.lifetime(s, scope)
      let fence = l.retiredThrough ?? 0
      while (l.outcomes.some(o => o.sequence === fence + 1 && o.acknowledged && o.sequence !== l.activeRun?.sequence)) fence++
      l.retiredThrough = fence
      l.outcomes = l.outcomes.filter(o => o.sequence > fence)
    })
  }

}
