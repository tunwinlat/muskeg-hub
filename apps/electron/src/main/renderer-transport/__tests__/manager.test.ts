import { describe, expect, it, mock } from 'bun:test'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { RENDERER_RPC, type RendererRpcReply, type RendererTransportInit } from '../../../shared/renderer-transport'
import { RPC_INVOKE_CHANNELS, RPC_LISTEN_CHANNELS } from '../channel-allowlist'
import { isRendererAppUrl } from '../../renderer-url'
import { RendererTransportManager, type RendererTransportManagerDeps } from '../manager'
import { validateRendererSender } from '../sender-validation'
import { FakeClient, FakeIpcMain, FakeWebContents, connectedState, eventFrom, fakeHandle, isTestAppUrl, silentLog } from './fakes'

const INVOKE = RPC_CHANNELS.sessions.GET
const LISTEN = '__transport:reconnected'

function setup(opts: {
  owned?: number[]
  failCreate?: (wc: FakeWebContents) => Error | null
  windowsDirectTrust?: RendererTransportManagerDeps['windowsDirectTrust']
} = {}) {
  const ipcMain = new FakeIpcMain()
  const log = silentLog()
  const owned = new Set(opts.owned ?? [1, 2])
  const handles = new Map<number, ReturnType<typeof fakeHandle>[]>()
  let grants: Array<{ serverKey: string; serverLabel: string | null; scheme: string }> = []
  const store = {
    list: () => [...grants],
    revoke: (key: string, scheme: string) => { grants = grants.filter(g => g.serverKey !== key || g.scheme !== scheme); return [...grants] },
    clear: () => { grants = []; return [] },
    seed: () => { grants = [{ serverKey: 'local', serverLabel: null, scheme: 'vscode' }, { serverKey: 'local', serverLabel: null, scheme: 'obsidian' }] },
  }
  const manager = new RendererTransportManager({
    ipcMain,
    isOwnedWebContents: (id) => owned.has(id),
    isLinkGrantWebContents: (id) => id === 1,
    linkGrantStore: store,
    windowsDirectTrust: opts.windowsDirectTrust,
    isAppUrl: isTestAppUrl,
    createTransport: (wc) => {
      const failure = opts.failCreate?.(wc as FakeWebContents)
      if (failure) throw failure
      const handle = fakeHandle()
      handles.set(wc.id, [...(handles.get(wc.id) ?? []), handle])
      return handle
    },
    openExternal: async () => {},
    vcredist: () => ({ missing: false }),
    log,
  })
  manager.register()
  return { ipcMain, manager, log, owned, handles, store }
}

function init(env: ReturnType<typeof setup>, wc: FakeWebContents, event = eventFrom(wc)) {
  return env.ipcMain.sendSync(RENDERER_RPC.INIT, event) as RendererTransportInit | { ok: false; error: string }
}

function mustInit(env: ReturnType<typeof setup>, wc: FakeWebContents): RendererTransportInit {
  const result = init(env, wc)
  if (!result.ok) throw new Error(`init failed: ${result.error}`)
  return result
}

it('limits Windows provider approval to the current embedded workspace attachment', async () => {
  const invoke = mock(async (_id: number, _current: () => boolean) => [])
  const env = setup({ windowsDirectTrust: { invoke } })
  const wc = new FakeWebContents(1)
  const host = mustInit(env, wc)
  const handle = env.handles.get(wc.id)![0]
  let baseline = 'local-attachment'
  Object.assign(handle, { localInstallerWorkspace: (value: string) => value === baseline ? 'workspace' : undefined })
  const call = (attachment: string, event = eventFrom(wc), hostId = host.hostId) =>
    env.ipcMain.invoke(RENDERER_RPC.WINDOWS_DIRECT_TRUST, event, hostId, attachment, 'select', 'codex')

  expect(await call('remote-attachment')).toMatchObject({ ok: false })
  expect(await call('local-attachment', eventFrom(wc, { subFrame: true }))).toMatchObject({ ok: false })
  expect(invoke).not.toHaveBeenCalled()
  expect(await call('local-attachment')).toMatchObject({ ok: true })
  const current = invoke.mock.calls[0]![1]
  expect(current()).toBe(true)
  baseline = 'reconnected'
  expect(current()).toBe(false)
  expect(await call('local-attachment')).toMatchObject({ ok: false })
  expect(await call('reconnected')).toMatchObject({ ok: true })
  const next = invoke.mock.calls[1]![1]
  mustInit(env, wc)
  expect(next()).toBe(false)
  expect(await call('reconnected')).toMatchObject({ ok: false })
})

it('retires the initiating host when the main document begins navigation', () => {
  const env = setup()
  const wc = new FakeWebContents(1)
  mustInit(env, wc)
  const host = env.manager.getHost(1)
  wc.emit('did-start-navigation', {}, 'file:///same', true, true)
  wc.emit('did-start-navigation', {}, 'https://frame.example', false, false)
  expect(env.manager.getHost(1)).toBe(host)
  wc.emit('did-start-navigation', {}, 'file:///new', false, true)
  expect(env.manager.getHost(1)).toBeUndefined()
  expect(env.handles.get(1)![0].destroyed).toBe(1)
})

describe('validateRendererSender', () => {
  const owned = (id: number) => id === 1

  it('accepts the top-level frame of an owned webContents', () => {
    const wc = new FakeWebContents(1)
    expect(validateRendererSender(eventFrom(wc), owned, isTestAppUrl).ok).toBe(true)
  })

  it('refuses a webContents the app did not create as a window', () => {
    const foreign = new FakeWebContents(99)
    expect(validateRendererSender(eventFrom(foreign), owned, isTestAppUrl)).toEqual({ ok: false, reason: 'sender is not an app window' })
  })

  it('refuses a child frame (an iframe inside an owned window)', () => {
    const wc = new FakeWebContents(1)
    expect(validateRendererSender(eventFrom(wc, { subFrame: true }), owned, isTestAppUrl)).toEqual({ ok: false, reason: 'sender is a sub-frame' })
  })

  it('refuses a missing frame and a destroyed sender', () => {
    const wc = new FakeWebContents(1)
    expect(validateRendererSender(eventFrom(wc, { noFrame: true }), owned, isTestAppUrl).ok).toBe(false)
    wc.destroyedFlag = true
    expect(validateRendererSender(eventFrom(wc), owned, isTestAppUrl).ok).toBe(false)
  })

  it('refuses a top-level-looking frame that is not the webContents main frame', () => {
    const wc = new FakeWebContents(1)
    const event = { sender: wc, senderFrame: { parent: null, processId: 7, routingId: 9 } }
    expect(validateRendererSender(event, owned, isTestAppUrl)).toEqual({ ok: false, reason: 'sender is not the main frame' })
  })
})

it('keeps link grant management on trusted, current main-window IPC', async () => {
  const env = setup()
  const main = new FakeWebContents(1)
  const other = new FakeWebContents(2)
  const first = mustInit(env, main)
  const second = mustInit(env, other)
  const list = (event: ReturnType<typeof eventFrom>, hostId: string) => env.ipcMain.invoke(RENDERER_RPC.LINK_GRANTS_LIST, event, hostId)
  expect(await list(eventFrom(main), first.hostId)).toMatchObject({ ok: true, value: [] })
  expect(await list(eventFrom(main, { subFrame: true }), first.hostId)).toMatchObject({ ok: false, error: { code: 'IPC_SENDER_REJECTED' } })
  expect(await list(eventFrom(other), second.hostId)).toMatchObject({ ok: false, error: { code: 'IPC_SENDER_REJECTED' } })
  const replacement = mustInit(env, main)
  expect(await list(eventFrom(main), first.hostId)).toMatchObject({ ok: false, error: { code: 'TRANSPORT_STALE' } })
  expect(await list(eventFrom(main), replacement.hostId)).toMatchObject({ ok: true })
  env.store.seed()
  expect(await env.ipcMain.invoke(RENDERER_RPC.LINK_GRANTS_REVOKE, eventFrom(other), second.hostId, 'local', 'vscode')).toMatchObject({ ok: false, error: { code: 'IPC_SENDER_REJECTED' } })
  expect(env.store.list()).toHaveLength(2)
  expect(await env.ipcMain.invoke(RENDERER_RPC.LINK_GRANTS_REVOKE, eventFrom(main), replacement.hostId, 'local', 'vscode')).toMatchObject({ ok: true, value: [{ scheme: 'obsidian' }] })
  expect(await env.ipcMain.invoke(RENDERER_RPC.LINK_GRANTS_CLEAR, eventFrom(other), second.hostId)).toMatchObject({ ok: false, error: { code: 'IPC_SENDER_REJECTED' } })
  expect(env.store.list()).toHaveLength(1)
  expect(await env.ipcMain.invoke(RENDERER_RPC.LINK_GRANTS_CLEAR, eventFrom(main), replacement.hostId)).toMatchObject({ ok: true, value: [] })
  const handle = env.manager.getHost(1)!
  expect(await handle.invoke(RENDERER_RPC.LINK_GRANTS_LIST, [])).toMatchObject({ ok: false })
  await env.manager.dispose()
})

describe('validateRendererSender: page URL', () => {
  const owned = () => true
  const withUrl = (url: string | undefined) => {
    const wc = new FakeWebContents(1)
    wc.mainFrame.url = url
    return eventFrom(wc)
  }

  it('accepts the packaged app shell, including crafty.html and a query string', () => {
    for (const url of [
      'file:///path/to/dist/renderer/index.html',
      'file:///path/to/dist/renderer/index.html?workspaceId=my-workspace&focused=true',
      'file:///path/to/dist/renderer/crafty.html',
    ]) expect(validateRendererSender(withUrl(url), owned, isTestAppUrl).ok).toBe(true)
  })

  it('accepts the Vite dev origin in dev, and only in dev', () => {
    const dev = (url: string) => isRendererAppUrl(url, { devServerUrl: 'http://localhost:5173', rendererRoot: '/path/to/dist/renderer' })
    expect(validateRendererSender(withUrl('http://localhost:5173/?workspaceId=my-workspace'), owned, dev).ok).toBe(true)
    expect(validateRendererSender(withUrl('http://localhost:5173/crafty.html'), owned, dev).ok).toBe(true)
    expect(validateRendererSender(withUrl('http://localhost:5174/'), owned, dev).ok).toBe(false)
    // Without a dev server configured the same URL is not an app page
    expect(validateRendererSender(withUrl('http://localhost:5173/'), owned, isTestAppUrl).ok).toBe(false)
  })

  it('refuses a top frame that navigated to another site', () => {
    for (const url of [
      'https://evil.example/', 'https://evil.example/path/to/dist/renderer/index.html', 'http://localhost:5173/',
      'about:blank', 'data:text/html,hi', 'blob:https://evil.example/1', 'javascript:1',
      'file:///etc/passwd', 'file:///path/to/dist/other/index.html', 'file:///path/to/dist/renderer/../secret.html',
      'file://server/path/to/dist/renderer/index.html', '', 'not a url', undefined,
    ]) {
      expect(validateRendererSender(withUrl(url), owned, isTestAppUrl)).toEqual({ ok: false, reason: 'sender is not showing an app page' })
    }
  })

  it('manager: init and invoke from a top frame on https://evil.example get nothing', async () => {
    const env = setup()
    const wc = new FakeWebContents(1)
    const { hostId } = mustInit(env, wc)
    wc.mainFrame.url = 'https://evil.example/'
    expect(init(env, wc)).toEqual({ ok: false, error: 'Untrusted IPC sender' })
    const reply = await env.ipcMain.invoke(RENDERER_RPC.INVOKE, eventFrom(wc), hostId, INVOKE, []) as RendererRpcReply
    expect(reply).toMatchObject({ ok: false, error: { code: 'IPC_SENDER_REJECTED' } })
    expect(env.handles.get(1)![0].client.invokes).toEqual([])
  })
})

describe('init', () => {
  it('creates a host and returns state without any token', () => {
    const env = setup()
    const wc = new FakeWebContents(1)
    const reply = mustInit(env, wc)
    expect(reply.hostId).toBeTruthy()
    expect(reply.isClientOnly).toBe(false)
    expect(reply.state.status).toBe('connected')
    expect(JSON.stringify(reply)).not.toMatch(/token/i)
    expect(env.manager.getHost(1)?.id).toBe(reply.hostId)
  })

  it('refuses an iframe, a foreign webContents, and answers (never hangs)', () => {
    const env = setup({ owned: [1] })
    const parent = new FakeWebContents(1)
    const foreign = new FakeWebContents(5)
    expect(init(env, parent, eventFrom(parent, { subFrame: true }))).toEqual({ ok: false, error: 'Untrusted IPC sender' })
    expect(init(env, foreign)).toEqual({ ok: false, error: 'Untrusted IPC sender' })
    expect(env.manager.getHost(1)).toBeUndefined()
    expect(env.manager.getHost(5)).toBeUndefined()
    expect(env.handles.size).toBe(0)
  })

  it('reports a configuration error as a failure instead of throwing', () => {
    const env = setup({ failCreate: () => new Error('Refusing to connect over unencrypted ws://') })
    const reply = init(env, new FakeWebContents(1))
    expect(reply).toEqual({ ok: false, error: 'Refusing to connect over unencrypted ws://' })
    expect(env.log.errors.length).toBe(1)
  })
})

describe('invoke', () => {
  async function call(env: ReturnType<typeof setup>, wc: FakeWebContents, hostId: unknown, channel: unknown, args: unknown = [], event = eventFrom(wc)) {
    return await env.ipcMain.invoke(RENDERER_RPC.INVOKE, event, hostId, channel, args) as RendererRpcReply
  }

  it('forwards an allowlisted channel and returns the value', async () => {
    const env = setup()
    const wc = new FakeWebContents(1)
    const { hostId } = mustInit(env, wc)
    const client = env.handles.get(1)![0].client
    client.invokeImpl = (_c, args) => ({ echoed: args })
    expect(await call(env, wc, hostId, INVOKE, ['a', 2])).toEqual({ ok: true, value: { echoed: ['a', 2] } })
    expect(client.invokes).toEqual([{ channel: INVOKE, args: ['a', 2] }])
  })

  it('refuses a channel that is not in the channel map, and never reaches the client', async () => {
    const env = setup()
    const wc = new FakeWebContents(1)
    const { hostId } = mustInit(env, wc)
    const client = env.handles.get(1)![0].client
    for (const channel of ['client:openExternal', '__rpc:invoke', 'oauth:complete', 'not-a-channel', '']) {
      const reply = await call(env, wc, hostId, channel)
      expect(reply.ok).toBe(false)
      expect((reply as { error: { code?: string } }).error.code).toBe('CHANNEL_NOT_ALLOWED')
    }
    expect(client.invokes).toEqual([])
  })

  it('does not accept a listener-only channel as an invoke', async () => {
    const env = setup()
    const wc = new FakeWebContents(1)
    const { hostId } = mustInit(env, wc)
    expect(RPC_INVOKE_CHANNELS.has(LISTEN)).toBe(false)
    expect((await call(env, wc, hostId, LISTEN)).ok).toBe(false)
  })

  it('rejects malformed arguments', async () => {
    const env = setup()
    const wc = new FakeWebContents(1)
    const { hostId } = mustInit(env, wc)
    expect((await call(env, wc, hostId, 42 as never)).ok).toBe(false)
    expect((await call(env, wc, hostId, INVOKE, 'not-an-array')).ok).toBe(false)
  })

  it('keeps the server error message and code across the bridge', async () => {
    const env = setup()
    const wc = new FakeWebContents(1)
    const { hostId } = mustInit(env, wc)
    env.handles.get(1)![0].client.invokeImpl = () => {
      throw Object.assign(new Error('workspace is locked'), { code: 'WORKSPACE_LOCKED' })
    }
    expect(await call(env, wc, hostId, INVOKE)).toEqual({ ok: false, error: { message: 'workspace is locked', code: 'WORKSPACE_LOCKED' } })
  })

  it('refuses an iframe or foreign sender before touching the host', async () => {
    const env = setup({ owned: [1] })
    const wc = new FakeWebContents(1)
    const { hostId } = mustInit(env, wc)
    const client = env.handles.get(1)![0].client
    const fromFrame = await call(env, wc, hostId, INVOKE, [], eventFrom(wc, { subFrame: true }))
    expect(fromFrame).toMatchObject({ ok: false, error: { code: 'IPC_SENDER_REJECTED' } })
    const foreign = new FakeWebContents(9)
    expect(await call(env, foreign, hostId, INVOKE)).toMatchObject({ ok: false, error: { code: 'IPC_SENDER_REJECTED' } })
    expect(client.invokes).toEqual([])
  })

  it('refuses a stale or foreign host id, including another window\'s', async () => {
    const env = setup()
    const a = new FakeWebContents(1)
    const b = new FakeWebContents(2)
    const hostA = mustInit(env, a).hostId
    mustInit(env, b)
    // Window B naming window A's host id reaches neither A's connection nor its own
    expect(await call(env, b, hostA, INVOKE)).toMatchObject({ ok: false, error: { code: 'TRANSPORT_STALE' } })
    expect(await call(env, a, 'made-up', INVOKE)).toMatchObject({ ok: false, error: { code: 'TRANSPORT_STALE' } })
    expect(env.handles.get(1)![0].client.invokes).toEqual([])
    expect(env.handles.get(2)![0].client.invokes).toEqual([])
  })

  it('answers every allowlisted invoke channel the API uses (spot check of the allowlist source)', () => {
    expect(RPC_INVOKE_CHANNELS.has(INVOKE)).toBe(true)
    expect(RPC_LISTEN_CHANNELS.has(LISTEN)).toBe(true)
    // Nothing is both: the sets are derived per entry type
    for (const channel of RPC_LISTEN_CHANNELS) expect(RPC_INVOKE_CHANNELS.has(channel)).toBe(false)
  })
})

describe('subscriptions and event forwarding', () => {
  it('subscribes once per channel and forwards events to that webContents only', () => {
    const env = setup()
    const a = new FakeWebContents(1)
    const b = new FakeWebContents(2)
    const hostA = mustInit(env, a).hostId
    const hostB = mustInit(env, b).hostId
    const clientA = env.handles.get(1)![0].client
    const clientB = env.handles.get(2)![0].client

    env.ipcMain.send(RENDERER_RPC.SUBSCRIBE, eventFrom(a), hostA, LISTEN)
    env.ipcMain.send(RENDERER_RPC.SUBSCRIBE, eventFrom(a), hostA, LISTEN) // repeat: no second subscription
    expect(clientA.listenerCount(LISTEN)).toBe(1)
    expect(clientB.listenerCount(LISTEN)).toBe(0)

    clientA.emit(LISTEN, true, 'x')
    clientB.emit(LISTEN, 'other window') // B never subscribed
    expect(a.sentOn(RENDERER_RPC.EVENT)).toEqual([[hostA, LISTEN, [true, 'x']]])
    expect(b.sentOn(RENDERER_RPC.EVENT)).toEqual([])

    env.ipcMain.send(RENDERER_RPC.SUBSCRIBE, eventFrom(b), hostB, LISTEN)
    clientB.emit(LISTEN, 'for b')
    expect(b.sentOn(RENDERER_RPC.EVENT)).toEqual([[hostB, LISTEN, ['for b']]])
    expect(a.sentOn(RENDERER_RPC.EVENT).length).toBe(1)
  })

  it('stops forwarding after unsubscribe', () => {
    const env = setup()
    const wc = new FakeWebContents(1)
    const { hostId } = mustInit(env, wc)
    const client = env.handles.get(1)![0].client
    env.ipcMain.send(RENDERER_RPC.SUBSCRIBE, eventFrom(wc), hostId, LISTEN)
    env.ipcMain.send(RENDERER_RPC.UNSUBSCRIBE, eventFrom(wc), hostId, LISTEN)
    expect(client.listenerCount(LISTEN)).toBe(0)
    client.emit(LISTEN)
    expect(wc.sentOn(RENDERER_RPC.EVENT)).toEqual([])
  })

  it('refuses to subscribe to a channel outside the allowlist, from an iframe, or with a stale host id', () => {
    const env = setup()
    const wc = new FakeWebContents(1)
    const { hostId } = mustInit(env, wc)
    const client = env.handles.get(1)![0].client
    env.ipcMain.send(RENDERER_RPC.SUBSCRIBE, eventFrom(wc), hostId, 'not-listed')
    env.ipcMain.send(RENDERER_RPC.SUBSCRIBE, eventFrom(wc), hostId, INVOKE) // invoke-only channel
    env.ipcMain.send(RENDERER_RPC.SUBSCRIBE, eventFrom(wc, { subFrame: true }), hostId, LISTEN)
    env.ipcMain.send(RENDERER_RPC.SUBSCRIBE, eventFrom(wc), 'stale', LISTEN)
    expect(client.onCalls).toBe(0)
  })

  it('forwards reconnect requests only for a trusted sender with the right host id', () => {
    const env = setup()
    const wc = new FakeWebContents(1)
    const { hostId } = mustInit(env, wc)
    const client = env.handles.get(1)![0].client
    env.ipcMain.send(RENDERER_RPC.RECONNECT, eventFrom(wc, { subFrame: true }), hostId)
    env.ipcMain.send(RENDERER_RPC.RECONNECT, eventFrom(wc), 'stale')
    expect(client.reconnects).toBe(0)
    env.ipcMain.send(RENDERER_RPC.RECONNECT, eventFrom(wc), hostId)
    expect(client.reconnects).toBe(1)
  })
})

describe('connection state mirroring', () => {
  it('pushes state and unavailable channels to the owning webContents only', () => {
    const env = setup()
    const a = new FakeWebContents(1)
    const b = new FakeWebContents(2)
    const hostA = mustInit(env, a).hostId
    mustInit(env, b)
    const clientA = env.handles.get(1)![0].client
    clientA.unavailable.add(INVOKE)
    clientA.setState(connectedState({ status: 'reconnecting', attempt: 2 }))

    const updates = a.sentOn(RENDERER_RPC.STATE)
    expect(updates.length).toBe(1)
    const [id, update] = updates[0] as [string, { state: { status: string }; unavailableChannels: string[] }]
    expect(id).toBe(hostA)
    expect(update.state.status).toBe('reconnecting')
    expect(update.unavailableChannels).toContain(INVOKE)
    expect(b.sentOn(RENDERER_RPC.STATE)).toEqual([])
  })

  it('reports channels the server lacks in the init reply', () => {
    const ipcMain = new FakeIpcMain()
    const client = new FakeClient()
    client.unavailable.add(INVOKE)
    const manager = new RendererTransportManager({
      ipcMain, isOwnedWebContents: () => true, isAppUrl: isTestAppUrl, createTransport: () => fakeHandle(client),
      openExternal: async () => {}, vcredist: () => ({ missing: true, downloadUrl: 'https://example.com/vc' }), log: silentLog(),
    })
    manager.register()
    const wc = new FakeWebContents(1)
    const reply = ipcMain.sendSync(RENDERER_RPC.INIT, eventFrom(wc)) as RendererTransportInit
    expect(reply.unavailableChannels).toContain(INVOKE)
    expect(reply.vcredist).toEqual({ missing: true, downloadUrl: 'https://example.com/vc' })
  })

  it('pushes again when availability changes without a state change, but not when nothing changed', () => {
    const env = setup()
    const wc = new FakeWebContents(1)
    mustInit(env, wc)
    const handle = env.handles.get(1)![0]
    handle.nudgeAvailability()
    expect(wc.sentOn(RENDERER_RPC.STATE).length).toBe(0)
    handle.client.unavailable.add(INVOKE)
    handle.nudgeAvailability()
    expect(wc.sentOn(RENDERER_RPC.STATE).length).toBe(1)
  })
})

describe('disposal', () => {
  function subscribed() {
    const env = setup()
    const wc = new FakeWebContents(1)
    const { hostId } = mustInit(env, wc)
    env.ipcMain.send(RENDERER_RPC.SUBSCRIBE, eventFrom(wc), hostId, LISTEN)
    const handle = env.handles.get(1)![0]
    return { env, wc, hostId, handle }
  }

  it('disposes the host on destroyed: connections closed, listeners dropped, no more events', () => {
    const { env, wc, handle } = subscribed()
    expect(handle.client.listenerCount(LISTEN)).toBe(1)
    wc.destroyedFlag = true
    wc.emit('destroyed')
    expect(handle.destroyed).toBe(1)
    expect(handle.client.listenerCount(LISTEN)).toBe(0)
    expect(handle.client.stateListenerCount).toBe(0)
    expect(env.manager.getHost(1)).toBeUndefined()
    handle.client.emit(LISTEN, 'late')
    expect(wc.sentOn(RENDERER_RPC.EVENT)).toEqual([])
  })

  it('disposes the host on render-process-gone, and a later init builds a fresh one', async () => {
    const { env, wc, hostId, handle } = subscribed()
    wc.emit('render-process-gone', {}, { reason: 'crashed' })
    expect(handle.destroyed).toBe(1)
    expect(await env.ipcMain.invoke(RENDERER_RPC.INVOKE, eventFrom(wc), hostId, INVOKE, [])).toMatchObject({ ok: false, error: { code: 'TRANSPORT_STALE' } })
    const second = mustInit(env, wc)
    expect(second.hostId === hostId).toBe(false)
    expect(env.handles.get(1)!.length).toBe(2)
  })

  it('disposes the previous host when the same webContents initialises again (reload), without piling up listeners', async () => {
    const { env, wc, hostId, handle } = subscribed()
    const reload = mustInit(env, wc)
    expect(handle.destroyed).toBe(1)
    expect(handle.client.listenerCount(LISTEN)).toBe(0)
    expect(reload.hostId === hostId).toBe(false)
    // The old page's id no longer works, the new one does
    expect(await env.ipcMain.invoke(RENDERER_RPC.INVOKE, eventFrom(wc), hostId, INVOKE, [])).toMatchObject({ ok: false, error: { code: 'TRANSPORT_STALE' } })
    expect(await env.ipcMain.invoke(RENDERER_RPC.INVOKE, eventFrom(wc), reload.hostId, INVOKE, [])).toMatchObject({ ok: true })
    // Lifecycle listeners are attached once per webContents, not once per init
    expect(wc.listenerCount('destroyed')).toBe(1)
    expect(wc.listenerCount('render-process-gone')).toBe(1)
  })

  it('leaves a second window untouched when the first goes away', () => {
    const env = setup()
    const a = new FakeWebContents(1)
    const b = new FakeWebContents(2)
    mustInit(env, a)
    const hostB = mustInit(env, b).hostId
    env.ipcMain.send(RENDERER_RPC.SUBSCRIBE, eventFrom(b), hostB, LISTEN)
    a.emit('destroyed')
    const [handleA] = env.handles.get(1)!
    const [handleB] = env.handles.get(2)!
    expect(handleA.destroyed).toBe(1)
    expect(handleB.destroyed).toBe(0)
    handleB.client.emit(LISTEN, 'still here')
    expect(b.sentOn(RENDERER_RPC.EVENT)).toEqual([[hostB, LISTEN, ['still here']]])
  })

  it('dispose() on quit closes every window\'s connection', async () => {
    const env = setup()
    mustInit(env, new FakeWebContents(1))
    mustInit(env, new FakeWebContents(2))
    await env.manager.dispose()
    expect(env.handles.get(1)![0].destroyed).toBe(1)
    expect(env.handles.get(2)![0].destroyed).toBe(1)
  })

  it('does not deliver events to a destroyed webContents', () => {
    const { wc, handle } = subscribed()
    wc.destroyedFlag = true // destroyed but the event has not been processed yet
    handle.client.emit(LISTEN, 'x')
    expect(wc.sentOn(RENDERER_RPC.EVENT)).toEqual([])
  })
})
