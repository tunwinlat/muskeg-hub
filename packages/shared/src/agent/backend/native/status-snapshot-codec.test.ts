import { expect, test } from 'bun:test'
import { decodeStatusSnapshot, encodeStatusSnapshot } from './status-registry.ts'

const a = 'a'.repeat(32), b = 'b'.repeat(32)
const scope = { provider: 'muse' as const, workspaceId: 'workspace', profileId: 'π' }
const bytes = (s: string) => new TextEncoder().encode(s)

test('snapshot encoding is deterministic and round trips non-ASCII identities', () => {
  const record = { scope, launchId: a }
  const first = encodeStatusSnapshot({ version: 1, unresolved: [record], used: [b, a] })
  const second = encodeStatusSnapshot({ used: [a, b], unresolved: [record], version: 1 })
  expect(first).toEqual(second)
  expect(decodeStatusSnapshot(first).unresolved).toEqual([record])
})

test('strict decoding rejects malformed, noncanonical and invalid snapshots', () => {
  const bad = [
    new Uint8Array(), new Uint8Array(1024 * 1024 + 1), new Uint8Array([0xff]),
    bytes('{"version":1,"version":1,"unresolved":[],"used":[]}'),
    bytes('{"version":1,"unresolved":[],"used":[],"extra":true}'),
    bytes('{ "version":1,"unresolved":[],"used":[]}'),
    bytes(JSON.stringify({ version: 1, unresolved: [{ scope, launchId: a }], used: [] })),
    bytes(JSON.stringify({ version: 1, unresolved: [], used: [a, a] })),
    bytes(JSON.stringify({ version: 1, unresolved: [], used: [b, a] })),
  ]
  for (const input of bad) expect(() => decodeStatusSnapshot(input)).toThrow()
  expect(() => encodeStatusSnapshot({ version: 1, unresolved: [{ scope: { ...scope, profileId: '\ud800' }, launchId: a }], used: [a] })).toThrow()
})
