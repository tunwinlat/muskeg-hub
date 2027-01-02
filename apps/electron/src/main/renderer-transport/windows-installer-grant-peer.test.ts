import { test, expect } from 'bun:test'
import { WindowsLocalInstallerClient, type InstallerRequest } from './windows-installer-client.ts'
import { GrantInstallerPeer, type VerifiedInstallerChannel, type InstallerPeerAuthority } from './windows-installer-grant-peer.ts'
import type { InstallerGrantBinding } from './windows-installer-operation-grants.ts'

type Snapshot = { host: string; binding: InstallerGrantBinding }
const request: InstallerRequest = { protocol: 1, request: 'r1', operation: 'op1', host: 'host1',
  workspace: 'workspace1', attachment: 'attachment1', provider: 'muse', intent: 'install' }
function fixture() {
  const operations = new Map<string, Snapshot>()
  const sent: Array<Record<string, unknown>> = []
  let live = true, throwStart = false, allow = true, hang = false
  const channel: VerifiedInstallerChannel = {
    attest: () => live,
    close: () => { live = false },
    exchange: async input => {
      sent.push({ ...input })
      if (throwStart && input.intent === 'install') throw new Error('lost')
      if (hang && input.intent === 'install') return new Promise(() => {})
      return { protocol: input.protocol, request: input.request, operation: input.operation, host: input.host,
        workspace: input.workspace, attachment: input.attachment, provider: input.provider,
        kind: 'missing', availableVersion: '1.2.3', canInstall: false,
        ...(input.operation ? { phase: 'checking' } : {}) }
    },
  }
  function register(op: string) {
    operations.set(op, { host: 'host1', binding: { operationId: op, workspaceId: 'workspace1',
      attachmentGeneration: 'attachment1', provider: 'muse', action: 'install', catalogRevision: 'approved-42', expectedGeneration: 3 } })
  }
  register('op1')
  const authority: InstallerPeerAuthority = {
    resolve: id => operations.get(id),
    current: snapshot => live && operations.get(snapshot.binding.operationId) === snapshot,
    reserveStart: () => allow,
    requestCurrent: input => {
      // Synthetic trusted main-process fixture registers its own generated ID.
      if (input.intent === 'install' && input.operation && !operations.has(input.operation)) register(input.operation)
      return live && input.host === 'host1' && input.workspace === 'workspace1' && input.attachment === 'attachment1'
    },
    now: () => performance.now(),
  }
  // Resolver returns fresh copies to represent independent host-state reads.
  authority.current = (snapshot => {
    const current = operations.get(snapshot.binding.operationId)
    return live && !!current && current.binding.catalogRevision === snapshot.binding.catalogRevision &&
      current.binding.expectedGeneration === snapshot.binding.expectedGeneration
  })
  const peer = new GrantInstallerPeer(channel, authority)
  return { peer, channel, sent, operations, fail: () => { throwStart = true }, disable: () => { allow = false }, hang: () => { hang = true }, register }
}

test('normal WindowsLocalInstallerClient uses host pins and preserves status polling', async () => {
  const f = fixture()
  const client = new WindowsLocalInstallerClient(async () => f.peer)
  const binding = { host: 'host1', workspace: 'workspace1', attachment: 'attachment1', current: () => true }
  const start = await client.invoke(binding, 'muse', 'install')
  expect(start.state).toBe('pending')
  expect(f.sent[0].catalogRevision).toBe('approved-42')
  expect(f.sent[0].expectedGeneration).toBe(3)
  expect((await client.invoke(binding, 'muse', 'operationStatus')).state).toBe('pending')
  expect(f.sent[1].intent).toBe('operationStatus')
  expect(f.sent[1].catalogRevision).toBeUndefined()
  client.close()
})

test('mismatch, renderer pin injection and repeated starts are refused', async () => {
  const f = fixture(), signal = new AbortController().signal
  await expect(f.peer.exchange({ ...request, workspace: 'foreign' }, signal)).rejects.toThrow()
  await expect(f.peer.exchange({ ...request, catalogRevision: 'attacker' } as InstallerRequest, signal)).rejects.toThrow()
  expect(f.sent).toHaveLength(0)
  await f.peer.exchange(request, signal)
  await expect(f.peer.exchange(request, signal)).rejects.toThrow()
  expect(f.sent).toHaveLength(1)
})

test('lost dispatch and cancellation never reissue a start', async () => {
  const f = fixture(), controller = new AbortController()
  f.fail()
  await expect(f.peer.exchange(request, controller.signal)).rejects.toThrow('uncertain')
  f.register('op2')
  await expect(f.peer.exchange({ ...request, operation: 'op2' }, controller.signal)).rejects.toThrow()
  expect(f.sent).toHaveLength(1)
  const g = fixture(), cancelled = new AbortController()
  cancelled.abort()
  await expect(g.peer.exchange(request, cancelled.signal)).rejects.toThrow()
  expect(g.sent).toHaveLength(0)
})

test('unresolved durable gate and stale host attachment refuse start', async () => {
  const f = fixture(); f.disable()
  await expect(f.peer.exchange(request, new AbortController().signal)).rejects.toThrow()
  await expect(f.peer.exchange({ ...request, attachment: 'stale' }, new AbortController().signal)).rejects.toThrow()
  expect(f.sent).toHaveLength(0)
})

test('aborting an ignored channel request returns uncertain without replay', async () => {
  const f = fixture(), controller = new AbortController()
  f.hang()
  const pending = f.peer.exchange(request, controller.signal)
  controller.abort()
  await expect(pending).rejects.toThrow('uncertain')
  f.register('op2')
  await expect(f.peer.exchange({ ...request, operation: 'op2' }, new AbortController().signal)).rejects.toThrow()
  expect(f.sent).toHaveLength(1)
})

test('a changed catalog after dispatch makes response uncertain', async () => {
  const f = fixture(), signal = new AbortController().signal
  const pending = f.peer.exchange(request, signal)
  const snapshot = f.operations.get('op1')!
  f.operations.set('op1', { ...snapshot, binding: { ...snapshot.binding, catalogRevision: 'new' } })
  await expect(pending).rejects.toThrow('uncertain')
  expect(f.sent).toHaveLength(1)
})

test('synchronous abort and rejected channel promise remain observed and fenced', async () => {
  const f = fixture(), controller = new AbortController()
  const unhandled: unknown[] = []
  const capture = (reason: unknown) => { unhandled.push(reason) }
  process.on('unhandledRejection', capture)
  try {
    f.channel.exchange = () => {
      controller.abort()
      return Promise.reject(new Error('simultaneous loss'))
    }
    await expect(f.peer.exchange(request, controller.signal)).rejects.toThrow('uncertain')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(unhandled).toHaveLength(0)
    f.register('op2')
    await expect(f.peer.exchange({ ...request, operation: 'op2' }, new AbortController().signal)).rejects.toThrow()
  } finally {
    process.off('unhandledRejection', capture)
  }
})
