import { test, expect } from 'bun:test'
import { GrantInstallerPeer, type VerifiedInstallerChannel } from '../../../apps/electron/src/main/renderer-transport/windows-installer-grant-peer.ts'
import type { InstallerRequest } from '../../../apps/electron/src/main/renderer-transport/windows-installer-client.ts'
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
  expect(f.receive(new TextEncoder().encode('\uFEFF' + JSON.stringify(envelope)))).toBe('refused')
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

test('cancellation during final authority check leaves the claim consumed without dispatch', () => {
  const f = fixture()
  const current = f.authority.current
  let checks = 0
  f.authority.current = (binding, peer) => {
    if (++checks === 2) f.controller.abort()
    return current(binding, peer)
  }
  expect(f.receive()).toBe('refused')
  expect(f.authority.claim(binding, f.peer)).toBe(false)
  expect(f.count()).toBe(0)
})

test('the host wrapper emits a receiver-compatible activation and lost replies never replay it on a replacement peer', async () => {
  const request: InstallerRequest = {
    protocol: 1, request: envelope.request, operation: binding.operation, host: binding.host,
    workspace: binding.workspace, attachment: binding.attachment, provider: binding.provider, intent: binding.action,
  }
  const snapshot = {
    host: binding.host,
    binding: { operationId: binding.operation, workspaceId: binding.workspace, attachmentGeneration: binding.attachment,
      provider: binding.provider, action: binding.action, catalogRevision: binding.catalogRevision,
      expectedGeneration: binding.expectedGeneration },
  }
  const consumed = new Set<string>()
  const outcomes: Array<'refused' | 'dispatched' | 'uncertain'> = []
  let activations = 0
  function connect() {
    let live = true
    const receiver: ReceiverAuthority = {
      resolve: (id, peer) => id === binding.operation && peer === channel && live ? binding : undefined,
      current: (_binding, peer) => peer === channel && live,
      claim: grant => {
        if (consumed.has(grant.operation)) return false
        consumed.add(grant.operation)
        return true
      },
    }
    const channel: VerifiedInstallerChannel = {
      attest: () => live,
      close: () => { live = false },
      exchange: async (input, signal) => {
        const outcome = receiveInstallerEnvelope(encode(input), channel, signal, receiver, () => { activations++ })
        outcomes.push(outcome)
        if (outcome === 'dispatched') throw new Error('Simulated loss of activation reply')
        throw new Error('Receiver refused activation')
      },
    }
    return new GrantInstallerPeer(channel, {
      resolve: id => id === binding.operation ? snapshot : undefined,
      current: () => live,
      reserveStart: () => true, // This test places the synthetic replay fence at the receiver.
      requestCurrent: () => live,
      now: () => performance.now(),
    })
  }
  const first = connect()
  await expect(first.exchange(request, new AbortController().signal)).rejects.toThrow('uncertain')
  first.close()
  expect(activations).toBe(1)
  const replacement = connect()
  await expect(replacement.exchange({ ...request, request: 'retry' }, new AbortController().signal)).rejects.toThrow()
  replacement.close()
  expect(outcomes).toEqual(['dispatched', 'refused'])
  expect(activations).toBe(1)
})
