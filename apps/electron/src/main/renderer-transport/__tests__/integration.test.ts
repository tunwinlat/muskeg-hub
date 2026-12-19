/**
 * End to end, minus Electron: a real WsRpcServer, the real transport factory (real WsRpcClient
 * over `ws`, RoutedClient, capability handlers) behind the real manager, driven the way the
 * sandboxed preload drives it (IPC messages in, IPC messages out).
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
import { WsRpcServer, CLIENT_OPEN_EXTERNAL, CLIENT_CONFIRM_DIALOG } from '@craft-agent/server-core/transport'
import { CodedError, RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { RENDERER_RPC, type RendererRpcReply, type RendererTransportInit } from '../../../shared/renderer-transport'
import { IpcTransportClient, type IpcRendererLike } from '../../../preload/ipc-transport-client'
import { createTransport, loopbackWebSocket } from '../create-transport'
import type { CapabilityDeps } from '../capabilities'
import { RendererTransportManager } from '../manager'
import { FakeIpcMain, FakeWebContents, eventFrom, isTestAppUrl, silentLog } from './fakes'

const TOKEN = 'integration-test-token-with-enough-entropy'
const REQUEST = RPC_CHANNELS.sessions.GET
const PUSH = RPC_CHANNELS.sessions.EVENT

/** Wire a preload-side client to the manager through the fake ipcMain, as Electron would. */
function connectPreload(ipcMain: FakeIpcMain, wc: FakeWebContents, init: RendererTransportInit) {
  const preloadHandlers = new Map<string, Array<(event: unknown, ...args: any[]) => void>>()
  const ipc: IpcRendererLike = {
    invoke: (channel, ...args) => Promise.resolve(ipcMain.invoke(channel, eventFrom(wc), ...args)) as Promise<unknown>,
    send: (channel, ...args) => ipcMain.send(channel, eventFrom(wc), ...args),
    on: (channel, listener) => { preloadHandlers.set(channel, [...(preloadHandlers.get(channel) ?? []), listener]) },
  }
  const client = new IpcTransportClient(ipc, init)
  /** Deliver what main sent to the page since the last call. */
  const flush = () => {
    for (const { channel, args } of wc.sent.splice(0)) {
      for (const listener of preloadHandlers.get(channel) ?? []) listener({}, ...args)
    }
  }
  return { client, flush }
}

async function until(condition: () => boolean, ms = 3000) {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > ms) throw new Error('timed out waiting for condition')
    await new Promise(r => setTimeout(r, 10))
  }
}

describe('renderer transport against a real server', () => {
  let server: WsRpcServer | null = null
  let manager: RendererTransportManager | null = null
  afterEach(async () => {
    await manager?.dispose()
    manager = null
    server?.close()
    server = null
  })

  async function start() {
    server = new WsRpcServer({
      host: '127.0.0.1', port: 0, requireAuth: true, serverId: 'test',
      validateToken: async (token) => token === TOKEN,
    })
    server.handle(REQUEST, async (_ctx, arg: string) => {
      if (arg === 'boom') throw new CodedError('PRIVATE_LOCKED', 'nope')
      return { ok: arg }
    })
    await server.listen()

    const capabilityDeps: CapabilityDeps = {
      openExternal: mock(async (_url: string) => {}),
      openPath: async () => '', showItemInFolder: () => {},
      showMessageBox: mock(async (_id: number, _spec: unknown) => ({ response: 0 })),
      showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      dispatchBrowserCapability: async () => undefined,
      confirmRemoteBrowserAuthorization: () => {},
      warn: () => {},
      t: (key) => key,
      isLinkSchemeAllowed: () => false,
      allowLinkScheme: () => {},
    }
    const ipcMain = new FakeIpcMain()
    manager = new RendererTransportManager({
      ipcMain,
      isOwnedWebContents: () => true,
      isAppUrl: isTestAppUrl,
      createTransport: (wc) => createTransport(wc.id, {
        env: {},
        getLocalServer: () => ({ port: server!.port, token: TOKEN }),
        getWorkspaceId: () => 'my-workspace',
        getRemoteServer: () => null,
        capabilities: capabilityDeps,
      }),
      openExternal: async () => {},
      vcredist: () => ({ missing: false }),
      log: silentLog(),
    })
    manager.register()
    return { ipcMain, capabilityDeps }
  }

  function open(ipcMain: FakeIpcMain, id: number) {
    const wc = new FakeWebContents(id)
    const init = ipcMain.sendSync(RENDERER_RPC.INIT, eventFrom(wc)) as RendererTransportInit
    expect(init.ok).toBe(true)
    return { wc, init, ...connectPreload(ipcMain, wc, init) }
  }

  it('invokes through the bridge, with the server token only in main', async () => {
    const { ipcMain } = await start()
    const { client, init } = open(ipcMain, 1)
    expect(JSON.stringify(init)).not.toContain(TOKEN)
    expect(await client.invoke(REQUEST, 'a')).toEqual({ ok: 'a' })
  })

  it('keeps a server error\'s message and code', async () => {
    const { ipcMain } = await start()
    const { client } = open(ipcMain, 1)
    const error = await client.invoke(REQUEST, 'boom').catch(e => e)
    expect(error.message).toBe('nope')
    expect(error.code).toBe('PRIVATE_LOCKED')
  })

  it('delivers pushed events to the window that subscribed, and only that window', async () => {
    const { ipcMain } = await start()
    const one = open(ipcMain, 1)
    const two = open(ipcMain, 2)
    const seen: unknown[][] = []
    one.client.on(PUSH, (...args) => seen.push(args))
    await one.client.invoke(REQUEST, 'ready') // the subscribe was sent before this request
    server!.push(PUSH, { to: 'all' }, { type: 'delta', n: 1 })
    await until(() => one.wc.sentOn(RENDERER_RPC.EVENT).length > 0)
    one.flush()
    expect(seen).toEqual([[{ type: 'delta', n: 1 }]])
    await new Promise(r => setTimeout(r, 50))
    expect(two.wc.sentOn(RENDERER_RPC.EVENT)).toEqual([])
  })

  it('mirrors connection state, and marks a channel the server lacks as unavailable', async () => {
    const { ipcMain } = await start()
    const { client, flush, wc } = open(ipcMain, 1)
    await until(() => wc.sentOn(RENDERER_RPC.STATE).length > 0)
    flush()
    expect(client.getConnectionState().status).toBe('connected')
    // The server registered REQUEST only; every other mapped channel is unavailable
    expect(client.isChannelAvailable(REQUEST)).toBe(true)
    expect(client.isChannelAvailable(RPC_CHANNELS.sessions.CREATE)).toBe(false)
  })

  it('runs server-requested capabilities in main, and refuses a dangerous URL', async () => {
    const { ipcMain, capabilityDeps } = await start()
    const { wc } = open(ipcMain, 7)
    await until(() => server!.getConnectedClientCount() === 1)
    const [clientId] = server!.findClientsWithCapability(CLIENT_OPEN_EXTERNAL)
    expect(clientId).toBeTruthy()

    await server!.invokeClient(clientId, CLIENT_OPEN_EXTERNAL, 'https://example.com/login')
    expect(capabilityDeps.openExternal).toHaveBeenCalledWith('https://example.com/login')

    await expect(server!.invokeClient(clientId, CLIENT_OPEN_EXTERNAL, 'javascript:alert(1)')).rejects.toThrow()
    expect(capabilityDeps.openExternal).toHaveBeenCalledTimes(1)

    expect(await server!.invokeClient(clientId, CLIENT_CONFIRM_DIALOG, { title: 't', message: 'm', buttons: ['ok'] })).toEqual({ response: 0 })
    // The dialog belongs to the window whose connection asked, not to whichever has focus
    expect((capabilityDeps.showMessageBox as any).mock.calls[0][0]).toBe(wc.id)
  })

  it('closes the window\'s server connection when its webContents is destroyed', async () => {
    const { ipcMain } = await start()
    const { wc } = open(ipcMain, 1)
    await until(() => server!.getConnectedClientCount() === 1)
    wc.emit('destroyed')
    await until(() => server!.getConnectedClientCount() === 0)
  })

  it('a reload replaces the old connection with a new one (one client, not two)', async () => {
    const { ipcMain } = await start()
    const first = open(ipcMain, 1)
    await until(() => server!.getConnectedClientCount() === 1)
    const second = open(ipcMain, 1) // same webContents, initialised again
    await until(() => server!.getConnectedClientCount() === 1 && second.init.hostId !== first.init.hostId)
    await new Promise(r => setTimeout(r, 100))
    expect(server!.getConnectedClientCount()).toBe(1)
    expect(await second.client.invoke(REQUEST, 'x')).toEqual({ ok: 'x' })
    // The old page's client is cut off
    const stale = await first.client.invoke(REQUEST, 'x').catch(e => e)
    expect(stale.code).toBe('TRANSPORT_STALE')
  })

  it('two windows each get their own connection', async () => {
    const { ipcMain } = await start()
    const one = open(ipcMain, 1)
    const two = open(ipcMain, 2)
    await until(() => server!.getConnectedClientCount() === 2)
    expect(await one.client.invoke(REQUEST, 'a')).toEqual({ ok: 'a' })
    expect(await two.client.invoke(REQUEST, 'b')).toEqual({ ok: 'b' })
    manager!.getHost(1)!.dispose()
    await until(() => server!.getConnectedClientCount() === 1)
    expect(await two.client.invoke(REQUEST, 'c')).toEqual({ ok: 'c' })
  })
})

describe('loopbackWebSocket', () => {
  it('is used for loopback ws:// only', () => {
    expect(loopbackWebSocket('wss://server.example.com')).toBeUndefined()
    expect(loopbackWebSocket('ws://10.0.0.5:9000')).toBeUndefined()
    expect(loopbackWebSocket('not a url')).toBeUndefined()
  })
})
