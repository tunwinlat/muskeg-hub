import { test, expect } from 'bun:test'
import { receiveInstallerEnvelope, type ReceiverAuthority, type TrustedActivation } from './windows-installer-envelope-receiver.ts'

const binding: TrustedActivation = { operation: 'op1', host: 'host1', workspace: 'workspace1', attachment: 'attachment1',
  provider: 'muse', action: 'install', catalogRevision: 'catalog-1', expectedGeneration: 4 }
const envelope = { protocol: 1, request: 'req1', operation: 'op1', host: 'host1', workspace: 'workspace1',
  attachment: 'attachment1', provider: 'muse', intent: 'install', catalogRevision: 'catalog-1', expectedGeneration: 4 }
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
function fixture() {
  const peer = {}, other = {}, controller = new AbortController()
  let active = true, claimed = false, dispatched = 0
  const authority: ReceiverAuthority = {
    resolve: (_operation, candidate) => candidate === peer ? binding : undefined,
    current: (_binding, candidate) => active && candidate === peer,
    claim: () => { if (claimed) return false; claimed = true; return true },
  }
  const receive = (bytes = encode(envelope), target = peer) =>
    receiveInstallerEnvelope(bytes, target, controller.signal, authority, value => { expect(value).toEqual(binding); dispatched++ })
  return { peer, other, controller, authority, receive, stop: () => { active = false }, count: () => dispatched }
}

test('accepts exactly one trusted activation and refuses replay or foreign peer', () => {
  const f = fixture()
  expect(f.receive(encode(envelope), f.other)).toBe('refused')
  expect(f.receive()).toBe('dispatched')
  expect(f.receive()).toBe('refused')
  expect(f.count()).toBe(1)
})

test('rejects every mismatched binding and extra fields', () => {
  const cases = { operation: 'op2', host: 'host2', workspace: 'other', attachment: 'other', provider: 'antigravity',
    intent: 'update', catalogRevision: 'other', expectedGeneration: 5 }
  for (const [key, value] of Object.entries(cases)) {
    const f = fixture()
    expect(f.receive(encode({ ...envelope, [key]: value }))).toBe('refused')
    expect(f.count()).toBe(0)
  }
  const f = fixture()
  expect(f.receive(encode({ ...envelope, path: 'injected' }))).toBe('refused')
  expect(f.receive(encode({ ...envelope, expectedGeneration: -1 }))).toBe('refused')
})

test('rejects malformed, noncanonical, duplicate-key and oversized frames', () => {
  const f = fixture()
  expect(f.receive(new Uint8Array([0xff]))).toBe('refused')
  expect(f.receive(new Uint8Array(4097))).toBe('refused')
  expect(f.receive(new TextEncoder().encode(JSON.stringify(envelope) + ' '))).toBe('refused')
  expect(f.receive(new TextEncoder().encode(JSON.stringify(envelope).replace('"protocol":1', '"protocol":1,"protocol":1')))).toBe('refused')
  expect(f.count()).toBe(0)
})

test('lost, revoked or cancelled dispatch remains consumed', () => {
  const f = fixture()
  expect(receiveInstallerEnvelope(encode(envelope), f.peer, f.controller.signal, f.authority, () => { throw Error('lost') })).toBe('uncertain')
  expect(f.receive()).toBe('refused')
  const g = fixture(); g.stop()
  expect(g.receive()).toBe('refused')
  const h = fixture(); h.controller.abort()
  expect(h.receive()).toBe('refused')
})

test('claim reentrancy cannot cause a second dispatch', () => {
  const f = fixture()
  const original = f.authority.claim
  let inside = false
  f.authority.claim = (value, peer) => {
    const result = original(value, peer)
    if (!inside) { inside = true; expect(f.receive()).toBe('refused') }
    return result
  }
  expect(f.receive()).toBe('dispatched')
  expect(f.count()).toBe(1)
})

test('uncertain claim and cancellation during claim never dispatch', async () => {
  const f = fixture()
  f.authority.claim = () => { throw Error('unknown commit') }
  expect(f.receive()).toBe('uncertain')
  expect(f.count()).toBe(0)
  const g = fixture()
  g.authority.claim = (() => Promise.reject(new Error('invalid async claim'))) as unknown as ReceiverAuthority['claim']
  expect(g.receive()).toBe('uncertain')
  await Promise.resolve()
  expect(g.count()).toBe(0)
  const h = fixture()
  h.authority.claim = () => { h.controller.abort(); return true }
  expect(h.receive()).toBe('refused')
  expect(h.count()).toBe(0)
})
