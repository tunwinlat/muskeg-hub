import { describe, expect, it } from 'bun:test'
import { buildClientApi } from '../../transport/build-api'
import { CHANNEL_MAP } from '../../transport/channel-map'
import { RENDERER_RPC, type RendererTransportInit } from '../../shared/renderer-transport'
import { IpcTransportClient, type IpcRendererLike, unwrapReply } from '../ipc-transport-client'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'

class FakeIpcRenderer implements IpcRendererLike {
  invokes: Array<{ channel: string; args: unknown[] }> = []
  sends: Array<{ channel: string; args: unknown[] }> = []
  reply: (channel: string, args: unknown[]) => unknown = () => ({ ok: true, value: null })
  private handlers = new Map<string, Array<(event: unknown, ...args: any[]) => void>>()

  async invoke(channel: string, ...args: unknown[]) { this.invokes.push({ channel, args }); return this.reply(channel, args) }
  send(channel: string, ...args: unknown[]) { this.sends.push({ channel, args }) }
  on(channel: string, listener: (event: unknown, ...args: any[]) => void) {
    this.handlers.set(channel, [...(this.handlers.get(channel) ?? []), listener])
  }
  push(channel: string, ...args: unknown[]) { for (const h of this.handlers.get(channel) ?? []) h({}, ...args) }
}

const state = (status: 'connected' | 'reconnecting' = 'connected') => ({ mode: 'local' as const, status, url: 'ws://127.0.0.1:1', attempt: 0, updatedAt: 0 })

function setup(init: Partial<RendererTransportInit> = {}) {
  const ipc = new FakeIpcRenderer()
  const client = new IpcTransportClient(ipc, {
    ok: true, hostId: 'host-1', isClientOnly: false, state: state(), unavailableChannels: [], vcredist: { missing: false }, ...init,
  })
  return { ipc, client }
}

describe('IpcTransportClient.invoke', () => {
  it('preserves attachment refusals for every native setup operation', async () => {
    const { ipc, client } = setup()
    ipc.reply = () => ({ ok: false, error: { message: 'changed', code: 'STALE_WORKSPACE_ATTACHMENT' } })
    for (const args of [
      [RPC_CHANNELS.nativeAgent.SETUP, 'muse', 'status', 'old'],
      [RPC_CHANNELS.nativeAgent.SETUP, 'muse', 'cancel', 'old'],
      [RPC_CHANNELS.nativeAgent.SETUP, 'antigravity', 'submitLoginCode', 'old', 'fixture'],
      [RPC_CHANNELS.llmConnections.SAVE, { providerType: 'muse' }, 'old'],
    ]) {
      const [channel, ...rest] = args
      expect(await client.invoke(channel as string, ...rest).catch(e => e)).toEqual({ message: 'changed', code: 'STALE_WORKSPACE_ATTACHMENT' })
    }
  })
  it('sends host id, channel and args over one IPC channel, and unwraps the value', async () => {
    const { ipc, client } = setup()
    ipc.reply = () => ({ ok: true, value: { id: 1 } })
    expect(await client.invoke('sessions:get', 'a', 2)).toEqual({ id: 1 })
    expect(ipc.invokes).toEqual([{ channel: RENDERER_RPC.INVOKE, args: ['host-1', 'sessions:get', ['a', 2]] }])
  })

  it('rethrows a server error with its message, code and name', async () => {
    const { ipc, client } = setup()
    ipc.reply = () => ({ ok: false, error: { message: 'locked', code: 'WORKSPACE_LOCKED', name: 'CodedError' } })
    const error = await client.invoke('x').catch(e => e)
    expect(error).toBeInstanceOf(Error)
    expect(error.message).toBe('locked')
    expect(error.code).toBe('WORKSPACE_LOCKED')
    expect(error.name).toBe('CodedError')
  })

  it('unwrapReply copes with a malformed reply', () => {
    expect(() => unwrapReply(undefined as never)).toThrow('Request failed')
  })

  it('request() calls a dedicated handler with the host id', async () => {
    const { ipc, client } = setup()
    ipc.reply = () => ({ ok: true, value: { success: true } })
    expect(await client.request<{ success: boolean }>(RENDERER_RPC.OAUTH_CHATGPT, 'slug')).toEqual({ success: true })
    expect(ipc.invokes[0]).toEqual({ channel: RENDERER_RPC.OAUTH_CHATGPT, args: ['host-1', 'slug'] })
  })
})

describe('IpcTransportClient.on', () => {
  it('subscribes once for the first listener and unsubscribes after the last (refcount)', () => {
    const { ipc, client } = setup()
    const offA = client.on('ch', () => {})
    const offB = client.on('ch', () => {})
    expect(ipc.sends).toEqual([{ channel: RENDERER_RPC.SUBSCRIBE, args: ['host-1', 'ch'] }])
    offA()
    offA() // double unsubscribe does not under-count
    expect(ipc.sends.length).toBe(1)
    offB()
    expect(ipc.sends[1]).toEqual({ channel: RENDERER_RPC.UNSUBSCRIBE, args: ['host-1', 'ch'] })
    client.on('ch', () => {})
    expect(ipc.sends[2]).toEqual({ channel: RENDERER_RPC.SUBSCRIBE, args: ['host-1', 'ch'] })
  })

  it('delivers events to the channel\'s listeners with the original arguments', () => {
    const { ipc, client } = setup()
    const got: unknown[][] = []
    const other: unknown[][] = []
    client.on('a', (...args) => got.push(args))
    client.on('b', (...args) => other.push(args))
    ipc.push(RENDERER_RPC.EVENT, 'host-1', 'a', [1, { x: 2 }])
    expect(got).toEqual([[1, { x: 2 }]])
    expect(other).toEqual([])
  })

  it('ignores events from another host (an older page)', () => {
    const { ipc, client } = setup()
    const got: unknown[][] = []
    client.on('a', (...args) => got.push(args))
    ipc.push(RENDERER_RPC.EVENT, 'old-host', 'a', ['stale'])
    expect(got).toEqual([])
  })

  it('a throwing listener does not stop the others', () => {
    const { ipc, client } = setup()
    const got: number[] = []
    client.on('a', () => { throw new Error('boom') })
    client.on('a', () => got.push(1))
    ipc.push(RENDERER_RPC.EVENT, 'host-1', 'a', [])
    expect(got).toEqual([1])
  })

  it('does not deliver to a listener after it unsubscribed', () => {
    const { ipc, client } = setup()
    const got: number[] = []
    const off = client.on('a', () => got.push(1))
    client.on('a', () => {})
    off()
    ipc.push(RENDERER_RPC.EVENT, 'host-1', 'a', [])
    expect(got).toEqual([])
  })
})

describe('IpcTransportClient state', () => {
  it('answers isChannelAvailable synchronously from the init and later pushes', () => {
    const { ipc, client } = setup({ unavailableChannels: ['gone'] })
    expect(client.isChannelAvailable('gone')).toBe(false)
    expect(client.isChannelAvailable('here')).toBe(true)
    ipc.push(RENDERER_RPC.STATE, 'host-1', { state: state(), unavailableChannels: ['here'] })
    expect(client.isChannelAvailable('gone')).toBe(true)
    expect(client.isChannelAvailable('here')).toBe(false)
    ipc.push(RENDERER_RPC.STATE, 'old-host', { state: state(), unavailableChannels: ['x'] })
    expect(client.isChannelAvailable('x')).toBe(true)
  })

  it('calls state listeners immediately and on every push; returns a copy', () => {
    const { ipc, client } = setup()
    const seen: string[] = []
    const off = client.onConnectionStateChanged(s => seen.push(s.status))
    expect(seen).toEqual(['connected'])
    ipc.push(RENDERER_RPC.STATE, 'host-1', { state: state('reconnecting'), unavailableChannels: [] })
    expect(seen).toEqual(['connected', 'reconnecting'])
    expect(client.getConnectionState().status).toBe('reconnecting')
    client.getConnectionState().status = 'failed'
    expect(client.getConnectionState().status).toBe('reconnecting')
    off()
    ipc.push(RENDERER_RPC.STATE, 'host-1', { state: state('connected'), unavailableChannels: [] })
    expect(seen.length).toBe(2)
  })

  it('reconnectNow asks main to reconnect', () => {
    const { ipc, client } = setup()
    client.reconnectNow()
    expect(ipc.sends).toEqual([{ channel: RENDERER_RPC.RECONNECT, args: ['host-1'] }])
  })
})

describe('electronAPI built on it', () => {
  it('keeps the CHANNEL_MAP method names and routes invokes/listeners through the bridge', async () => {
    const { ipc, client } = setup({ unavailableChannels: ['sessions:get'] })
    const api = buildClientApi(client, CHANNEL_MAP, ch => client.isChannelAvailable(ch)) as Record<string, any>
    // Same method set as the channel map defines (dotted keys become namespaces)
    for (const key of Object.keys(CHANNEL_MAP)) {
      const [first, rest] = key.split('.')
      expect(typeof (rest ? api[first][rest] : api[key])).toBe('function')
    }
    ipc.reply = () => ({ ok: true, value: ['s1'] })
    expect(await api.getSessions()).toEqual(['s1'])
    expect(ipc.invokes[0].args.slice(0, 2)).toEqual(['host-1', CHANNEL_MAP.getSessions.channel])
    const got: unknown[] = []
    const off = api.onReconnected((stale: boolean) => got.push(stale))
    expect(ipc.sends[0]).toEqual({ channel: RENDERER_RPC.SUBSCRIBE, args: ['host-1', '__transport:reconnected'] })
    ipc.push(RENDERER_RPC.EVENT, 'host-1', '__transport:reconnected', [true])
    expect(got).toEqual([true])
    off()
    expect(api.isChannelAvailable('sessions:get')).toBe(false)
    expect(api.isChannelAvailable('other')).toBe(true)
  })
})
