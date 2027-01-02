/**
 * Renderer ⇄ main transport bridge: the contract between the sandboxed preload
 * (`preload/bootstrap.ts`) and the main-process transport hosts
 * (`main/renderer-transport/`).
 *
 * The preload of a sandboxed window has no Node, so it can't hold the WebSocket
 * clients, the loopback OAuth listener or `shell`. Main owns all of that, one
 * "transport host" per webContents, and the preload talks to it over the IPC
 * channels below. The messages defined here (init, state, events) carry no token. (Other
 * parts of the app can still hand the renderer a token, e.g. the server status.)
 *
 * This file must stay free of runtime imports (the preload bundles it).
 */

import type { TransportConnectionState } from '@craft-agent/server-core/transport'
import type { WindowsDirectProvider } from '@craft-agent/shared/agent/windows-direct-trust'

export const RENDERER_RPC = {
  /** sendSync, preload → main: create (or replace) this webContents' transport host. */
  INIT: '__rpc:init',
  /** invoke, preload → main: `(hostId, channel, args)` → {@link RendererRpcReply}. */
  INVOKE: '__rpc:invoke',
  /** send, preload → main: `(hostId, channel)`, start forwarding a push channel. */
  SUBSCRIBE: '__rpc:subscribe',
  /** send, preload → main: `(hostId, channel)`, stop forwarding a push channel. */
  UNSUBSCRIBE: '__rpc:unsubscribe',
  /** send, preload → main: `(hostId)`, reconnect the workspace connection now. */
  RECONNECT: '__rpc:reconnect',
  /** webContents.send, main → preload: `(hostId, channel, args)`. */
  EVENT: '__rpc:event',
  /** webContents.send, main → preload: `(hostId, {@link RendererTransportStateUpdate})`. */
  STATE: '__rpc:state',
  /** invoke, preload → main: `(hostId, SourceOAuthArgs)` → SourceOAuthResult. */
  OAUTH_SOURCE: '__rpc:oauth:source',
  /** invoke, preload → main: `(hostId, connectionSlug)` → `{ success, error? }`. */
  OAUTH_CHATGPT: '__rpc:oauth:chatgpt',
  /** invoke, preload → main: `(hostId)` → `{ success, authUrl?, error? }`. */
  OAUTH_CLAUDE: '__rpc:oauth:claude',
  LINK_GRANTS_LIST: '__rpc:link-grants:list',
  LINK_GRANTS_REVOKE: '__rpc:link-grants:revoke',
  LINK_GRANTS_CLEAR: '__rpc:link-grants:clear',
  WINDOWS_DIRECT_TRUST: '__rpc:windows-direct:trust',
} as const

export type WindowsDirectTrustAction = 'list' | 'select' | 'revoke'
export type WindowsDirectTrustStatus = { provider: WindowsDirectProvider; executable?: string }

/** What the preload learns when its transport host is created. Never contains a token. */
export interface RendererTransportInit {
  ok: true
  /** Names this host instance; every later message carries it so stale pages are ignored. */
  hostId: string
  /** True when this app is a thin client of a remote server (CRAFT_SERVER_URL). */
  isClientOnly: boolean
  state: TransportConnectionState
  /** Channels the connected server did not register (`isChannelAvailable` is false for these). */
  unavailableChannels: string[]
  /** Windows only: the Visual C++ runtime check done at startup. */
  vcredist: { missing: boolean; downloadUrl?: string }
}

export interface RendererTransportInitFailure {
  ok: false
  error: string
}

export interface RendererRpcError {
  message: string
  code?: string
  name?: string
}

/** Every invoke reply is an envelope so the server's error `code` survives IPC. */
export type RendererRpcReply<T = unknown> =
  | { ok: true; value: T }
  | { ok: false; error: RendererRpcError }

export interface RendererTransportStateUpdate {
  state: TransportConnectionState
  unavailableChannels: string[]
}
