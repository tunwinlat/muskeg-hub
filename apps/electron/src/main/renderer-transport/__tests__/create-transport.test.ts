import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { describe, expect, it, mock } from 'bun:test'
import { CLIENT_BROWSER_INVOKE, CLIENT_OPEN_EXTERNAL, CLIENT_OPEN_PATH, CLIENT_SHOW_IN_FOLDER, LOCAL_CLIENT_CAPABILITIES } from '@craft-agent/server-core/transport'
import { WsRpcClient, type WsRpcClientOptions } from '../../../transport/client'
import { AUTHORIZE_REMOTE_BROWSER } from '../../../shared/remote-browser'
import { createTransport, type CreateTransportDeps } from '../create-transport'
import type { CapabilityDeps } from '../capabilities'
import { RENDERER_RPC } from '../../../shared/renderer-transport'
import { FakeClient, FakeWebContents, eventFrom, isTestAppUrl, silentLog, FakeIpcMain } from './fakes'
import { RendererTransportManager } from '../manager'
import { RendererTransportHost } from '../host'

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
  it('requires a secure socket factory and rejects HTTP aliases in thin mode', () => {
    for (const factory of [undefined, () => undefined, () => { throw new Error('private detail') }]) {
      const { deps, made } = build({ env: { CRAFT_SERVER_URL: 'wss://example.com/service' }, createRemoteWebSocket: factory })
      const handle = createTransport(5, deps)
      expect(made[0].url).toBe('wss://example.com/service')
      expect(() => made[0].options.webSocketFactory!(made[0].url)).toThrow()
      handle.destroy()
    }
    expect(() => createTransport(5, build({ env: { CRAFT_SERVER_URL: 'https://example.com' } }).deps)).toThrow('Invalid remote URL')
    expect(() => createTransport(5, build({ env: { CRAFT_SERVER_URL: 'http://example.com' } }).deps)).toThrow('Invalid remote URL')
    expect(() => createTransport(5, build({ env: { CRAFT_SERVER_URL: 'ftp://example.com' } }).deps)).toThrow()
  })

  it('reports synchronous socket factory failure through the client lifecycle', () => {
    const client = new WsRpcClient('wss://example.com', { autoReconnect: false, webSocketFactory: () => { throw new Error('private detail') } })
    expect(() => client.connect()).not.toThrow()
    expect(client.getConnectionState().status).toBe('failed')
    expect(JSON.stringify(client.getConnectionState())).not.toContain('private detail')
    client.destroy()
  })
  it('binds transfer attachment witnesses to the current connection and in-flight workspace switches', async () => {
    const { deps, made } = build({ env: { CRAFT_SERVER_URL: 'wss://server.example.com' } })
    const handle = createTransport(5, deps)
    let active = 'source'
    let finish!: () => void
    made[0].invokeImpl = (channel) => channel === RPC_CHANNELS.window.GET_WORKSPACE ? active : new Promise<void>(resolve => { finish = () => { active = 'target'; resolve() } })
    const initial = await handle.getAttachedWorkspace?.()
    expect(initial?.workspaceId).toBe('source')
    expect(typeof initial?.revision).toBe('number')
    const switching = handle.client.invoke(RPC_CHANNELS.window.SWITCH_WORKSPACE, 'target')
    expect(await handle.getAttachedWorkspace?.()).toBeNull()
    finish()
    await switching
    expect(await handle.getAttachedWorkspace?.()).toEqual({ workspaceId: 'target', revision: (initial!.revision as number) + 2 })
    handle.destroy()
  })
  it('redacts the saved token and URL query from remote RPC errors', async () => {
    const { deps, made } = build({ env: { CRAFT_SERVER_URL: 'wss://server.example.com/?key=query-secret', CRAFT_SERVER_TOKEN: 'saved-secret' } })
    const handle = createTransport(5, deps)
    made[0].invokeImpl = () => { throw new Error('saved-secret query-secret wss://server.example.com/?key=query-secret') }
    try { await handle.client.invoke(RPC_CHANNELS.sessions.GET, 'id'); throw new Error('unexpected success') }
    catch (error) {
      expect((error as Error).message).not.toContain('saved-secret')
      expect((error as Error).message).not.toContain('query-secret')
    }
    handle.destroy()
  })
  it('refuses renderer-supplied remote resource bundles', async () => {
    const { deps, made } = build({ env: { CRAFT_SERVER_URL: 'wss://server.example.com' } })
    const handle = createTransport(5, deps)
    await expect(handle.client.invoke(RPC_CHANNELS.resources.IMPORT, 'ws', { version: 1 }, 'overwrite')).rejects.toThrow('workspace transfer')
    await expect(handle.client.invoke(RPC_CHANNELS.transfer.START, { channel: RPC_CHANNELS.resources.IMPORT })).rejects.toThrow('workspace transfer')
    expect(made[0].invokes).toEqual([])
    handle.destroy()
  })
  it('invalidates direct thin-client dialogs during and after a same-socket workspace switch', async () => {
    for (const response of [1, 2]) {
      let finishPrompt!: (result: { response: number }) => void
      let finishSwitch!: (result: { workspaceId: string }) => void
      let peer!: (fingerprint: string | undefined) => void
      let client!: WsRpcClient
      const openExternal = mock(async () => {})
      const allowLinkScheme = mock(() => {})
      const capability = { openExternal, allowLinkScheme, showMessageBox: mock(() => new Promise<{ response: number }>(r => { finishPrompt = r })),
        isLinkSchemeAllowed: () => false, warn: () => {}, t: (key: string) => key } as unknown as CapabilityDeps
      const { deps } = build({ env: { CRAFT_SERVER_URL: 'wss://example.com/' }, capabilities: capability,
        getLinkGrantsRevision: () => 0,
        createRemoteWebSocket: (_url, onPeer) => { peer = onPeer!; return {} as WebSocket },
        createWsClient: (url, options) => {
          client = new WsRpcClient(url, options)
          client.connect = () => {}
          ;(client as any).ws = { readyState: WebSocket.OPEN, close() {} }
          ;(client as any).connected = true
          ;(client as any).sendRequest = () => new Promise(resolve => { finishSwitch = resolve })
          options.webSocketFactory!(url)
          peer('AA'.repeat(32))
          return client
        },
      })
      const handle = createTransport(5, deps)
      const call = (client as any).capabilityHandlers.get(CLIENT_OPEN_EXTERNAL)
      const pending = call('vscode://open') as Promise<void>
      const switching = client.invoke(RPC_CHANNELS.window.SWITCH_WORKSPACE, 'ws-2')
      await expect(call('obsidian://open')).rejects.toThrow('connection changed')
      await Promise.resolve()
      if (response === 2) { finishSwitch({ workspaceId: 'ws-2' }); await switching }
      finishPrompt({ response })
      await expect(pending).rejects.toThrow('connection changed')
      if (response === 1) { finishSwitch({ workspaceId: 'ws-2' }); await switching }
      expect(openExternal).not.toHaveBeenCalled()
      expect(allowLinkScheme).not.toHaveBeenCalled()
      const fresh = call('vscode://open') as Promise<void>
      finishPrompt({ response: 1 })
      await fresh
      expect(openExternal).toHaveBeenCalledTimes(1)
      handle.destroy()
    }
  })

  it('retires pending link dialogs immediately while a host drains OAuth', async () => {
    let finishPrompt!: (result: { response: number }) => void
    let finishOAuth!: (result: { success: boolean }) => void
    let peer!: (fingerprint: string | undefined) => void
    const openExternal = mock(async () => {})
    const allowLinkScheme = mock(() => {})
    const capability = { openExternal, allowLinkScheme, showMessageBox: mock(() => new Promise<{ response: number }>(r => { finishPrompt = r })),
      isLinkSchemeAllowed: () => false, warn: () => {}, t: (key: string) => key } as unknown as CapabilityDeps
    const { deps, made } = build({ env: { CRAFT_SERVER_URL: 'wss://example.com/' }, capabilities: capability,
      getLinkGrantsRevision: () => 0, createRemoteWebSocket: (_url, onPeer) => { peer = onPeer!; return {} as WebSocket } })
    const handle = createTransport(5, deps)
    made[0].options.webSocketFactory!('wss://example.com/')
    peer('AA'.repeat(32))
    const host = new RendererTransportHost({ webContents: new FakeWebContents(5), handle, openExternal, vcredist: () => ({ missing: false }), log: silentLog(),
      createOAuth: () => ({ performSource: async () => ({ success: false }), startChatGpt: async () => ({ success: false }),
        startClaude: () => new Promise(resolve => { finishOAuth = resolve }) }) })
    const flow = host.oauth.startClaude()
    const pending = made[0].capabilities.get(CLIENT_OPEN_EXTERNAL)!('vscode://open') as Promise<void>
    const disposing = host.dispose()
    expect(made[0].destroyed).toBe(0)
    await expect(made[0].capabilities.get(CLIENT_OPEN_EXTERNAL)!('obsidian://open')).rejects.toThrow('connection changed')
    finishPrompt({ response: 2 })
    await expect(pending).rejects.toThrow('connection changed')
    expect(openExternal).not.toHaveBeenCalled()
    expect(allowLinkScheme).not.toHaveBeenCalled()
    finishOAuth({ success: false })
    await flow
    await disposing
    expect(made[0].destroyed).toBe(1)
  })
  it('uses the verified leaf and service path, and rejects a prompt after reconnect or pin change', async () => {
    let verified!: (fingerprint: string | undefined) => void
    let finish!: (result: { response: number }) => void
    let pin: string | null = null
    let revision = 0
    const grants: Array<{ serverKey: string; serverLabel: string | null }> = []
    const capability = {
      openExternal: mock(async () => {}),
      showMessageBox: mock(() => new Promise(resolve => { finish = resolve })),
      warn: () => {}, t: (key: string) => key,
      isLinkSchemeAllowed: () => false,
      allowLinkScheme: (_: string, identity: { serverKey: string; serverLabel: string | null }) => grants.push(identity),
    } as unknown as CapabilityDeps
    const { deps, made } = build({ env: { CRAFT_SERVER_URL: 'wss://example.com/service' }, capabilities: capability,
      createRemoteWebSocket: (_url, onVerifiedPeer) => { verified = onVerifiedPeer!; return {} as WebSocket },
      getPinFingerprint: () => pin,
      getLinkGrantsRevision: () => revision,
    })
    createTransport(5, deps)
    made[0].options.webSocketFactory!('wss://example.com/service')
    verified('AA'.repeat(32))
    const call = made[0].capabilities.get(CLIENT_OPEN_EXTERNAL)!
    const first = call('vscode://open') as Promise<void>
    finish({ response: 2 })
    await first
    expect(grants[0].serverKey).toMatch(/^remote:[a-f0-9]{64}$/)
    expect(grants[0].serverLabel).toMatch(/^example\.com:443 · [a-f0-9]{12}$/)
    const pending = call('vscode://open') as Promise<void>
    made[0].options.webSocketFactory!('wss://example.com/service')
    verified('BB'.repeat(32))
    finish({ response: 2 })
    await expect(pending).rejects.toThrow('connection changed')
    const changedPin = call('vscode://open') as Promise<void>
    pin = 'CC'.repeat(32)
    finish({ response: 2 })
    await expect(changedPin).rejects.toThrow('connection changed')
    pin = null
    const revoked = call('vscode://open') as Promise<void>
    revision++
    finish({ response: 2 })
    await expect(revoked).rejects.toThrow('connection changed')
    const closing = call('vscode://open') as Promise<void>
    made[0].capabilityAttachment = null
    finish({ response: 1 })
    await expect(closing).rejects.toThrow('connection changed')
    expect(grants).toHaveLength(1)
  })

  it('does not offer persistence for a query-routed TLS service or loopback thin client', async () => {
    for (const url of ['wss://example.com/service?', 'wss://example.com/service?tenant=1', 'ws://127.0.0.1:9100']) {
      const showMessageBox = mock(async () => ({ response: 1 }))
      const capability = { openExternal: mock(async () => {}), showMessageBox, warn: () => {}, t: (key: string) => key,
        isLinkSchemeAllowed: () => false, allowLinkScheme: mock(() => {}) } as unknown as CapabilityDeps
      const { deps, made } = build({ env: { CRAFT_SERVER_URL: url }, capabilities: capability,
        createRemoteWebSocket: () => ({} as WebSocket) })
      const handle = createTransport(5, deps)
      if (url.startsWith('wss:')) made[0].options.webSocketFactory!(url)
      await made[0].capabilities.get(CLIENT_OPEN_EXTERNAL)!('vscode://open')
      expect((showMessageBox as any).mock.calls[0][1].buttons).toHaveLength(2)
      handle.destroy()
    }
  })
  it('connects one client to CRAFT_SERVER_URL with the token, and registers capabilities', () => {
    const { deps, made } = build({ env: { CRAFT_SERVER_URL: 'wss://server.example.com', CRAFT_SERVER_TOKEN: 'remote-token', CRAFT_WORKSPACE_ID: 'ws-env' } })
    const handle = createTransport(5, deps)
    expect(made.length).toBe(1)
    expect(made[0].url).toBe('wss://server.example.com/')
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
  it('uses saved routing for an older switch response and never returns its token', async () => {
    const saved = { url: 'wss://remote.example.com', token: 'saved-secret', remoteWorkspaceId: 'remote-id' }
    const { deps, made } = build({ getRemoteServerForWorkspace: id => id === 'local-id' ? saved : null })
    const handle = createTransport(5, deps)
    made[0].invokeImpl = () => ({ workspaceId: 'local-id', remoteServer: { ...saved, token: 'legacy-secret' } })
    const response = await handle.client.invoke(RPC_CHANNELS.window.SWITCH_WORKSPACE, 'local-id')
    expect(response).toEqual({ workspaceId: 'local-id', remoteServer: { url: 'wss://remote.example.com/', remoteWorkspaceId: 'remote-id', hasToken: true } })
    expect(made[1].options.token).toBe('saved-secret')
    expect(JSON.stringify(response)).not.toContain('secret')
    handle.destroy()
  })

  it('falls back to saved routing when an older switch returns no details', async () => {
    const { deps, made } = build({ getRemoteServerForWorkspace: () => ({ url: 'wss://remote.example.com', token: 'saved-secret', remoteWorkspaceId: 'remote-id' }) })
    const handle = createTransport(5, deps)
    made[0].invokeImpl = () => undefined
    const response = await handle.client.invoke(RPC_CHANNELS.window.SWITCH_WORKSPACE, 'local-id')
    expect((response as any).remoteServer.remoteWorkspaceId).toBe('remote-id')
    expect(made[1].options.token).toBe('saved-secret')
    handle.destroy()
  })

  it('sanitizes all workspace-returning channels from an older server', async () => {
    const { deps, made } = build()
    const handle = createTransport(5, deps)
    const legacy = { id: 'one', name: 'One', remoteServer: { url: 'wss://example.test/?key=secret', token: 'secret', remoteWorkspaceId: 'remote' } }
    for (const channel of [RPC_CHANNELS.workspaces.GET, RPC_CHANNELS.server.GET_WORKSPACES, RPC_CHANNELS.workspaces.CREATE, RPC_CHANNELS.server.CREATE_WORKSPACE]) {
      made[0].invokeImpl = () => channel.endsWith('getWorkspaces') || channel === RPC_CHANNELS.workspaces.GET ? [legacy] : legacy
      const response = await handle.client.invoke(channel)
      expect(JSON.stringify(response)).not.toContain('secret')
      expect(JSON.stringify(response)).toContain('hasToken')
    }
    handle.destroy()
  })
  it('binds switched remote link prompts to the saved route and current physical connection', async () => {
    let peer!: (fingerprint: string | undefined) => void
    let finish!: (result: { response: number }) => void
    const grants: string[] = []
    const openExternal = mock(async () => {})
    const capability = { openExternal, showMessageBox: () => new Promise(resolve => { finish = resolve }),
      warn: () => {}, t: (key: string) => key, isLinkSchemeAllowed: () => false,
      allowLinkScheme: (_: string, identity: { serverKey: string }) => grants.push(identity.serverKey) } as unknown as CapabilityDeps
    const saved = { url: 'wss://remote.example.com/service', token: 'saved-secret', remoteWorkspaceId: 'remote-id' }
    const { deps, made } = build({ capabilities: capability, getRemoteServerForWorkspace: () => saved,
      createRemoteWebSocket: (_url, onPeer) => { peer = onPeer!; return {} as WebSocket } })
    const handle = createTransport(5, deps)
    made[0].invokeImpl = () => ({ workspaceId: 'local-id', remoteServer: { ...saved, token: 'reply-secret' } })
    const reply = await handle.client.invoke(RPC_CHANNELS.window.SWITCH_WORKSPACE, 'local-id')
    expect(JSON.stringify(reply)).not.toContain('secret')
    expect(made[1].options.token).toBe('saved-secret')
    made[1].options.webSocketFactory!(saved.url)
    peer('AA'.repeat(32))
    const call = made[1].capabilities.get(CLIENT_OPEN_EXTERNAL)!
    const pending = call('vscode://open') as Promise<void>
    made[1].options.webSocketFactory!(saved.url)
    peer('BB'.repeat(32))
    finish({ response: 2 })
    await expect(pending).rejects.toThrow('connection changed')
    const fresh = call('vscode://open') as Promise<void>
    finish({ response: 2 })
    await fresh
    expect(grants).toHaveLength(1)
    expect(grants[0]).toMatch(/^remote:[a-f0-9]{64}$/)
    expect(openExternal).toHaveBeenCalledTimes(1)
    handle.destroy()
  })

  it('rejects pending Open and Always prompts during or after a same-socket workspace switch', async () => {
    for (const response of [1, 2]) {
    let finishPrompt!: (result: { response: number }) => void
    let finishSwitch!: (result: { workspaceId: string; remoteServer: null }) => void
    const showMessageBox = mock(() => new Promise<{ response: number }>(resolve => { finishPrompt = resolve }))
    const openExternal = mock(async () => {})
    const allowLinkScheme = mock(() => {})
    const capability = { openExternal, showMessageBox, warn: () => {}, t: (key: string) => key,
      isLinkSchemeAllowed: () => false, allowLinkScheme } as unknown as CapabilityDeps
    const { deps, made } = build({ capabilities: capability, getLinkGrantsRevision: () => 0,
      createLocalWebSocket: () => ({} as WebSocket) })
    const handle = createTransport(5, deps)
    made[0].options.webSocketFactory!('ws://127.0.0.1:4321')
    made[0].invokeImpl = () => new Promise(resolve => { finishSwitch = resolve })
    const call = made[0].capabilities.get(CLIENT_OPEN_EXTERNAL)!
    const pending = call('vscode://open') as Promise<void>
    const switching = handle.client.invoke(RPC_CHANNELS.window.SWITCH_WORKSPACE, 'ws-2')
    await expect(call('obsidian://open')).rejects.toThrow('connection changed')
    if (response === 2) { finishSwitch({ workspaceId: 'ws-2', remoteServer: null }); await switching }
    finishPrompt({ response })
    await expect(pending).rejects.toThrow('connection changed')
    if (response === 1) { finishSwitch({ workspaceId: 'ws-2', remoteServer: null }); await switching }
    expect(openExternal).not.toHaveBeenCalled()
    expect(allowLinkScheme).not.toHaveBeenCalled()
    handle.destroy()
    }
  })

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
    expect(made.map(c => c.url).sort()).toEqual(['ws://127.0.0.1:4321', 'wss://remote.example.com/'])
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
    const { deps, made } = build({ getRemoteServerForWorkspace: () => ({ url: 'wss://remote.example.com', token: 'token', remoteWorkspaceId: 'remote-id' }) })
    const handle = createTransport(5, deps)
    ;(handle.client as any).handleWorkspaceSwitch({ workspaceId: 'local-id', remoteServer: { url: 'wss://remote.example.com/', hasToken: true, remoteWorkspaceId: 'remote-id' } })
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
