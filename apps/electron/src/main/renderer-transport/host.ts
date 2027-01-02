/**
 * One transport host per webContents: the connection a renderer's `electronAPI` talks through.
 *
 * It owns the TransportHandle (sockets, capability handlers), the push subscriptions the
 * renderer asked for, and the sign-in flows, and forwards events and connection state to that
 * one webContents. `dispose()` leaves nothing behind: no socket, no listener, no running flow.
 */

import { randomUUID } from 'node:crypto'
import type { NativeStatus } from '@craft-agent/shared/agent/native'
import { isWindowsDirectTrustCurrent, readWindowsDirectApproval } from '@craft-agent/shared/agent/windows-direct-trust'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import {
  RENDERER_RPC,
  type RendererRpcReply,
  type RendererTransportInit,
  type RendererTransportStateUpdate,
} from '../../shared/renderer-transport'
import { RPC_INVOKE_CHANNELS, RPC_KNOWN_CHANNELS, RPC_LISTEN_CHANNELS } from './channel-allowlist'
import { createHostOAuth, type HostOAuth } from './oauth'
import { staleWorkspaceAttachment } from '../../transport/client'
import { invokeAttachedNativeSetup, needsNativeSetupAttachment } from '../../transport/native-setup-attachment'
import { createWindowsLocalInstallerClient, isLocalInstallerIntent, type WindowsLocalInstallerClient } from './windows-installer-client'
import type { TransportHandle, TransportLogger, WebContentsLike } from './types'

export interface HostOptions {
  webContents: WebContentsLike
  handle: TransportHandle
  openExternal: (url: string) => Promise<void>
  vcredist: () => { missing: boolean; downloadUrl?: string }
  log: TransportLogger
  /** Override in tests. */
  createOAuth?: (deps: Parameters<typeof createHostOAuth>[0]) => HostOAuth
  /** The production connector is constructed in main. */
  windowsInstaller?: WindowsLocalInstallerClient
  /** How long dispose() lets a running sign-in send its cancel before the connection is closed. */
  cancelGraceMs?: number
}

/** A sign-in cancel is one request to a server on this machine or a remote one: a second is plenty. */
const DEFAULT_CANCEL_GRACE_MS = 1000

export class RendererTransportHost {
  readonly id: string = randomUUID()
  readonly webContentsId: number
  readonly oauth: HostOAuth

  private readonly webContents: WebContentsLike
  private readonly handle: TransportHandle
  private readonly log: TransportLogger
  private readonly windowsInstaller?: WindowsLocalInstallerClient
  private readonly vcredist: HostOptions['vcredist']
  private readonly subscriptions = new Map<string, () => void>()
  private readonly cleanups: Array<() => void> = []
  private readonly abort = new AbortController()
  private readonly cancelGraceMs: number
  /** Sign-in flows, and the requests they make, that dispose() waits for. */
  private readonly oauthInFlight = new Set<Promise<unknown>>()
  private disposal: Promise<void> | null = null
  private lastUnavailable = ''
  private disposed = false
  /** Nothing is pushed until the preload has the host id (`initInfo()` is its reply). */
  private announced = false

  constructor(options: HostOptions) {
    this.webContents = options.webContents
    this.webContentsId = options.webContents.id
    this.handle = options.handle
    this.log = options.log
    this.windowsInstaller = options.windowsInstaller ??
      (process.platform === 'win32' && this.handle.localInstallerWorkspace ? createWindowsLocalInstallerClient() : undefined)
    this.vcredist = options.vcredist
    this.cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS

    const client = this.handle.client
    const flows = (options.createOAuth ?? createHostOAuth)({
      invoke: (channel, ...args) => this.trackOAuth(client.invoke(channel, ...args)),
      openExternal: options.openExternal,
      signal: this.abort.signal,
    })
    this.oauth = {
      performSource: (args) => this.trackOAuth(flows.performSource(args)),
      startChatGpt: (slug) => this.trackOAuth(flows.startChatGpt(slug)),
      startClaude: () => this.trackOAuth(flows.startClaude()),
    }

    // Mirror connection state (and what the server lacks) into the preload, and log remote
    // transitions where the terminal and main.log can see them.
    this.cleanups.push(client.onConnectionStateChanged((state) => {
      this.windowsInstaller?.revokeStale()
      this.logTransition(state)
      this.pushState()
    }))
    // Availability can also change with a connection the routed client does not report
    this.cleanups.push(this.handle.onAvailabilityMayChange(() => this.pushState(false)))
  }

  ownsLocalConnection(clientId: string): boolean {
    return !this.disposed && this.handle.ownsLocalConnection?.(clientId) === true
  }

  localProviderTrustScope(attachment: unknown): (() => boolean) | undefined {
    if (this.disposed || this.handle.isClientOnly || typeof attachment !== 'string' || attachment.length > 128) return
    const workspace = this.handle.localInstallerWorkspace?.(attachment)
    if (!workspace || this.webContents.isDestroyed()) return
    return () => !this.disposed && !this.webContents.isDestroyed() &&
      this.handle.localInstallerWorkspace?.(attachment) === workspace
  }

  async attachedWorkspace(): Promise<{ workspaceId: string; revision: string | number; hostId: string } | null> {
    if (this.disposed) return null
    const attachment = await this.handle.getAttachedWorkspace?.()
    return this.disposed || !attachment ? null : { ...attachment, hostId: this.id }
  }

  /** What the preload needs to start. Never contains a token. */
  initInfo(): RendererTransportInit {
    this.announced = true
    this.lastUnavailable = this.unavailableChannels().join('\u0000')
    return {
      ok: true,
      hostId: this.id,
      isClientOnly: this.handle.isClientOnly,
      state: publicConnectionState(this.handle.client.getConnectionState()),
      unavailableChannels: this.unavailableChannels(),
      vcredist: this.vcredist(),
    }
  }

  async invoke(channel: string, args: unknown[]): Promise<RendererRpcReply> {
    if (this.disposed) return failure(new Error('Transport closed'))
    if (!RPC_INVOKE_CHANNELS.has(channel)) {
      this.log.warn(`[renderer-transport] Refused invoke on unlisted channel: ${String(channel).slice(0, 120)}`)
      return failure(new Error(`Channel not allowed: ${String(channel).slice(0, 120)}`), 'CHANNEL_NOT_ALLOWED')
    }
    try {
      const client = this.handle.client
      const codexAccount = channel === RPC_CHANNELS.codex.START_OAUTH || channel === RPC_CHANNELS.codex.CANCEL_OAUTH
      const codexConnectionTest = channel === RPC_CHANNELS.llmConnections.TEST && args.length > 1
      if ((codexAccount && args.length) || codexConnectionTest) {
        const attachment = args.at(-1)
        const scope = this.localProviderTrustScope(attachment)
        const wireArgs = args.slice(0, -1)
        if (typeof attachment !== 'string' || !scope || !client.invokeInNativeSetupAttachment ||
            (codexAccount ? wireArgs.length !== 0 : wireArgs.length !== 1 || wireArgs[0] !== 'chatgpt-codex-native')) {
          throw staleWorkspaceAttachment()
        }
        const approved = readWindowsDirectApproval('codex')
        const current = () => channel === RPC_CHANNELS.codex.CANCEL_OAUTH ||
          (!!approved && isWindowsDirectTrustCurrent('codex', approved))
        if (!current()) {
          throw new Error('Windows provider approval unavailable')
        }
        const forwardedArgs = codexConnectionTest ? [...wireArgs, 'windows-direct'] : wireArgs
        const value = await client.invokeInNativeSetupAttachment(attachment, channel, ...forwardedArgs)
        if (!scope() || !current()) throw staleWorkspaceAttachment()
        return { ok: true, value }
      }
      if (this.windowsInstaller && channel === RPC_CHANNELS.nativeAgent.SETUP && args.length === 3) {
        const [provider, action, attachment] = args
        if (typeof attachment === 'string' && isLocalInstallerIntent(action)) {
          const resolveWorkspace = () => this.handle.localInstallerWorkspace?.(attachment)
          const workspace = resolveWorkspace()
          if (workspace) {
            const binding = {
              host: this.id, workspace, attachment,
              current: () => !this.disposed && !this.webContents.isDestroyed() && resolveWorkspace() === workspace,
            }
            if (action === 'status' && (provider === 'muse' || provider === 'antigravity')) {
              const account = await invokeAttachedNativeSetup(client, channel, args) as NativeStatus
              if (!binding.current()) throw staleWorkspaceAttachment()
              const installer = await this.windowsInstaller.invoke(binding, provider, 'status')
              if (!binding.current()) throw staleWorkspaceAttachment()
              const runtime = installer.runtime
              const value = runtime && runtime.blockedReason !== 'unsupported-isolation'
                ? { ...account, runtime }
                : account
              return { ok: true, value }
            }
            const value = await this.windowsInstaller.invoke(binding, provider, action)
            return { ok: true, value }
          }
        }
      }
      if ((channel === RPC_CHANNELS.sessions.CREATE && args.length === 3 && (args[2] as { windowsDirect?: unknown } | undefined)?.windowsDirect) || (channel === RPC_CHANNELS.sessions.SEND_MESSAGE && args.length === 6) || (channel === RPC_CHANNELS.sessions.CANCEL && args.length === 3) || (channel === RPC_CHANNELS.sessions.RESPOND_TO_PERMISSION && args.length === 6)) {
        const scope = this.localProviderTrustScope(args[0])
        if (!scope || !scope()) throw staleWorkspaceAttachment()
      }
      const value = needsNativeSetupAttachment(channel, args)
        ? await invokeAttachedNativeSetup(client, channel, args)
        : await client.invoke(channel, ...args)
      return { ok: true, value }
    } catch (err) {
      return failure(err)
    }
  }

  subscribe(channel: string): boolean {
    if (this.disposed) return false
    if (!RPC_LISTEN_CHANNELS.has(channel)) {
      this.log.warn(`[renderer-transport] Refused subscription to unlisted channel: ${String(channel).slice(0, 120)}`)
      return false
    }
    if (this.subscriptions.has(channel)) return true
    this.subscriptions.set(channel, this.handle.client.on(channel, (...args: unknown[]) => {
      this.send(RENDERER_RPC.EVENT, this.id, channel, args)
    }))
    return true
  }

  unsubscribe(channel: string): void {
    const off = this.subscriptions.get(channel)
    if (!off) return
    this.subscriptions.delete(channel)
    off()
  }

  reconnect(): void {
    if (!this.disposed) this.handle.client.reconnectNow()
  }

  get subscribedChannels(): string[] {
    return [...this.subscriptions.keys()]
  }

  /**
   * Stop everything for this window. Subscriptions and listeners go at once and running sign-ins
   * are told to stop, but the connection stays open until they have sent their cancel to the server
   * (at most `cancelGraceMs`): destroying the client first would make those requests fail and leave
   * the server holding the flow until it expires.
   */
  dispose(): Promise<void> {
    if (this.disposal) return this.disposal
    this.disposed = true
    this.handle.retireLinkCapabilities?.()
    this.abort.abort()
    this.windowsInstaller?.close()
    for (const off of this.subscriptions.values()) {
      try { off() } catch { /* already gone */ }
    }
    this.subscriptions.clear()
    for (const cleanup of this.cleanups.splice(0)) {
      try { cleanup() } catch { /* already gone */ }
    }

    if (this.oauthInFlight.size === 0) {
      this.destroyConnection()
      this.disposal = Promise.resolve()
      return this.disposal
    }
    this.disposal = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        (async () => {
          // A flow that is stopping starts its cancel on the way out, so look again until quiet
          while (this.oauthInFlight.size > 0) await Promise.allSettled([...this.oauthInFlight])
        })(),
        new Promise<void>(resolve => { timer = setTimeout(resolve, this.cancelGraceMs) }),
      ])
      clearTimeout(timer)
      this.destroyConnection()
    })()
    return this.disposal
  }

  private destroyConnection(): void {
    try { this.handle.destroy() } catch (err) {
      this.log.warn('[renderer-transport] Error while closing a connection', err)
    }
  }

  private trackOAuth<T>(promise: Promise<T>): Promise<T> {
    this.oauthInFlight.add(promise)
    const done = () => { this.oauthInFlight.delete(promise) }
    promise.then(done, done)
    return promise
  }

  // ── internals ─────────────────────────────────────────────────────────

  private unavailableChannels(): string[] {
    return RPC_KNOWN_CHANNELS.filter(channel => !this.handle.client.isChannelAvailable(channel))
  }

  /** `always` is false for availability-only nudges, which are skipped when nothing changed. */
  private pushState(always = true): void {
    if (this.disposed) return
    const unavailable = this.unavailableChannels()
    const key = unavailable.join('\u0000')
    if (!always && key === this.lastUnavailable) return
    this.lastUnavailable = key
    const update: RendererTransportStateUpdate = {
      state: publicConnectionState(this.handle.client.getConnectionState()),
      unavailableChannels: unavailable,
    }
    this.send(RENDERER_RPC.STATE, this.id, update)
  }

  private send(channel: string, ...args: unknown[]): void {
    if (this.disposed || !this.announced) return
    try {
      if (this.webContents.isDestroyed()) return
      this.webContents.send(channel, ...args)
    } catch (err) {
      // The page can be mid-navigation or gone; the host is disposed on destroy / re-init
      this.log.warn(`[renderer-transport] Could not deliver ${channel}`, err)
    }
  }

  private logTransition(state: ReturnType<TransportHandle['client']['getConnectionState']>): void {
    if (state.mode !== 'remote') return
    state = publicConnectionState(state)
    const context = {
      status: state.status,
      attempt: state.attempt,
      nextRetryInMs: state.nextRetryInMs,
      error: state.lastError,
      close: state.lastClose,
      url: state.url,
    }
    if (state.status === 'connected') {
      this.log.info(`[transport] connected to ${state.url}`, context)
    } else if (state.status === 'reconnecting') {
      const retry = state.nextRetryInMs != null ? ` retry in ${state.nextRetryInMs}ms` : ''
      this.log.warn(`[transport] reconnecting (attempt ${state.attempt})${retry} — ${describe(state)}`, context)
    } else if (state.status === 'failed' || state.status === 'disconnected') {
      this.log.error(`[transport] ${state.status} — ${describe(state)}`, context)
    }
  }
}

function publicConnectionState(state: ReturnType<TransportHandle['client']['getConnectionState']>): ReturnType<TransportHandle['client']['getConnectionState']> {
  if (state.mode !== 'remote') return state
  let url = ''
  try {
    const parsed = new URL(state.url)
    parsed.username = ''; parsed.password = ''; parsed.search = ''; parsed.hash = ''
    url = parsed.href
  } catch { /* omit unusable URLs */ }
  return {
    ...state, url,
    lastError: state.lastError ? { kind: state.lastError.kind, message: 'Remote connection failed' } : undefined,
    lastClose: state.lastClose ? { code: state.lastClose.code, wasClean: state.lastClose.wasClean } : undefined,
  }
}

function describe(state: ReturnType<TransportHandle['client']['getConnectionState']>): string {
  const err = state.lastError
  if (err) return `${err.kind}${err.code ? ` [${err.code}]` : ''}: ${err.message}`
  if (state.lastClose?.code != null) {
    return `close ${state.lastClose.code}${state.lastClose.reason ? ` (${state.lastClose.reason})` : ''}`
  }
  return 'no additional details'
}

function failure(err: unknown, code?: string): RendererRpcReply<never> {
  const error = err instanceof Error ? err : new Error(String(err))
  const errorCode = (error as Error & { code?: unknown }).code
  return {
    ok: false,
    error: {
      message: error.message,
      name: error.name !== 'Error' ? error.name : undefined,
      code: code ?? (typeof errorCode === 'string' ? errorCode : undefined),
    },
  }
}
