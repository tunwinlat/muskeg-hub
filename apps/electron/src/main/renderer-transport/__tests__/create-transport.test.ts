import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { describe, expect, it } from 'bun:test'
import { CLIENT_BROWSER_INVOKE, CLIENT_OPEN_EXTERNAL, CLIENT_OPEN_PATH, CLIENT_SHOW_IN_FOLDER, LOCAL_CLIENT_CAPABILITIES } from '@craft-agent/server-core/transport'
import type { WsRpcClient, WsRpcClientOptions } from '../../../transport/client'
import { AUTHORIZE_REMOTE_BROWSER } from '../../../shared/remote-browser'
import { createTransport, type CreateTransportDeps } from '../create-transport'
import type { CapabilityDeps } from '../capabilities'
import { RENDERER_RPC } from '../../../shared/renderer-transport'
import { FakeClient, FakeWebContents, eventFrom, isTestAppUrl, silentLog, FakeIpcMain } from './fakes'
import { RendererTransportManager } from '../manager'

class FakeWs extends FakeClient {
  connected = 0
  destroyed = 0
  constructor(readonly url: string, readonly options: WsRpcClientOptions) { super() }
  emitReconnected(_value: boolean) {}
  connect() { this.connected++ }
  destroy() { this.destroyed++ }
}

function build(overrides: Partial<CreateTransportDeps> & { env?: Record<string, string | undefined> } = {}) {
  const made: FakeWs[] = []
  const deps: CreateTransportDeps = {
    env: {},
    getLocalServer: () => ({ port: 4321, token: 'local-secret-token' }),
    getWorkspaceId: () => 'ws-1',
    getRemoteServer: () => null,
    capabilities: {} as CapabilityDeps,
    createWsClient: (url, options) => { const c = new FakeWs(url, options); made.push(c); return c as unknown as WsRpcClient },
    ...overrides,
  }
  return { deps, made }
}

describe('createTransport: thin client', () => {
  it('connects one client to CRAFT_SERVER_URL with the token, and registers capabilities', () => {
    const { deps, made } = build({ env: { CRAFT_SERVER_URL: 'wss://server.example.com', CRAFT_SERVER_TOKEN: 'remote-token', CRAFT_WORKSPACE_ID: 'ws-env' } })
    const handle = createTransport(5, deps)
    expect(made.length).toBe(1)
    expect(made[0].url).toBe('wss://server.example.com')
    expect(made[0].options).toMatchObject({ token: 'remote-token', workspaceId: 'ws-env', webContentsId: 5, mode: 'remote', autoReconnect: true })
    expect(made[0].options.clientCapabilities).toEqual(LOCAL_CLIENT_CAPABILITIES.filter(c => c !== CLIENT_OPEN_PATH && c !== CLIENT_SHOW_IN_FOLDER))
    for (const channel of [CLIENT_OPEN_PATH, CLIENT_SHOW_IN_FOLDER]) expect(made[0].capabilities.has(channel)).toBe(false)
    // Certificate verification is never switched off; a self-signed server needs a confirmed pin (remote-tls/)
    expect(made[0].options.tlsRejectUnauthorized).toBeUndefined()
    expect(made[0].connected).toBe(1)
    expect(made[0].capabilities.has(CLIENT_OPEN_EXTERNAL)).toBe(true)
    expect(made[0].capabilities.has(CLIENT_BROWSER_INVOKE)).toBe(true)
    expect(handle.isClientOnly).toBe(true)
    handle.destroy()
    expect(made[0].destroyed).toBe(1)
  })

  it('takes the workspace from the window when CRAFT_WORKSPACE_ID is unset, and allows it to be unset', () => {
    const first = build({ env: { CRAFT_SERVER_URL: 'wss://server.example.com' } })
    createTransport(5, first.deps)
    expect(first.made[0].options.workspaceId).toBe('ws-1')
    const second = build({ env: { CRAFT_SERVER_URL: 'wss://server.example.com' }, getWorkspaceId: () => '' })
    createTransport(5, second.deps)
    expect(second.made[0].options.workspaceId).toBeUndefined()
  })

  it('refuses unencrypted ws:// to a non-local host and creates no client', () => {
    for (const url of ['ws://server.example.com', 'ws://10.0.0.5:9100', 'ws://192.168.1.10']) {
      const { deps, made } = build({ env: { CRAFT_SERVER_URL: url, CRAFT_SERVER_TOKEN: 't' } })
      expect(() => createTransport(5, deps)).toThrow('Refusing to connect to remote server over unencrypted ws://')
      expect(made.length).toBe(0)
    }
  })

  it('allows ws:// to this machine', () => {
    for (const url of ['ws://localhost:9100', 'ws://127.0.0.1:9100', 'ws://[::1]:9100']) {
      const { deps, made } = build({ env: { CRAFT_SERVER_URL: url } })
      createTransport(5, deps)
      expect(made.length).toBe(1)
    }
  })
})

describe('createTransport: local server', () => {
  it('connects to the embedded server with its token, advertising the remote-browser authorizer instead of the browser capability', () => {
    const { deps, made } = build()
    const handle = createTransport(5, deps)
    expect(made.length).toBe(1)
    expect(made[0].url).toBe('ws://127.0.0.1:4321')
    expect(made[0].options).toMatchObject({ token: 'local-secret-token', workspaceId: 'ws-1', webContentsId: 5, mode: 'local' })
    expect(made[0].options.clientCapabilities).toContain(AUTHORIZE_REMOTE_BROWSER)
    expect(made[0].options.clientCapabilities).not.toContain(CLIENT_BROWSER_INVOKE)
    expect(made[0].connected).toBe(1)
    expect(handle.isClientOnly).toBe(false)
  })

  it('fails clearly when the local server is not up', () => {
    const { deps } = build({ getLocalServer: () => null })
    expect(() => createTransport(5, deps)).toThrow('The local server is not running')
  })

  it('also connects a remote workspace\'s server, and destroy() closes both', () => {
    const { deps, made } = build({
      getRemoteServer: () => ({ url: 'wss://remote.example.com', token: 'rt', remoteWorkspaceId: 'rw' }),
    })
    const handle = createTransport(5, deps)
    expect(made.map(c => c.url).sort()).toEqual(['ws://127.0.0.1:4321', 'wss://remote.example.com'])
    const remote = made.find(c => c.url.startsWith('wss'))!
    expect(remote.options).toMatchObject({ token: 'rt', workspaceId: 'rw', mode: 'remote' })
    for (const channel of [CLIENT_OPEN_PATH, CLIENT_SHOW_IN_FOLDER]) {
      expect(remote.options.clientCapabilities).not.toContain(channel)
      expect(remote.capabilities.has(channel)).toBe(false)
    }
    expect(remote.options.tlsRejectUnauthorized).toBeUndefined()
    expect(remote.capabilities.has(CLIENT_BROWSER_INVOKE)).toBe(true)
    handle.destroy()
    expect(made.every(c => c.destroyed === 1)).toBe(true)
  })

  it('does not register or advertise local paths after switching to a remote workspace', () => {
    const { deps, made } = build()
    const handle = createTransport(5, deps)
    ;(handle.client as any).handleWorkspaceSwitch({ workspaceId: 'local-id', remoteServer: { url: 'wss://remote.example.com', token: 'token', remoteWorkspaceId: 'remote-id' } })
    const remote = made[1]
    for (const channel of [CLIENT_OPEN_PATH, CLIENT_SHOW_IN_FOLDER]) {
      expect(remote.options.clientCapabilities).not.toContain(channel)
      expect(remote.capabilities.has(channel)).toBe(false)
      expect(made[0].capabilities.has(channel)).toBe(true)
    }
    handle.destroy()
  })

  it('routes capabilities to the client the server connected to (registered on the routed client)', () => {
    const { deps, made } = build()
    createTransport(5, deps)
    expect(made[0].capabilities.has(CLIENT_OPEN_EXTERNAL)).toBe(true)
  })
})

describe('tokens stay in main', () => {
  it('never appear in what the preload receives at init', () => {
    const ipcMain = new FakeIpcMain()
    const { deps } = build({
      env: {},
      getLocalServer: () => ({ port: 4321, token: 'local-secret-token' }),
      getRemoteServer: () => ({ url: 'wss://remote.example.com', token: 'remote-secret-token', remoteWorkspaceId: 'rw' }),
    })
    const manager = new RendererTransportManager({
      ipcMain,
      isOwnedWebContents: () => true,
      isAppUrl: isTestAppUrl,
      createTransport: (wc) => createTransport(wc.id, deps),
      openExternal: async () => {},
      vcredist: () => ({ missing: false }),
      log: silentLog(),
    })
    manager.register()
    const wc = new FakeWebContents(3)
    const reply = ipcMain.sendSync(RENDERER_RPC.INIT, eventFrom(wc))
    expect((reply as { ok: boolean }).ok).toBe(true)
    const json = JSON.stringify(reply)
    expect(json).not.toContain('local-secret-token')
    expect(json).not.toContain('remote-secret-token')
    void manager.dispose()
  })
})

describe('createTransport: certificate trust', () => {
  function withTrust() {
    const listeners = new Set<(endpoint: string) => void>()
    const extra = {
      onCertificateTrusted: (listener: (endpoint: string) => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    }
    return { listeners, extra, fire: (endpoint: string) => listeners.forEach(l => l(endpoint)) }
  }

  const refuse = (clients: FakeWs[]) => clients.forEach(c => c.setState({ ...c.getConnectionState(), status: 'failed' }))

  it('reconnects a refused thin client when its certificate is trusted, and only that one', () => {
    const { extra, fire } = withTrust()
    const { deps, made } = build({ ...extra, env: { CRAFT_SERVER_URL: 'wss://Server.example.com:9100' } })
    createTransport(5, deps)
    refuse(made)
    fire('other.example.com:9100')
    expect(made[0].reconnects).toBe(0)
    fire('server.example.com:9100')
    expect(made[0].reconnects).toBe(1)
  })

  it('leaves a connected client alone', () => {
    const { extra, fire } = withTrust()
    const { deps, made } = build({ ...extra, env: { CRAFT_SERVER_URL: 'wss://server.example.com' } })
    createTransport(5, deps)
    made[0].setState({ ...made[0].getConnectionState(), status: 'connected' })
    fire('server.example.com:443')
    expect(made[0].reconnects).toBe(0)
  })

  it('does not watch for the local server, and stops watching on destroy()', () => {
    const { extra, listeners, fire } = withTrust()
    const { deps, made } = build({
      ...extra,
      getRemoteServer: () => ({ url: 'wss://remote.example.com', token: 'rt', remoteWorkspaceId: 'rw' }),
    })
    const handle = createTransport(5, deps)
    refuse(made)
    expect(listeners.size).toBe(1)
    fire('remote.example.com:443')
    expect(made.find(c => c.url.startsWith('wss'))!.reconnects).toBe(1)
    expect(made.find(c => c.url.startsWith('ws:'))!.reconnects).toBe(0)
    handle.destroy()
    expect(listeners.size).toBe(0)
  })
})


it('filters remote draft paths even after a workspace switch, while retaining local drafts', async () => {
  const { deps, made } = build({ getRemoteServer: () => ({ url: 'wss://remote.example.com', token: 't', remoteWorkspaceId: 'rw' }) })
  const handle = createTransport(5, deps)
  const draft = { text: 'hello', attachments: [{ path: '/secret', name: 'secret' }, { path: 'paste', name: 'paste', content: { text: 'inline' } }] }
  let resolve!: (value: unknown) => void
  made[1].invokeImpl = () => new Promise(r => { resolve = r })
  const pending = handle.client.invoke(RPC_CHANNELS.drafts.GET, 'session')
  ;(handle.client as any).handleWorkspaceSwitch({ workspaceId: 'local', remoteServer: null })
  resolve(draft)
  expect(await pending).toEqual({ ...draft, attachments: [draft.attachments[1]] })
  made[0].invokeImpl = () => draft
  expect(await handle.client.invoke(RPC_CHANNELS.drafts.GET, 'session')).toEqual(draft)
  handle.destroy()
})

it('filters all thin client drafts', async () => {
  const { deps, made } = build({ env: { CRAFT_SERVER_URL: 'wss://server.example.com' } })
  const handle = createTransport(5, deps)
  made[0].invokeImpl = () => ({ s: { text: 'draft', attachments: [{ path: '/secret', name: 'secret' }] } })
  expect(await handle.client.invoke(RPC_CHANNELS.drafts.GET_ALL)).toEqual({ s: { text: 'draft', attachments: [] } })
  handle.destroy()
})
