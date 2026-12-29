import { describe, expect, test } from 'bun:test'
import type { RecoveryState } from './delegation-recovery-authority.ts'
import { parseDispatchLedger, recordDispatchIntent, type DispatchEntry } from './delegation-recovery-dispatch.ts'

function fixture() {
  const parent = { workspace: '/workspace', parent: 'parent' }
  const entries: DispatchEntry[] = [1, 2, 3].map(index => ({
    scope: { ...parent, child: `child-${index}`, lifetime: `lifetime-${index}` },
    outcomeId: `outcome-${index}`,
    sequence: 1,
    generation: 0,
    cardId: `card-${index}`,
  }))
  const authority: RecoveryState = {
    version: 1,
    lifetimes: entries.map((entry, index) => ({
      scope: { ...entry.scope },
      sequence: 1,
      generation: 0,
      charges: 1,
      outcomes: [{
        id: entry.outcomeId, sequence: 1, generation: 0, captureOrder: index + 1,
        cardId: entry.cardId, decision: 'admitted' as const, body: 'synthetic', charged: true, acknowledged: false,
      }],
    })).reverse(),
  }
  return { authority, request: { parent, batchId: 'batch', entries: entries.slice(0, 2) }, entries }
}

describe('protected parent dispatch intents', () => {
  test('records canonical multi-child order and replays after ACK and retirement', () => {
    const { authority, request, entries } = fixture()
    const first = recordDispatchIntent(authority, [], request)
    expect(first).toEqual({ ledger: [request], recorded: true })
    expect(first.ledger[0]!.entries[0]).not.toBe(request.entries[0])
    const ledger = parseDispatchLedger(JSON.parse(JSON.stringify(first.ledger)))
    authority.lifetimes[1]!.outcomes[0]!.acknowledged = true
    authority.lifetimes[2]!.retiredThrough = 1
    authority.lifetimes[2]!.outcomes = []
    expect(recordDispatchIntent(authority, ledger, request)).toEqual({ ledger, recorded: false })
    expect(() => recordDispatchIntent(authority, ledger, { ...request, entries: [...request.entries].reverse() })).toThrow()
    expect(() => recordDispatchIntent(authority, ledger, { ...request, entries: request.entries.slice(1) })).toThrow()
    expect(() => recordDispatchIntent(authority, ledger, { ...request, entries })).toThrow()
    expect(() => recordDispatchIntent(authority, ledger, { ...request, batchId: 'other' })).toThrow()
    const next = { ...request, batchId: 'other', entries: [entries[2]!] }
    expect(recordDispatchIntent(authority, ledger, next).ledger).toEqual([request, next])
  })

  test('rejects modified tuples, mixed scopes, duplicates and inverted capture order', () => {
    const { authority, request } = fixture()
    const [first, second] = request.entries as [DispatchEntry, DispatchEntry]
    const malformed = [
      [],
      [second, first],
      [first, first],
      [first, { ...second, outcomeId: first.outcomeId }],
      [first, { ...second, cardId: first.cardId }],
      [{ ...first, scope: { ...first.scope, workspace: '/elsewhere' } }],
      [{ ...first, scope: { ...first.scope, parent: 'elsewhere' } }],
      [{ ...first, scope: { ...first.scope, child: second.scope.child } }],
      [{ ...first, scope: { ...first.scope, lifetime: second.scope.lifetime } }],
      [{ ...first, sequence: 2 }],
      [{ ...first, generation: -1 }],
      [{ ...first, generation: 1 }],
      [{ ...first, cardId: 'invented-card' }],
      [{ ...first, outcomeId: 'invented-outcome' }],
      Array.from({ length: 257 }, () => first),
    ]
    const before = structuredClone(authority)
    for (const entries of malformed) {
      expect(() => recordDispatchIntent(authority, [], { ...request, entries })).toThrow()
    }
    expect(authority).toEqual(before)
  })

  test('requires admitted charged outcomes from protected state with a canonical capture order', () => {
    for (const changed of [
      { decision: 'held' as const },
      { charged: false },
      { dispatchBatch: 'legacy' },
      { captureOrder: undefined },
      { captureOrder: 0 },
      { acknowledged: true },
    ]) {
      const { authority, request } = fixture()
      Object.assign(authority.lifetimes[2]!.outcomes[0]!, changed)
      expect(() => recordDispatchIntent(authority, [], request)).toThrow()
    }
  })

  test('isolates batch IDs by parent and workspace while rejecting duplicate ledger ownership', () => {
    const { authority, request } = fixture()
    const { ledger } = recordDispatchIntent(authority, [], request)
    for (const parent of [{ ...request.parent, workspace: '/other' }, { ...request.parent, parent: 'other' }]) {
      const { authority } = fixture()
      const entries = request.entries.map((entry, index) => ({
        ...entry, scope: { ...entry.scope, ...parent, lifetime: `other-${index}` }, cardId: `other-card-${index}`,
      }))
      for (const [index, entry] of entries.entries()) {
        const lifetime = authority.lifetimes[2 - index]!
        lifetime.scope = { ...entry.scope }
        lifetime.outcomes[0]!.cardId = entry.cardId
      }
      expect(recordDispatchIntent(authority, ledger, { ...request, parent, entries }).recorded).toBe(true)
    }
    expect(() => parseDispatchLedger([request, request])).toThrow()
    expect(() => parseDispatchLedger([request, { ...request, batchId: 'other' }])).toThrow()
    expect(() => parseDispatchLedger([{ ...request, unexpected: true }])).toThrow()
    expect(() => parseDispatchLedger([{ ...request, entries: new Array(1) }])).toThrow()
    let accessed = false
    const malformed = { ...request, get batchId() { accessed = true; return 'batch' } }
    expect(() => parseDispatchLedger([malformed])).toThrow()
    expect(accessed).toBe(false)
  })
})
