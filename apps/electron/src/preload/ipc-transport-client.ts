/**
 * IPC-backed transport client for the sandboxed preload.
 *
 * It has the surface `buildClientApi` and the preload need (`invoke`, `on`,
 * `isChannelAvailable`, connection state, `reconnectNow`), but every call goes
 * to the main-process transport host that owns the real WebSocket clients
 * (`main/renderer-transport/`). Nothing here touches Node: it only needs an
 * `ipcRenderer`, which the caller passes in (tests pass a fake).
 */

import type { TransportConnectionState } from '@craft-agent/server-core/transport'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import {
  RENDERER_RPC,
  type RendererRpcReply,
  type RendererTransportInit,
  type RendererTransportStateUpdate,
} from '../shared/renderer-transport'

export interface IpcRendererLike {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>
  send(channel: string, ...args: unknown[]): void
  on(channel: string, listener: (event: unknown, ...args: any[]) => void): unknown
}

type Listener = (...args: any[]) => void

/** Turn a reply envelope back into a value, or an Error that keeps the server's `code`. */
export function unwrapReply<T>(reply: RendererRpcReply<T>): T {
  if (reply && reply.ok === true) return reply.value
  const info = (reply as { error?: { message?: string; code?: string; name?: string } } | undefined)?.error
  const error = new Error(info?.message ?? 'Request failed')
  if (info?.name) error.name = info.name
  if (info?.code) (error as Error & { code?: string }).code = info.code
  throw error
}

export class IpcTransportClient {
  readonly hostId: string
  readonly isClientOnly: boolean
  readonly vcredist: RendererTransportInit['vcredist']

  private readonly listeners = new Map<string, Set<Listener>>()
  private readonly stateListeners = new Set<(state: TransportConnectionState) => void>()
  private state: TransportConnectionState
  private unavailable: Set<string>

  constructor(private readonly ipc: IpcRendererLike, init: RendererTransportInit) {
    this.hostId = init.hostId
    this.isClientOnly = init.isClientOnly
    this.vcredist = init.vcredist
    this.state = init.state
    this.unavailable = new Set(init.unavailableChannels)

    ipc.on(RENDERER_RPC.EVENT, (_event, hostId: string, channel: string, args: unknown[]) => {
      if (hostId !== this.hostId) return // an older page's host
      const set = this.listeners.get(channel)
      if (!set) return
      for (const callback of [...set]) {
        try { callback(...(Array.isArray(args) ? args : [])) } catch { /* a listener must not break the others */ }
      }
    })

    ipc.on(RENDERER_RPC.STATE, (_event, hostId: string, update: RendererTransportStateUpdate) => {
      if (hostId !== this.hostId || !update?.state) return
      this.state = update.state
      this.unavailable = new Set(update.unavailableChannels)
      const snapshot = this.getConnectionState()
      for (const callback of [...this.stateListeners]) {
        try { callback(snapshot) } catch { /* a listener must not break the others */ }
      }
    })
  }

  // ── RpcClient surface ────────────────────────────────────────────────

  async invoke(channel: string, ...args: any[]): Promise<any> {
    const reply = await this.ipc.invoke(RENDERER_RPC.INVOKE, this.hostId, channel, args) as RendererRpcReply
    // Context bridge copies Error objects without their custom fields. A plain rejection
    // keeps the attachment refusal code available to the settings renderer.
    if ((channel === RPC_CHANNELS.nativeAgent.SETUP || channel === RPC_CHANNELS.llmConnections.SAVE)
      && reply?.ok === false && reply.error.code === 'STALE_WORKSPACE_ATTACHMENT') {
      throw { message: reply.error.message, code: reply.error.code }
    }
    return unwrapReply(reply)
  }

  /** Reference-counted: main subscribes on the first listener and unsubscribes after the last. */
  on(channel: string, callback: Listener): () => void {
    let set = this.listeners.get(channel)
    if (!set) {
      set = new Set()
      this.listeners.set(channel, set)
      this.ipc.send(RENDERER_RPC.SUBSCRIBE, this.hostId, channel)
    }
    // A wrapper per call, so registering the same function twice stays two subscriptions
    const entry: Listener = (...args) => callback(...args)
    set.add(entry)

    let active = true
    return () => {
      if (!active) return
      active = false
      const current = this.listeners.get(channel)
      if (!current) return
      current.delete(entry)
      if (current.size === 0) {
        this.listeners.delete(channel)
        this.ipc.send(RENDERER_RPC.UNSUBSCRIBE, this.hostId, channel)
      }
    }
  }

  // ── Transport state ──────────────────────────────────────────────────

  /** Synchronous: answered from the state main last pushed. */
  isChannelAvailable(channel: string): boolean {
    return !this.unavailable.has(channel)
  }

  getConnectionState(): TransportConnectionState {
    return {
      ...this.state,
      lastError: this.state.lastError ? { ...this.state.lastError } : undefined,
      lastClose: this.state.lastClose ? { ...this.state.lastClose } : undefined,
    }
  }

  onConnectionStateChanged(callback: (state: TransportConnectionState) => void): () => void {
    this.stateListeners.add(callback)
    callback(this.getConnectionState())
    return () => { this.stateListeners.delete(callback) }
  }

  reconnectNow(): void {
    this.ipc.send(RENDERER_RPC.RECONNECT, this.hostId)
  }

  // ── Specific main-side operations (OAuth) ────────────────────────────

  /** Call one of the dedicated OAuth handlers in main. */
  async request<T>(ipcChannel: string, ...args: unknown[]): Promise<T> {
    return unwrapReply(await this.ipc.invoke(ipcChannel, this.hostId, ...args) as RendererRpcReply<T>)
  }
}
