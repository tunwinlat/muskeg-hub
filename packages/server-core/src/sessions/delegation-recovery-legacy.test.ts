import { expect, test } from 'bun:test'
import { legacyDeferredDisplayBodies, legacyPendingMigrationCandidate } from './delegation-recovery-legacy.ts'

const scope = { workspace: '/workspace', parent: 'lead', child: 'member', lifetime: 'registered-lifetime' }
const bindings = {
  lookup(workspace: string, parent: string, child: string) {
    if (workspace !== scope.workspace || parent !== scope.parent || child !== scope.child) {
      throw new Error('Unknown binding')
    }
    return scope
  },
}

test('legacy display keeps exact string bodies, order, and duplicates', () => {
  const original = [' report ', '', ' report ']
  const bodies = legacyDeferredDisplayBodies(original)
  expect(bodies).toEqual(original)
  expect(bodies).not.toBe(original)
  for (const invalid of [null, undefined, 'body', { body: 'body' }]) {
    expect(legacyDeferredDisplayBodies(invalid)).toEqual([])
  }
})

test('mixed sidecars expose only strings, even when a receipt matches a report-like header', () => {
  const body = '[Team update — delivered] report (session member).'
  expect(legacyDeferredDisplayBodies([
    { receipt: { childId: 'member', parentId: 'lead', reportId: 'before-body' } },
    body,
    { receipt: { childId: 'member', parentId: 'lead', reportId: 'after-body' } },
    { body: 'hidden object body', reportPending: true, status: 'delivered' },
    ['nested body'], null, false, body,
  ])).toEqual([body, body])
})

test('terminal pending snapshots yield explicitly ambiguous candidates with runtime scope only', () => {
  for (const status of ['delivered', 'failed', 'stopped'] as const) {
    const pending = {
      reportPending: true, status, reportId: 'legacy-id', updatedAt: 42,
      parentSessionId: 'different-parent', transcript: [{ id: 'legacy-id' }],
    }
    const candidate = legacyPendingMigrationCandidate(bindings, scope, pending)
    expect(candidate).toEqual({ scope, outcome: status, disposition: 'ambiguous-held-retriable' })
    expect(candidate?.scope).not.toBe(scope)
  }
})

test('absent, malformed, or nonterminal pending markers never look up authority', () => {
  const unused = { lookup() { throw new Error('Unexpected lookup') } }
  for (const pending of [
    { status: 'delivered' }, { reportPending: false, status: 'stopped' },
    { reportPending: 'true', status: 'failed' }, { reportPending: true, status: 'running' },
    { reportPending: true, status: 'unknown' }, { reportPending: true },
  ]) {
    expect(legacyPendingMigrationCandidate(unused, scope, pending)).toBeUndefined()
  }
})

test('unknown scopes and mismatched binding lifetimes fail closed', () => {
  const pending = { reportPending: true, status: 'delivered' }
  for (const mismatch of [{ workspace: '/other' }, { parent: 'other' }, { child: 'other' }]) {
    expect(() => legacyPendingMigrationCandidate(bindings, { ...scope, ...mismatch }, pending)).toThrow('Unknown binding')
    const wrongBinding = { lookup: () => ({ ...scope, ...mismatch }) }
    expect(() => legacyPendingMigrationCandidate(wrongBinding, scope, pending)).toThrow('Legacy recovery binding mismatch')
  }
  expect(() => legacyPendingMigrationCandidate(bindings, { ...scope, lifetime: 'stale' }, pending))
    .toThrow('Legacy recovery binding mismatch')
})
