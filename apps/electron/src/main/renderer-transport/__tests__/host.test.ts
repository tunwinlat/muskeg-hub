import { describe, expect, it } from 'bun:test'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { RendererTransportHost, type HostOptions } from '../host'
import type { HostOAuth } from '../oauth'
import { WindowsLocalInstallerClient, type InstallerRequest } from '../windows-installer-client'
import { connectedState, FakeClient, FakeWebContents, fakeHandle, silentLog } from './fakes'

/** A client whose requests fail once the connection has been destroyed, like the real one. */
function setup(flows: (deps: Parameters<NonNullable<HostOptions['createOAuth']>>[0], handle: ReturnType<typeof fakeHandle>) => Partial<HostOAuth>, cancelGraceMs = 1000) {
  const client = new FakeClient()
  const handle = fakeHandle(client)
  const sent: string[] = []
  const destroy = handle.destroy
  handle.destroy = () => { destroy(); client.invokeImpl = () => { throw new Error('Client destroyed') } }
  const baseInvoke = client.invoke.bind(client)
  client.invoke = async (channel: string, ...args: any[]) => {
    const result = await baseInvoke(channel, ...args) // throws once destroyed
    sent.push(channel)
    return result
  }
  const host = new RendererTransportHost({
    webContents: new FakeWebContents(1),
    handle,
    openExternal: async () => {},
    vcredist: () => ({ missing: false }),
    log: silentLog(),
    cancelGraceMs,
    createOAuth: (deps) => ({
      performSource: async () => ({ success: false }),
      startChatGpt: async () => ({ success: false }),
      startClaude: async () => ({ success: false }),
      ...flows(deps, handle),
    }),
  })
  return { host, handle, client, sent }
}

const tick = (ms = 0) => new Promise(r => setTimeout(r, ms))
const abortion = (signal: AbortSignal) => new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))

it('allows direct creation only through a current embedded attachment', async () => {
  const handle = fakeHandle()
  const calls: unknown[][] = []
  handle.localInstallerWorkspace = attachment => attachment === 'local' ? 'workspace' : undefined
  handle.client.invokeInNativeSetupAttachment = async (...args) => { calls.push(args); return { id: 'session' } }
  const host = new RendererTransportHost({ webContents: new FakeWebContents(1), handle, openExternal: async () => {}, vcredist: () => ({ missing: false }), log: silentLog() })
  const options = { windowsDirect: { provider: 'muse' }, llmConnection: 'connection', model: 'model', permissionMode: 'allow-all', enabledSourceSlugs: [] }
  try {
    expect((await host.invoke(RPC_CHANNELS.sessions.CREATE, ['local', 'workspace', options])).ok).toBe(true)
    expect(calls).toEqual([['local', RPC_CHANNELS.sessions.CREATE, 'workspace', options]])
    expect((await host.invoke(RPC_CHANNELS.sessions.CREATE, ['remote', 'workspace', options])).ok).toBe(false)
    expect((await host.invoke(RPC_CHANNELS.sessions.CREATE, ['local', 'workspace', { ...options, enabledSourceSlugs: ['source'] }])).ok).toBe(false)
    expect((await host.invoke(RPC_CHANNELS.sessions.CREATE, ['local', 'workspace', { ...options, isPrivate: true, privacyMode: 'strict' }])).ok).toBe(false)
    expect((await host.invoke(RPC_CHANNELS.sessions.SEND_MESSAGE, ['local', 'session', 'hello', undefined, undefined, {}])).ok).toBe(true)
    expect((await host.invoke(RPC_CHANNELS.sessions.CANCEL, ['local', 'session', false])).ok).toBe(true)
    expect((await host.invoke(RPC_CHANNELS.sessions.RESPOND_TO_PERMISSION, ['local', 'session', 'request', true, false, undefined])).ok).toBe(true)
    expect((await host.invoke(RPC_CHANNELS.sessions.SEND_MESSAGE, ['remote', 'session', 'hello', undefined, undefined, {}])).ok).toBe(false)
    expect(calls.slice(1)).toEqual([
      ['local', RPC_CHANNELS.sessions.SEND_MESSAGE, 'session', 'hello', undefined, undefined, {}],
      ['local', RPC_CHANNELS.sessions.CANCEL, 'session', false],
      ['local', RPC_CHANNELS.sessions.RESPOND_TO_PERMISSION, 'session', 'request', true, false, undefined],
    ])
    expect((await host.invoke(RPC_CHANNELS.sessions.CREATE, ['local', 'workspace', { ...options, isPrivate: true, privacyMode: 'standard' }])).ok).toBe(false)
    const standard = { ...options, windowsDirect: { provider: 'muse', consentReceiptId: 'receipt' }, isPrivate: true, privacyMode: 'standard' }
    expect((await host.invoke(RPC_CHANNELS.sessions.CREATE, ['local', 'workspace', standard])).ok).toBe(true)
    expect(calls.at(-1)).toEqual(['local', RPC_CHANNELS.sessions.CREATE, 'workspace', standard])
    for (const provider of ['codex', 'antigravity']) {
      const direct = { ...standard, windowsDirect: { provider, consentReceiptId: 'receipt' } }
      expect((await host.invoke(RPC_CHANNELS.sessions.CREATE, ['local', 'workspace', direct])).ok).toBe(true)
      expect(calls.at(-1)).toEqual(['local', RPC_CHANNELS.sessions.CREATE, 'workspace', direct])
    }
  } finally { await host.dispose() }
})

it('removes remote URL secrets and peer-supplied error text from renderer state and logs', async () => {
  const client = new FakeClient()
  client.state = connectedState({ mode: 'remote', url: 'wss://user:synthetic-secret@example.test/?token=synthetic-secret', lastError: { kind: 'network', message: 'synthetic-secret' }, lastClose: { code: 1006, reason: 'synthetic-secret' } })
  const handle = fakeHandle(client)
  const webContents = new FakeWebContents(1)
  const log = silentLog()
  const host = new RendererTransportHost({ webContents, handle, openExternal: async () => {}, vcredist: () => ({ missing: false }), log })
  const info = host.initInfo()
  expect(JSON.stringify(info)).not.toContain('synthetic-secret')
  client.setState({ ...client.state, status: 'failed' })
  expect(JSON.stringify(webContents.sent)).not.toContain('synthetic-secret')
  expect(JSON.stringify(log.errors)).not.toContain('synthetic-secret')
  await host.dispose()
})

describe('Windows installer attachment', () => {
  it('preserves the attached account and models with or without installer metadata', async () => {
    const handle = fakeHandle()
    const account = { state: 'connected', models: [{ id: 'fixture-model', name: 'Fixture' }] }
    handle.client.invokeInNativeSetupAttachment = async () => account
    handle.localInstallerWorkspace = attachment => attachment === 'local-attachment' ? 'local-workspace' : undefined
    let provisioned = false
    let updating = false
    const windowsInstaller = new WindowsLocalInstallerClient(async () => provisioned ? {
      attest: () => true,
      exchange: async request => ({ ...request, kind: 'managed', installedVersion: 'fixture-1',
        ...(updating && { phase: 'checking' as const }) }),
      close: () => {},
    } : undefined)
    const host = new RendererTransportHost({
      webContents: new FakeWebContents(1), handle, windowsInstaller,
      openExternal: async () => {}, vcredist: () => ({ missing: false }), log: silentLog(),
    })
    const read = () => host.invoke(RPC_CHANNELS.nativeAgent.SETUP, ['muse', 'status', 'local-attachment'])
    try {
      expect(await read()).toEqual({ ok: true, value: account })
      provisioned = true
      expect(await read()).toEqual({ ok: true, value: { ...account, runtime: expect.objectContaining({
        kind: 'managed', installedVersion: 'fixture-1',
      }) } })
      updating = true
      expect(await host.invoke(RPC_CHANNELS.nativeAgent.SETUP, ['muse', 'update', 'local-attachment'])).toMatchObject({ ok: true })
      expect(await read()).toMatchObject({ ok: true, value: { ...account, runtime: { operation: { phase: 'checking' } } } })
    } finally { await host.dispose() }
  })

  it('suppresses local Windows status after its workspace attachment changes', async () => {
    const handle = fakeHandle()
    let active = true
    handle.localInstallerWorkspace = () => active ? 'local-workspace' : undefined
    handle.client.invokeInNativeSetupAttachment = async () => {
      active = false
      return { state: 'connected' }
    }
    const host = new RendererTransportHost({
      webContents: new FakeWebContents(1), handle,
      windowsInstaller: new WindowsLocalInstallerClient(async () => { throw new Error('stale installer read') }),
      openExternal: async () => {}, vcredist: () => ({ missing: false }), log: silentLog(),
    })
    try {
      expect(await host.invoke(RPC_CHANNELS.nativeAgent.SETUP, ['muse', 'status', 'local-attachment']))
        .toMatchObject({ ok: false, error: { code: 'STALE_WORKSPACE_ATTACHMENT' } })
    } finally { await host.dispose() }
  })

  it('derives the owner in main and revokes it when the managed local workspace changes', async () => {
    const handle = fakeHandle()
    const calls: InstallerRequest[] = []
    let closed = 0
    const windowsInstaller = new WindowsLocalInstallerClient(async () => ({
      attest: () => true,
      exchange: async request => {
        calls.push(request)
        return { ...request, kind: 'missing', availableVersion: 'fixture-1', phase: 'checking' }
      },
      close: () => { closed++ },
    }))
    let active = 'local-workspace'
    handle.localInstallerWorkspace = attachment => attachment === 'local-attachment' ? active : undefined
    const host = new RendererTransportHost({
      webContents: new FakeWebContents(1), handle, windowsInstaller,
      openExternal: async () => {}, vcredist: () => ({ missing: false }), log: silentLog(),
    })
    const channel = RPC_CHANNELS.nativeAgent.SETUP
    expect((await host.invoke(channel, ['muse', 'install', 'remote-attachment'])).ok).toBe(false)
    expect((await host.invoke(channel, ['muse', 'install', 'local-attachment', 'external-file'])).ok).toBe(false)
    expect(calls).toHaveLength(0)
    expect((await host.invoke(channel, ['muse', 'install', 'local-attachment'])).ok).toBe(true)
    expect(calls[0]).toMatchObject({ workspace: 'local-workspace', host: host.id, attachment: 'local-attachment' })
    active = 'another-workspace'
    handle.client.setState(connectedState())
    expect(closed).toBe(1)
    await host.dispose()
  })

  it('leaves remote native setup on the existing workspace RPC', async () => {
    const handle = fakeHandle()
    let connectedInstaller = false
    let remoteCall: unknown[] | undefined
    Object.assign(handle.client, {
      invokeInNativeSetupAttachment: async (...args: unknown[]) => {
        remoteCall = args
        return { state: 'missing' }
      },
    })
    handle.localInstallerWorkspace = () => undefined
    const host = new RendererTransportHost({
      webContents: new FakeWebContents(2), handle,
      windowsInstaller: new WindowsLocalInstallerClient(async () => { connectedInstaller = true; return undefined }),
      openExternal: async () => {}, vcredist: () => ({ missing: false }), log: silentLog(),
    })
    const channel = RPC_CHANNELS.nativeAgent.SETUP
    expect(await host.invoke(channel, ['muse', 'status', 'remote-attachment'])).toEqual({
      ok: true, value: { state: 'missing' },
    })
    expect(remoteCall).toEqual(['remote-attachment', channel, 'muse', 'status'])
    expect(connectedInstaller).toBe(false)
    await host.dispose()
  })
})

describe('RendererTransportHost.dispose and running sign-ins', () => {
  it('closes at once when no sign-in is running', () => {
    const { host, handle } = setup(() => ({}))
    void host.dispose()
    expect(handle.destroyed).toBe(1)
  })

  it('lets a running sign-in send its (awaited) cancel before the connection is closed', async () => {
    const { host, handle, client, sent } = setup((deps) => ({
      startChatGpt: async () => {
        await abortion(deps.signal)
        await deps.invoke('chatgpt:cancelOAuth', { state: 's' })
        return { success: false }
      },
    }))
    client.invokeImpl = async () => { await tick(40); return undefined } // the server takes a moment
    const flow = host.oauth.startChatGpt('my-connection')
    await tick()
    const disposal = host.dispose()
    await tick(5)
    expect(handle.destroyed).toBe(0) // still open while the flow finishes
    await disposal
    await flow
    expect(sent).toEqual(['chatgpt:cancelOAuth'])
    expect(handle.destroyed).toBe(1)
  })

  it('also waits for a cancel the flow fires and forgets (source sign-in abandons this way)', async () => {
    const { host, handle, client, sent } = setup((deps) => ({
      performSource: async () => {
        await abortion(deps.signal)
        void deps.invoke('oauth:cancel', { flowId: 'f' }).catch(() => {}) // not awaited
        return { success: false, error: 'stopped' }
      },
    }))
    client.invokeImpl = async () => { await tick(30); return undefined }
    const flow = host.oauth.performSource({ sourceSlug: 'github' })
    await tick()
    await host.dispose()
    expect(await flow).toEqual({ success: false, error: 'stopped' })
    expect(sent).toEqual(['oauth:cancel'])
    expect(handle.destroyed).toBe(1)
  })

  it('without the wait the same cancel would have failed (guard for the fake)', async () => {
    const { handle, client } = setup(() => ({}))
    handle.destroy()
    await expect(client.invoke('oauth:cancel')).rejects.toThrow('Client destroyed')
  })

  it('does not wait longer than the grace period for a flow that never stops', async () => {
    const { host, handle } = setup(() => ({ startClaude: () => new Promise(() => {}) }), 40)
    void host.oauth.startClaude()
    const start = Date.now()
    await host.dispose()
    expect(handle.destroyed).toBe(1)
    expect(Date.now() - start).toBeLessThan(500)
    expect(Date.now() - start).toBeGreaterThanOrEqual(30)
  })

  it('disposing twice closes once', async () => {
    const { host, handle } = setup((deps) => ({ startChatGpt: async () => { await abortion(deps.signal); return { success: false } } }))
    void host.oauth.startChatGpt('x')
    await tick()
    await Promise.all([host.dispose(), host.dispose()])
    expect(handle.destroyed).toBe(1)
  })

  it('stops forwarding events and refuses new requests as soon as dispose starts', async () => {
    const { host, client } = setup((deps) => ({ startChatGpt: async () => { await abortion(deps.signal); await tick(20); return { success: false } } }))
    void host.oauth.startChatGpt('x')
    await tick()
    const disposal = host.dispose()
    expect(await host.invoke('sessions:get', [])).toMatchObject({ ok: false, error: { message: 'Transport closed' } })
    expect(host.subscribe('__transport:reconnected')).toBe(false)
    await disposal
    expect(client.listenerCount('__transport:reconnected')).toBe(0)
  })
})
