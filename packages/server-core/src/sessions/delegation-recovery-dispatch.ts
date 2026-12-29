import type { RecoveryState, Scope } from './delegation-recovery-authority.ts'

export type DispatchParent = Readonly<Pick<Scope, 'workspace' | 'parent'>>
export type DispatchEntry = Readonly<{
  scope: Readonly<Scope>
  outcomeId: string
  sequence: number
  generation: number
  cardId: string
}>
export type DispatchIntent = Readonly<{
  parent: DispatchParent
  batchId: string
  entries: readonly DispatchEntry[]
}>
export type DispatchLedger = readonly DispatchIntent[]

const MAX_BATCH_ENTRIES = 256
const MAX_LEDGER_ENTRIES = 10_000

function requireDispatch(condition: unknown): asserts condition {
  if (!condition) throw new Error('Invalid protected dispatch intent')
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512
}

function count(value: unknown, minimum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum
}

function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  requireDispatch(value !== null && typeof value === 'object')
  const prototype = Object.getPrototypeOf(value)
  requireDispatch(prototype === Object.prototype || prototype === null)
  requireDispatch(Reflect.ownKeys(value).length === keys.length)
  const descriptors = Object.getOwnPropertyDescriptors(value)
  requireDispatch(keys.every(key => Object.hasOwn(descriptors, key)
    && descriptors[key]?.enumerable && Object.hasOwn(descriptors[key]!, 'value')))
  return value as Record<string, unknown>
}

function parentScope(value: unknown): DispatchParent {
  const { workspace, parent } = record(value, ['workspace', 'parent'])
  requireDispatch(validId(workspace) && validId(parent))
  return { workspace, parent }
}

function entryScope(value: unknown): Scope {
  const { workspace, parent, child, lifetime } = record(value, ['workspace', 'parent', 'child', 'lifetime'])
  requireDispatch(validId(workspace) && validId(parent) && validId(child) && validId(lifetime) && parent !== child)
  return { workspace, parent, child, lifetime }
}

function sameParent(a: DispatchParent, b: DispatchParent): boolean {
  return a.workspace === b.workspace && a.parent === b.parent
}

function batchKey(intent: DispatchIntent): string {
  return JSON.stringify([intent.parent.workspace, intent.parent.parent, intent.batchId])
}

function outcomeKey(entry: DispatchEntry): string {
  const { workspace, parent, child, lifetime } = entry.scope
  return JSON.stringify([workspace, parent, child, lifetime, entry.outcomeId])
}

function parseIntent(value: unknown): DispatchIntent {
  const raw = record(value, ['parent', 'batchId', 'entries'])
  const parent = parentScope(raw.parent)
  const { batchId, entries } = raw
  requireDispatch(validId(batchId) && Array.isArray(entries) && entries.length > 0 && entries.length <= MAX_BATCH_ENTRIES)
  const outcomeIds = new Set<string>()
  const cardIds = new Set<string>()
  const parsed: DispatchEntry[] = []
  for (const value of entries) {
    const { scope: rawScope, outcomeId, sequence, generation, cardId } = record(value, [
      'scope', 'outcomeId', 'sequence', 'generation', 'cardId',
    ])
    const scope = entryScope(rawScope)
    requireDispatch(sameParent(scope, parent) && validId(outcomeId) && validId(cardId)
      && count(sequence, 1) && count(generation, 0))
    requireDispatch(!outcomeIds.has(outcomeId) && !cardIds.has(cardId))
    outcomeIds.add(outcomeId)
    cardIds.add(cardId)
    parsed.push({ scope, outcomeId, sequence, generation, cardId })
  }
  return { parent, batchId, entries: parsed }
}

function indexLedger(ledger: DispatchLedger) {
  const batches = new Map<string, DispatchIntent>()
  const outcomes = new Set<string>()
  const cards = new Set<string>()
  for (const intent of ledger) {
    const key = batchKey(intent)
    requireDispatch(!batches.has(key))
    batches.set(key, intent)
    for (const entry of intent.entries) {
      const key = outcomeKey(entry)
      requireDispatch(outcomes.size < MAX_LEDGER_ENTRIES && !outcomes.has(key) && !cards.has(entry.cardId))
      outcomes.add(key)
      cards.add(entry.cardId)
    }
  }
  return { batches, outcomes, cards }
}

/** Decode the ledger inside the protected snapshot parser. No outcome bodies are stored here. */
export function parseDispatchLedger(value: unknown): DispatchLedger {
  requireDispatch(Array.isArray(value) && value.length <= MAX_LEDGER_ENTRIES)
  const ledger: DispatchIntent[] = []
  let entryCount = 0
  for (const raw of value) {
    const intent = parseIntent(raw)
    entryCount += intent.entries.length
    requireDispatch(entryCount <= MAX_LEDGER_ENTRIES)
    ledger.push(intent)
  }
  indexLedger(ledger)
  return ledger
}

/**
 * Use a parsed ledger and the authority snapshot from the same protected transaction.
 * Only a recorded intent can be replayed after acknowledgement or retirement.
 * Commit the returned ledger before starting any external work.
 */
export function recordDispatchIntent(
  authority: RecoveryState,
  ledger: DispatchLedger,
  request: DispatchIntent,
): { ledger: DispatchLedger; recorded: boolean } {
  const intent = parseIntent(request)
  const { batches, outcomes, cards } = indexLedger(ledger)
  const existing = batches.get(batchKey(intent))
  if (existing) {
    requireDispatch(existing.entries.length === intent.entries.length
      && existing.entries.every((entry, index) => {
        const candidate = intent.entries[index]!
        return outcomeKey(entry) === outcomeKey(candidate) && entry.sequence === candidate.sequence
          && entry.generation === candidate.generation && entry.cardId === candidate.cardId
      }))
    return { ledger, recorded: false }
  }

  requireDispatch(outcomes.size + intent.entries.length <= MAX_LEDGER_ENTRIES)
  const lifetimes = new Map(authority.lifetimes.map(lifetime => [lifetime.scope.lifetime, lifetime]))
  let lastCaptureOrder = 0
  for (const entry of intent.entries) {
    requireDispatch(!outcomes.has(outcomeKey(entry)) && !cards.has(entry.cardId))
    const lifetime = lifetimes.get(entry.scope.lifetime)
    requireDispatch(lifetime && sameParent(lifetime.scope, intent.parent) && lifetime.scope.child === entry.scope.child)
    const outcome = lifetime.outcomes.find(outcome => outcome.sequence === entry.sequence)
    requireDispatch(outcome && outcome.id === entry.outcomeId && outcome.generation === entry.generation
      && outcome.cardId === entry.cardId && outcome.decision === 'admitted' && outcome.charged === true
      && outcome.acknowledged === false && outcome.dispatchBatch === undefined)
    requireDispatch(count(outcome.captureOrder, 1) && outcome.captureOrder > lastCaptureOrder)
    lastCaptureOrder = outcome.captureOrder
  }
  return { ledger: [...ledger, intent], recorded: true }
}
