/**
 * The main-process side of `window.electronAPI`'s transport: registers the IPC handlers the
 * sandboxed preload calls and keeps one {@link RendererTransportHost} per webContents.
 *
 * Every handler first checks who is asking (`validateRendererSender`): an app-created window's
 * top-level frame, nothing else. Only then does it touch that webContents' host, and a message
 * must name the host id it was given at init, so a page that was replaced cannot act on its
 * successor's connection.
 *
 * A host ends when its webContents is destroyed, when its renderer process dies, or when the
 * same webContents initialises again (reload / navigation).
 */

import { RENDERER_RPC, type RendererRpcReply, type RendererTransportInit, type RendererTransportInitFailure } from '../../shared/renderer-transport'
import { RendererTransportHost } from './host'
import { validateRendererSender } from './sender-validation'
import type { LinkGrant } from './link-grants'
import type { DesktopWindowsDirectTrust } from './windows-direct-trust'
import type { IpcEventLike, IpcMainLike, TransportHandle, TransportLogger, WebContentsLike } from './types'

export interface RendererTransportManagerDeps {
  ipcMain: IpcMainLike
  /** True for the webContents of a main window or the Crafty window. */
  isOwnedWebContents(webContentsId: number): boolean
  /** Only ordinary main windows may manage device-wide link grants. */
  isLinkGrantWebContents?(webContentsId: number): boolean
  linkGrantStore?: { list(): LinkGrant[]; revoke(key: string, scheme: string): LinkGrant[]; clear(): LinkGrant[] }
  windowsDirectTrust?: Pick<DesktopWindowsDirectTrust, 'invoke'>
  /** True for the app's own renderer pages (see `main/renderer-url.ts`). */
  isAppUrl(url: string): boolean
  /** Build the connection for a window. May throw (bad configuration, no local server). */
  createTransport(webContents: WebContentsLike): TransportHandle
  openExternal(url: string): Promise<void>
  vcredist(): { missing: boolean; downloadUrl?: string }
  log: TransportLogger
}

const UNTRUSTED: RendererRpcReply<never> = {
  ok: false,
  error: { message: 'Untrusted IPC sender', code: 'IPC_SENDER_REJECTED' },
}
const NO_HOST: RendererRpcReply<never> = {
  ok: false,
  error: { message: 'Transport is not initialised for this page', code: 'TRANSPORT_STALE' },
}

export class RendererTransportManager {
  private readonly hosts = new Map<number, RendererTransportHost>()
  private readonly watched = new Map<number, () => void>()
  private registered = false

  constructor(private readonly deps: RendererTransportManagerDeps) {}

  register(): void {
    if (this.registered) return
    this.registered = true
    const { ipcMain } = this.deps
    const unavailable = (): never => { throw new Error('Link grant store is unavailable') }
    const grants = this.deps.linkGrantStore ?? { list: unavailable, revoke: unavailable, clear: unavailable }

    ipcMain.on(RENDERER_RPC.INIT, (event: IpcEventLike) => {
      // Must always answer: the preload is blocked on this
      event.returnValue = this.handleInit(event)
    })

    ipcMain.handle(RENDERER_RPC.INVOKE, async (event: IpcEventLike, hostId: unknown, channel: unknown, args: unknown) => {
      const host = this.hostFor(event, hostId)
      if (host === 'untrusted') return UNTRUSTED
      if (!host) return NO_HOST
      if (typeof channel !== 'string' || !Array.isArray(args)) {
        return { ok: false, error: { message: 'Malformed request', code: 'BAD_REQUEST' } } satisfies RendererRpcReply<never>
      }
      return host.invoke(channel, args)
    })

    ipcMain.on(RENDERER_RPC.SUBSCRIBE, (event: IpcEventLike, hostId: unknown, channel: unknown) => {
      const host = this.hostFor(event, hostId)
      if (host && host !== 'untrusted' && typeof channel === 'string') host.subscribe(channel)
    })

    ipcMain.on(RENDERER_RPC.UNSUBSCRIBE, (event: IpcEventLike, hostId: unknown, channel: unknown) => {
      const host = this.hostFor(event, hostId)
      if (host && host !== 'untrusted' && typeof channel === 'string') host.unsubscribe(channel)
    })

    ipcMain.on(RENDERER_RPC.RECONNECT, (event: IpcEventLike, hostId: unknown) => {
      const host = this.hostFor(event, hostId)
      if (host && host !== 'untrusted') host.reconnect()
    })

    ipcMain.handle(RENDERER_RPC.OAUTH_SOURCE, (event: IpcEventLike, hostId: unknown, args: unknown) =>
      this.runOAuth(event, hostId, host => host.oauth.performSource(args)))

    ipcMain.handle(RENDERER_RPC.OAUTH_CHATGPT, (event: IpcEventLike, hostId: unknown, connectionSlug: unknown) =>
      this.runOAuth(event, hostId, host => host.oauth.startChatGpt(connectionSlug)))

    ipcMain.handle(RENDERER_RPC.OAUTH_CLAUDE, (event: IpcEventLike, hostId: unknown) =>
      this.runOAuth(event, hostId, host => host.oauth.startClaude()))

    ipcMain.handle(RENDERER_RPC.LINK_GRANTS_LIST, (event: IpcEventLike, hostId: unknown) =>
      this.runLinkGrants(event, hostId, () => grants.list()))
    ipcMain.handle(RENDERER_RPC.LINK_GRANTS_REVOKE, (event: IpcEventLike, hostId: unknown, key: unknown, scheme: unknown) =>
      this.runLinkGrants(event, hostId, () => {
        if (typeof key !== 'string' || typeof scheme !== 'string') throw new Error('Invalid link grant')
        return grants.revoke(key, scheme)
      }))
    ipcMain.handle(RENDERER_RPC.LINK_GRANTS_CLEAR, (event: IpcEventLike, hostId: unknown) =>
      this.runLinkGrants(event, hostId, () => grants.clear()))

    ipcMain.handle(RENDERER_RPC.WINDOWS_DIRECT_TRUST,
      (event: IpcEventLike, hostId: unknown, attachment: unknown, action: unknown, provider: unknown) =>
        this.runOAuth(event, hostId, host => {
          const current = host.localProviderTrustScope(attachment)
          const trust = this.deps.windowsDirectTrust
          if (!trust || !current) throw new Error('Windows provider approval unavailable')
          return trust.invoke(host.webContentsId, current, action, provider)
        }))
  }

  /** Close every host (app quit). Resolves once their connections are closed. */
  async dispose(): Promise<void> {
    const closing = [...this.hosts.values()].map(host => host.dispose())
    this.hosts.clear()
    for (const unwatch of [...this.watched.values()]) unwatch()
    this.watched.clear()
    await Promise.all(closing)
  }

  /** For tests and diagnostics. */
  getHost(webContentsId: number): RendererTransportHost | undefined {
    return this.hosts.get(webContentsId)
  }

  // ── handlers ──────────────────────────────────────────────────────────

  private handleInit(event: IpcEventLike): RendererTransportInit | RendererTransportInitFailure {
    const check = validateRendererSender(event, this.deps.isOwnedWebContents, this.deps.isAppUrl)
    if (!check.ok) {
      this.deps.log.warn(`[renderer-transport] Refused init: ${check.reason}`)
      return { ok: false, error: 'Untrusted IPC sender' }
    }
    const webContents = check.webContents

    // A reload or navigation: the page that owned the old host is gone
    this.disposeHost(webContents.id)

    let handle: TransportHandle
    try {
      handle = this.deps.createTransport(webContents)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.deps.log.error(`[renderer-transport] Could not start the connection for window ${webContents.id}: ${message}`)
      return { ok: false, error: message }
    }

    const host = new RendererTransportHost({
      webContents,
      handle,
      openExternal: this.deps.openExternal,
      vcredist: this.deps.vcredist,
      log: this.deps.log,
    })
    this.hosts.set(webContents.id, host)
    this.watch(webContents)
    return host.initInfo()
  }

  private async runOAuth<T>(
    event: IpcEventLike,
    hostId: unknown,
    run: (host: RendererTransportHost) => Promise<T>,
  ): Promise<RendererRpcReply<T>> {
    const host = this.hostFor(event, hostId)
    if (host === 'untrusted') return UNTRUSTED
    if (!host) return NO_HOST
    try {
      return { ok: true, value: await run(host) }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
      return { ok: false, error: { message: error.message } }
    }
  }

  private async runLinkGrants<T>(event: IpcEventLike, hostId: unknown, run: () => T): Promise<RendererRpcReply<T>> {
    const host = this.hostFor(event, hostId)
    if (host === 'untrusted') return UNTRUSTED
    if (!host) return NO_HOST
    if (!this.deps.isLinkGrantWebContents?.(event.sender.id)) return UNTRUSTED
    try { return { ok: true, value: run() } }
    catch (error) { return { ok: false, error: { message: error instanceof Error ? error.message : String(error) } } }
  }

  /** The host this message is for, 'untrusted' if the sender is refused, null if the id is stale. */
  private hostFor(event: IpcEventLike, hostId: unknown): RendererTransportHost | 'untrusted' | null {
    const check = validateRendererSender(event, this.deps.isOwnedWebContents, this.deps.isAppUrl)
    if (!check.ok) {
      this.deps.log.warn(`[renderer-transport] Refused message: ${check.reason}`)
      return 'untrusted'
    }
    const host = this.hosts.get(check.webContents.id)
    return host && host.id === hostId ? host : null
  }

  // ── lifecycle ─────────────────────────────────────────────────────────

  private disposeHost(webContentsId: number): void {
    const host = this.hosts.get(webContentsId)
    if (!host) return
    this.hosts.delete(webContentsId)
    // Not awaited: the page is gone or being replaced. The old connection closes once any
    // running sign-in has sent its cancel.
    void host.dispose()
  }

  /** End the host with its webContents (once per webContents, however often it re-inits). */
  private watch(webContents: WebContentsLike): void {
    const id = webContents.id
    if (this.watched.has(id)) return
    const onGone = () => this.disposeHost(id)
    const onNavigation = (_event: unknown, _url: string, isInPlace: boolean, isMainFrame: boolean) => {
      if (isMainFrame && !isInPlace) this.disposeHost(id)
    }
    const onDestroyed = () => {
      this.disposeHost(id)
      this.watched.delete(id)
    }
    webContents.on('render-process-gone', onGone)
    webContents.on('did-start-navigation', onNavigation)
    webContents.once('destroyed', onDestroyed)
    this.watched.set(id, () => {
      try {
        webContents.removeListener('render-process-gone', onGone)
        webContents.removeListener('did-start-navigation', onNavigation)
        webContents.removeListener('destroyed', onDestroyed)
      } catch { /* webContents already torn down */ }
    })
  }
}
