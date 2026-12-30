/** Fakes for the renderer-transport tests: webContents, IPC events, ipcMain and a client. */

import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { isRendererAppUrl, type RendererUrlConfig } from '../../renderer-url'
import type { TransportConnectionState } from '@craft-agent/server-core/transport'
import type { FrameLike, IpcEventLike, IpcMainLike, TransportClient, TransportHandle, TransportLogger, WebContentsLike } from '../types'

export const TEST_RENDERER_CONFIG: RendererUrlConfig = { rendererRoot: path.resolve('/path/to/dist/renderer') }
export const APP_URL = pathToFileURL(path.join(TEST_RENDERER_CONFIG.rendererRoot, 'index.html')).href + '?workspaceId=my-workspace'
/** The same check main uses, pointed at a fake packaged app. */
export const isTestAppUrl = (url: string) => isRendererAppUrl(url, TEST_RENDERER_CONFIG)

export function silentLog(): TransportLogger & { warnings: string[]; errors: string[] } {
  const warnings: string[] = []
  const errors: string[] = []
  return {
    warnings,
    errors,
    info: () => {},
    warn: (message) => { warnings.push(message) },
    error: (message) => { errors.push(message) },
  }
}

export class FakeWebContents implements WebContentsLike {
  readonly mainFrame: FrameLike = { parent: null, url: APP_URL, processId: 1, routingId: 1 }
  sent: Array<{ channel: string; args: unknown[] }> = []
  destroyedFlag = false
  private listeners = new Map<string, Array<(...args: any[]) => void>>()

  constructor(public id: number) {}

  isDestroyed() { return this.destroyedFlag }
  send(channel: string, ...args: unknown[]) { this.sent.push({ channel, args }) }
  on(event: string, listener: (...args: any[]) => void) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener])
    return this
  }
  once(event: string, listener: (...args: any[]) => void) {
    const wrapper = (...args: any[]) => {
      this.removeListener(event, wrapper)
      listener(...args)
    }
    return this.on(event, wrapper)
  }
  removeListener(event: string, listener: (...args: any[]) => void) {
    this.listeners.set(event, (this.listeners.get(event) ?? []).filter(l => l !== listener))
    return this
  }
  emit(event: string, ...args: unknown[]) {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener(...args)
  }
  listenerCount(event: string) { return (this.listeners.get(event) ?? []).length }
  /** Messages sent to this webContents on one channel. */
  sentOn(channel: string) { return this.sent.filter(m => m.channel === channel).map(m => m.args) }
}

/** An IPC event from `wc`'s top-level frame, or from a child frame of it. */
export function eventFrom(wc: FakeWebContents, opts: { subFrame?: boolean; noFrame?: boolean } = {}): IpcEventLike {
  const senderFrame: FrameLike | null = opts.noFrame
    ? null
    : opts.subFrame
      ? { parent: wc.mainFrame, url: 'about:srcdoc', processId: 1, routingId: 2 }
      : wc.mainFrame
  return { sender: wc, senderFrame }
}

export class FakeIpcMain implements IpcMainLike {
  readonly onHandlers = new Map<string, (event: any, ...args: any[]) => void>()
  readonly handlers = new Map<string, (event: any, ...args: any[]) => unknown>()
  on(channel: string, listener: (event: any, ...args: any[]) => void) { this.onHandlers.set(channel, listener) }
  handle(channel: string, listener: (event: any, ...args: any[]) => unknown) { this.handlers.set(channel, listener) }

  /** Run a sendSync handler and return what the renderer would get. */
  sendSync(channel: string, event: IpcEventLike) {
    this.onHandlers.get(channel)!(event)
    return event.returnValue
  }
  send(channel: string, event: IpcEventLike, ...args: unknown[]) {
    this.onHandlers.get(channel)!(event, ...args)
  }
  invoke(channel: string, event: IpcEventLike, ...args: unknown[]) {
    return this.handlers.get(channel)!(event, ...args)
  }
}

export function connectedState(overrides: Partial<TransportConnectionState> = {}): TransportConnectionState {
  return { mode: 'local', status: 'connected', url: 'ws://127.0.0.1:1', attempt: 0, updatedAt: 0, ...overrides }
}

export class FakeClient implements TransportClient {
  capabilityAttachment: object | null = {}
  getCapabilityAttachment() { return this.capabilityAttachment }
  isCapabilityAttachmentCurrent(attachment: object | null) { return attachment !== null && attachment === this.capabilityAttachment && this.state.status === 'connected' }
  state: TransportConnectionState = connectedState()
  invokes: Array<{ channel: string; args: unknown[] }> = []
  invokeImpl: (channel: string, args: unknown[]) => unknown = () => 'ok'
  unavailable = new Set<string>()
  reconnects = 0
  capabilities = new Map<string, (...args: any[]) => unknown>()
  private listeners = new Map<string, Set<(...args: any[]) => void>>()
  private stateListeners = new Set<(state: TransportConnectionState) => void>()
  onCalls = 0
  offCalls = 0

  async invoke(channel: string, ...args: any[]) {
    this.invokes.push({ channel, args })
    return this.invokeImpl(channel, args)
  }
  on(channel: string, callback: (...args: any[]) => void) {
    this.onCalls++
    let set = this.listeners.get(channel)
    if (!set) this.listeners.set(channel, set = new Set())
    set.add(callback)
    return () => { this.offCalls++; set!.delete(callback) }
  }
  handleCapability(channel: string, handler: (...args: any[]) => unknown) { this.capabilities.set(channel, handler) }
  isChannelAvailable(channel: string) { return !this.unavailable.has(channel) }
  getConnectionState() { return { ...this.state } }
  onConnectionStateChanged(callback: (state: TransportConnectionState) => void) {
    this.stateListeners.add(callback)
    callback(this.getConnectionState())
    return () => { this.stateListeners.delete(callback) }
  }
  reconnectNow() { this.reconnects++ }

  // test helpers
  emit(channel: string, ...args: unknown[]) { for (const cb of [...(this.listeners.get(channel) ?? [])]) cb(...args) }
  setState(state: TransportConnectionState) { this.state = state; for (const cb of [...this.stateListeners]) cb({ ...state }) }
  listenerCount(channel: string) { return this.listeners.get(channel)?.size ?? 0 }
  get stateListenerCount() { return this.stateListeners.size }
}

export function fakeHandle(client = new FakeClient(), opts: { isClientOnly?: boolean } = {}) {
  const availabilityListeners = new Set<() => void>()
  const handle: TransportHandle & { destroyed: number; client: FakeClient; nudgeAvailability(): void } = {
    client,
    isClientOnly: opts.isClientOnly ?? false,
    onAvailabilityMayChange: (cb) => { availabilityListeners.add(cb); return () => { availabilityListeners.delete(cb) } },
    destroy: () => { handle.destroyed++ },
    destroyed: 0,
    nudgeAvailability: () => { for (const cb of [...availabilityListeners]) cb() },
  }
  return handle
}
