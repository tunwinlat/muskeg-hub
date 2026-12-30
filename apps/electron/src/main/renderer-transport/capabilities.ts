/**
 * Client capabilities served from main.
 *
 * The server asks its client to do things only a desktop can: open a URL or file, show a
 * dialog, drive a browser pane. They used to run in the preload, which called back into main
 * for the privileged parts. They now run here directly, against the window that owns the
 * connection. Remote connections cannot invoke local path capabilities.
 */

import { realpathSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { isAmbiguousWindowsReadPath, hasWindowsShortName } from '@craft-agent/shared/agent/core/protected-paths'
import path from 'node:path'

import {
  CLIENT_OPEN_EXTERNAL,
  CLIENT_OPEN_PATH,
  CLIENT_SHOW_IN_FOLDER,
  CLIENT_CONFIRM_DIALOG,
  CLIENT_OPEN_FILE_DIALOG,
  CLIENT_BROWSER_INVOKE,
  type BrowserCapabilityRequest,
  type ConfirmDialogSpec,
  type FileDialogSpec,
  type RpcClient,
} from '@craft-agent/server-core/transport'
import { DEEPLINK_SCHEME, getPrimaryDeepLinkScheme } from '@craft-agent/shared/branding'
import { classifyExternalUrl, formatBlockedUrlError } from '@craft-agent/shared/utils/url-safety'
import { parseRemoteBrowserOwner, RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { AUTHORIZE_REMOTE_BROWSER, remoteBrowserScope } from '../../shared/remote-browser'
import type { RoutedClient } from '../../transport/routed-client'
import type { WsRpcClient } from '../../transport/client'

/** What the capabilities need from the app. Real implementations are wired in `index.ts`. */
export interface CapabilityDeps {
  openExternal(url: string): Promise<void>
  openPath(path: string): Promise<string>
  showItemInFolder(path: string): void
  showMessageBox(webContentsId: number, spec: ConfirmDialogSpec): Promise<{ response: number }>
  showOpenDialog(webContentsId: number, spec: FileDialogSpec): Promise<{ canceled: boolean; filePaths: string[] }>
  dispatchBrowserCapability(req: BrowserCapabilityRequest, scope: string): Promise<unknown>
  confirmRemoteBrowserAuthorization(webContentsId: number, nonce: string, ownerIds: string[]): void
  warn(message: string, ...context: unknown[]): void
  /** Translate a string for a native dialog (the main process's i18n). */
  t(key: string, vars?: Record<string, string>): string
  /** Whether the user chose to always open links with this scheme (lower-case, no `:`). */
  isLinkSchemeAllowed(scheme: string, identity?: LinkServerIdentity): boolean
  /** Remember that choice on this device. */
  allowLinkScheme(scheme: string, identity?: LinkServerIdentity): void
}

export interface LinkServerIdentity { serverKey: string; serverLabel: string | null }
export interface LinkSourceSnapshot { identity?: LinkServerIdentity; isCurrent(): boolean }

/**
 * Links a server may open without asking: web pages, mail and the app's own deep links. The
 * legacy `craftagents:` scheme is not here: it belongs to upstream Craft Agents, so a server
 * asking for it gets the same confirmation as any other scheme.
 */
function opensWithoutAsking(protocol: string): boolean {
  return protocol === 'http:' || protocol === 'https:' || protocol === 'mailto:' ||
    protocol === `${DEEPLINK_SCHEME}:` || protocol === `${getPrimaryDeepLinkScheme()}:`
}

/** The connection a request came in on: all the confirmation needs from it is its URL. */
export interface CapabilitySource {
  getConnectionState?(): { url?: string; status?: string }
  getCapabilityAttachment?(): object | null
  isCapabilityAttachmentCurrent?(attachment: object | null): boolean
}

/** A host to name in the confirmation: the server that sent the request, or a generic label. */
function serverLabel(source: CapabilitySource, deps: CapabilityDeps): string {
  try {
    const state = source.getConnectionState?.()
    const host = state?.url ? new URL(state.url).host : ''
    if (host) return host
  } catch {
    // Fall through to the generic label
  }
  return deps.t('linkConfirm.unknownServer')
}

/**
 * The link as it is shown and as it opens. `URL` drops tabs and newlines while parsing, but the
 * raw string keeps them, so showing the raw string lets a server write its own lines into the
 * dialog. `href` has none. What it still keeps can change how the text reads or looks: bidi
 * overrides such as U+202E, other control and format characters, line and paragraph separators,
 * and spaces (a long run of them pushes the rest of a line out of view). Those are
 * percent-encoded here. The dialog shows exactly this string, and exactly this string opens.
 */
function displayHref(href: string): string {
  return href.replace(/[\p{Cc}\p{Cf}\p{Zs}\p{Zl}\p{Zp}]/gu, (char) => encodeURIComponent(char))
}

/**
 * Declines are counted per connection, whatever the scheme (a server can invent schemes faster
 * than a user can cancel them): after a Cancel nothing prompts for {@link LINK_DECLINE_COOLDOWN_MS};
 * after {@link LINK_DECLINES_BEFORE_LOCKOUT} Cancels within {@link LINK_DECLINE_WINDOW_MS} nothing
 * prompts for {@link LINK_LOCKOUT_MS}. A scheme the user already always-allows is not affected.
 */
export const LINK_DECLINE_COOLDOWN_MS = 30 * 1000
export const LINK_DECLINES_BEFORE_LOCKOUT = 3
export const LINK_DECLINE_WINDOW_MS = 5 * 60 * 1000
export const LINK_LOCKOUT_MS = 5 * 60 * 1000

interface DeclineState {
  /** When each recent Cancel happened */
  at: number[]
  /** No prompt before this time */
  blockedUntil: number
}

/** Longest URL shown in the confirmation (the rest is cut, the full URL is still what opens). */
const MAX_LINK_DETAIL_CHARS = 500

/** The link cut to {@link MAX_LINK_DETAIL_CHARS}, without leaving half of a `%XX` escape at the end. */
function shortenForDialog(href: string): string {
  if (href.length <= MAX_LINK_DETAIL_CHARS) return href
  const cut = href.slice(0, MAX_LINK_DETAIL_CHARS)
  const partialEscape = /%[0-9A-Fa-f]?$/.exec(cut)
  return `${partialEscape ? cut.slice(0, partialEscape.index) : cut}…`
}

/**
 * A server asked to open `target`, a scheme the app doesn't open on its own. Ask first: the OS
 * hands the link to whatever app registered the scheme, and a server (or a prompt-injected
 * agent flow) must not be able to pick that app silently. The buttons are Cancel (the default),
 * Open and "always allow this scheme", which is remembered on this device.
 */
async function confirmOpenLink(
  target: string,
  scheme: string,
  server: string,
  webContentsId: number,
  deps: CapabilityDeps,
  canRemember: boolean,
): Promise<number> {
  const { response } = await deps.showMessageBox(webContentsId, {
    type: 'warning',
    title: deps.t('linkConfirm.title'),
    message: deps.t('linkConfirm.message', { server, scheme }),
    detail: `${shortenForDialog(target)}\n\n${deps.t('linkConfirm.detail', { scheme })}`,
    buttons: [deps.t('common.cancel'), deps.t('common.open'), ...(canRemember ? [deps.t('linkConfirm.always', { scheme })] : [])],
    defaultId: 0,
    cancelId: 0,
  })
  return response
}

function requireString(value: unknown, what: string): string {
  if (typeof value !== 'string' || value === '') throw new Error(`Invalid ${what}`)
  return value
}

function requireObject<T extends object>(value: unknown, what: string): T {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid ${what}`)
  return value as T
}

/** Capabilities every client advertises, wherever it is connected. */
export function registerBaseCapabilities(
  client: Pick<RpcClient, 'handleCapability'> & {
    /**
     * Like `handleCapability`, but the handler also gets the connection the request came in on.
     * A client that routes between a local and a workspace server has it, so a request is
     * labelled with the server that sent it. Without it, `client` itself is the source.
     */
    handleCapabilityFrom?(
      channel: string,
      handler: (source: CapabilitySource, ...args: any[]) => Promise<any> | any,
    ): void
  } & CapabilitySource,
  webContentsId: number,
  deps: CapabilityDeps,
  snapshotSource?: (source: CapabilitySource) => LinkSourceSnapshot,
): void {
  // One confirmation at a time: a server that asks in a loop must not stack dialogs
  let confirmingLink = false
  // What the user declined, per connection (see LINK_DECLINE_COOLDOWN_MS)
  const declines = new WeakMap<object, DeclineState>()

  const openExternal = async (source: CapabilitySource, url: unknown) => {
    const target = requireString(url, 'URL')
    // A server can ask for this, so:
    //  1. refuse the schemes OPEN_URL refuses (javascript:, data:, file: ...): a hard deny that
    //     nothing overrides, not even "always allow";
    //  2. open web pages, mail and the app's own deep links;
    //  3. ask before anything else (vscode:, obsidian:, ...), unless the user already chose to
    //     always allow that scheme. A Cancel stops all prompts from that connection for a while.
    const classification = classifyExternalUrl(target)
    if (classification.kind === 'dangerous') {
      deps.warn(`[capability] Blocked ${CLIENT_OPEN_EXTERNAL}: ${formatBlockedUrlError(classification)}`)
      throw new Error(formatBlockedUrlError(classification))
    }
    const parsed = new URL(target.trim())
    const protocol = parsed.protocol.toLowerCase()
    // The string that was checked is the string that opens (and, below, the one that is shown)
    const href = displayHref(parsed.href)
    if (opensWithoutAsking(protocol)) {
      await deps.openExternal(href)
      return
    }
    const scheme = protocol.slice(0, -1)
    const snapshot = snapshotSource?.(source) ?? { isCurrent: () => true, identity: undefined }
    if (!snapshot.isCurrent()) throw new Error('The server connection changed.')
    if (!snapshot.identity || !deps.isLinkSchemeAllowed(scheme, snapshot.identity)) {
      const state = declines.get(source)
      if (state && Date.now() < state.blockedUntil) {
        throw new Error(`The ${scheme}: link was not opened (links from this server were declined recently).`)
      }
      if (confirmingLink) throw new Error('Another link confirmation is already open.')
      confirmingLink = true
      let response: number
      try {
        response = await confirmOpenLink(href, scheme, snapshot.identity?.serverLabel ?? serverLabel(source, deps), webContentsId, deps, !!snapshot.identity)
      } finally {
        confirmingLink = false
      }
      if (!snapshot.isCurrent()) throw new Error('The server connection changed.')
      if (response !== 1 && !(response === 2 && snapshot.identity)) {
        deps.warn(`[capability] ${CLIENT_OPEN_EXTERNAL}: the user declined a ${scheme}: link`)
        const now = Date.now()
        const current = declines.get(source) ?? { at: [], blockedUntil: 0 }
        const recent = [...current.at.filter((t) => now - t < LINK_DECLINE_WINDOW_MS), now]
        const wait = recent.length >= LINK_DECLINES_BEFORE_LOCKOUT ? LINK_LOCKOUT_MS : LINK_DECLINE_COOLDOWN_MS
        declines.set(source, { at: recent, blockedUntil: now + wait })
        throw new Error(`The ${scheme}: link was not opened (declined).`)
      }
      if (response === 2 && snapshot.identity) deps.allowLinkScheme(scheme, snapshot.identity)
    }
    await deps.openExternal(href)
  }

  if (client.handleCapabilityFrom) {
    client.handleCapabilityFrom(CLIENT_OPEN_EXTERNAL, openExternal)
  } else {
    client.handleCapability(CLIENT_OPEN_EXTERNAL, (url: unknown) => openExternal(client, url))
  }

  client.handleCapability(CLIENT_CONFIRM_DIALOG, async (spec: unknown) => {
    return await deps.showMessageBox(webContentsId, requireObject<ConfirmDialogSpec>(spec, 'dialog spec'))
  })

  client.handleCapability(CLIENT_OPEN_FILE_DIALOG, async (spec: unknown) => {
    return await deps.showOpenDialog(webContentsId, requireObject<FileDialogSpec>(spec, 'dialog spec'))
  })
}

const LAUNCHER = /\.(?:exe|com|bat|cmd|ps1|psm1|psd1|vbs|vbe|js|jse|wsf|wsh|msi|msp|msc|scr|lnk|url|app|command|desktop|sh|bash|zsh|fish|run|py|pl|rb|jar|hta|cpl|reg|scf|workflow|action|gadget|application|appref-ms|settingcontent-ms|diagcab|inf|ins|isp|sct|shb|shs|pif|ws|wsc)(?:$|[\\/])/i

async function checkedLocalPath(input: string, opening: boolean): Promise<string> {
  if (!path.isAbsolute(input) || input.includes('\0') || /^[\\/]{2}/.test(input) ||
      (process.platform === 'win32' && isAmbiguousWindowsReadPath(input))) {
    throw new Error('Invalid local path')
  }
  const launcher = (value: string) => LAUNCHER.test(value) || (process.platform === 'win32' &&
    (process.env.PATHEXT ?? '').split(';').some(ext => /^\.[a-z0-9]+$/i.test(ext) && value.toLowerCase().split(/[\\/]/).some(part => part.toLowerCase().endsWith(ext.toLowerCase()))))
  if (opening && launcher(input)) throw new Error('Executable or launcher path is not allowed')
  const canonical = realpathSync.native(input)
  if (!path.isAbsolute(canonical) || /^[\\/]{2}/.test(canonical) ||
      (process.platform === 'win32' && (isAmbiguousWindowsReadPath(canonical) || hasWindowsShortName(canonical)))) {
    throw new Error('Invalid local path')
  }
  if (opening && launcher(canonical)) throw new Error('Executable or launcher path is not allowed')
  {
    const info = await stat(canonical)
    if (!info.isFile() && !info.isDirectory()) throw new Error('Not a regular file or directory')
    if (opening && !info.isDirectory() && process.platform !== 'win32' && (info.mode & 0o111)) {
      throw new Error('Executable or launcher path is not allowed')
    }
  }
  return canonical
}

/** Only the embedded local connection may ask the desktop to operate on local paths. */
export function registerLocalPathCapabilities(client: Pick<RpcClient, 'handleCapability'>, deps: CapabilityDeps): void {
  client.handleCapability(CLIENT_OPEN_PATH, async (value: unknown) => {
    let target: string
    try { target = await checkedLocalPath(requireString(value, 'path'), true) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { error: 'Path does not exist' }
      throw error
    }
    const error = await deps.openPath(target)
    return { error: error || undefined }
  })
  client.handleCapability(CLIENT_SHOW_IN_FOLDER, async (value: unknown) => {
    let target: string
    try { target = await checkedLocalPath(requireString(value, 'path'), false) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
    deps.showItemInFolder(target)
  })
}

/**
 * Let a remote server drive this machine's browser panes. The scope is derived here from the
 * server URL and the request's workspace, never taken from a renderer.
 */
export function registerRemoteBrowserInvoke(
  wsClient: Pick<WsRpcClient, 'handleCapability'>,
  url: string,
  workspaceId: string | undefined,
  deps: CapabilityDeps,
): void {
  wsClient.handleCapability(CLIENT_BROWSER_INVOKE, (req: BrowserCapabilityRequest) => {
    if (!req?.workspaceId || (workspaceId && workspaceId !== req.workspaceId)) return
    return deps.dispatchBrowserCapability(req, remoteBrowserScope(url, req.workspaceId))
  })
}

/**
 * The local server asks which of its remote browser owners this window's remote workspace
 * confirms; the answer is delivered to main directly under this window's id.
 */
export function registerRemoteBrowserAuthorization(
  localClient: Pick<WsRpcClient, 'handleCapability'>,
  routedClient: RoutedClient,
  webContentsId: number,
  deps: CapabilityDeps,
): void {
  localClient.handleCapability(AUTHORIZE_REMOTE_BROWSER, async (nonce: string, ownerIds: string[]) => {
    const remote = routedClient.getRemoteWorkspaceConnection()
    if (!remote || remote.client.getConnectionState().status !== 'connected') return
    const scope = remoteBrowserScope(remote.client.getConnectionState().url, remote.workspaceId)
    const matching = new Map<string, string>()
    for (const id of ownerIds) {
      const owner = parseRemoteBrowserOwner(id)
      if (owner?.scope === scope) matching.set(owner.sessionId, id)
    }
    if (matching.size === 0 || !remote.client.isChannelAvailable(RPC_CHANNELS.sessions.BROWSER_PANE_ACCESS)) return

    const ids = [...matching.keys()]
    const allowed = await Promise.all(Array.from({ length: Math.ceil(ids.length / 256) }, (_, batch) =>
      remote.client.invoke(RPC_CHANNELS.sessions.BROWSER_PANE_ACCESS, ids.slice(batch * 256, (batch + 1) * 256)),
    ))
    if (routedClient.getRemoteWorkspaceConnection()?.client !== remote.client ||
        remote.client.getConnectionState().status !== 'connected') return
    const authorized = allowed.flat().flatMap(id => matching.has(id) ? [matching.get(id)!] : [])
    deps.confirmRemoteBrowserAuthorization(webContentsId, nonce, authorized)
  })
}
