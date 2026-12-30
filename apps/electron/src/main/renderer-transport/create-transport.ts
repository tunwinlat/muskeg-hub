/**
 * Build the connection a window's renderer talks through. This is what the preload used to
 * build for itself; it now runs in main, once per webContents.
 *
 * - Thin client (CRAFT_SERVER_URL set): one WsRpcClient to the remote server.
 * - Otherwise: a RoutedClient over the embedded local server plus, when the window's workspace
 *   is remote, a client for the remote server. Switching workspace swaps that client.
 *
 * Secrets (server tokens) are read here and stay here.
 */

import { LOCAL_CLIENT_CAPABILITIES, CLIENT_BROWSER_INVOKE, CLIENT_OPEN_PATH, CLIENT_SHOW_IN_FOLDER } from '@craft-agent/server-core/transport'
import type { RemoteServerConfig } from '@craft-agent/core/types'
import { publicWorkspace, publicRemoteServer, validateRemoteWorkspaceConfig } from '@craft-agent/shared/config'
import { WsRpcClient, type WsRpcClientOptions } from '../../transport/client'
import { RoutedClient } from '../../transport/routed-client'
import { AUTHORIZE_REMOTE_BROWSER } from '../../shared/remote-browser'
import {
  registerBaseCapabilities,
  registerLocalPathCapabilities,
  registerRemoteBrowserAuthorization,
  registerRemoteBrowserInvoke,
  type CapabilityDeps,
} from './capabilities'
import { endpointKey } from '../remote-tls/cert-trust'
import type { TransportHandle } from './types'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { validateRemoteUrl } from '../handlers/remote-validation'
import { createHash } from 'node:crypto'
import { normalizeFingerprint, sanitizeCertText } from '../remote-tls/cert-trust'
import type { CapabilitySource, LinkServerIdentity, LinkSourceSnapshot } from './capabilities'

const REMOTE_CLIENT_CAPABILITIES = LOCAL_CLIENT_CAPABILITIES.filter(
  capability => capability !== CLIENT_OPEN_PATH && capability !== CLIENT_SHOW_IN_FOLDER,
)

export interface CreateTransportDeps {
  /** Usually `process.env`. Read at call time, so a window opened later sees later changes. */
  env: Record<string, string | undefined>
  /** The embedded server's port and token, or null when there is none (yet). */
  getLocalServer(): { port: number; token: string } | null
  /** The workspace this window shows; '' when none. */
  getWorkspaceId(webContentsId: number): string
  /** Only main windows tracked by WindowManager may own installer operations. */
  getInstallerWorkspace?(webContentsId: number): string | null
  /** The remote server behind this window's workspace, if it is a remote workspace. */
  getRemoteServer(webContentsId: number): RemoteServerConfig | null
  /** Resolve saved credentials by exact local workspace ID, never by a response payload. */
  getRemoteServerForWorkspace?(workspaceId: string): RemoteServerConfig | null
  capabilities: CapabilityDeps
  /** Override in tests; defaults to `new WsRpcClient`. */
  createWsClient?: (url: string, options: WsRpcClientOptions) => WsRpcClient
  /** Override the embedded loopback socket in tests. */
  createLocalWebSocket?: (url: string) => WebSocket | undefined
  /**
   * A socket for a remote (non-loopback) server: system proxy and certificate pin check, see
   * `remote-tls/`. Secure remote connections fail closed without it.
   */
  createRemoteWebSocket?: (url: string, onVerifiedPeer?: (fingerprint: string | undefined) => void) => WebSocket | undefined
  getPinFingerprint?: (endpoint: string) => string | null
  getPinRevision?: (endpoint: string) => number
  getLinkGrantsRevision?: () => number
  /** Called when the user trusts a server certificate, so a client that was refused retries at once. */
  onCertificateTrusted?: (listener: (endpoint: string) => void) => () => void
}

function isLoopbackWs(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'ws:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]')
  } catch {
    return false
  }
}

/**
 * In main, the global `WebSocket` goes through the app's global network dispatcher (the proxy
 * settings, see network-proxy.ts), which the renderer's WebSocket never did for loopback. Connect
 * to the local server with `ws` so it is always direct.
 */
export function loopbackWebSocket(url: string): WebSocket | undefined {
  if (!isLoopbackWs(url)) return undefined
  const { WebSocket: NodeWebSocket } = require('ws') as typeof import('ws')
  return new NodeWebSocket(url) as unknown as WebSocket
}

/** Throws with a user-readable message when the configuration is unusable. */
export function createTransport(webContentsId: number, deps: CreateTransportDeps): TransportHandle {
  const stopWatchingTrust: Array<() => void> = []
  let active = true
  let routedClient: RoutedClient | undefined
  const sources = new WeakMap<object, { generation: number; identity?: LinkServerIdentity; pin?: string | null; pinRevision?: number; endpoint?: string }>()
  const baseMakeClient = deps.createWsClient ??
    ((url, options) => new WsRpcClient(url, options))
  // A client the user has just trusted a certificate for stops waiting out its reconnect backoff.
  const makeClient = (url: string, options: WsRpcClientOptions): WsRpcClient => {
    const context: { generation: number; identity?: LinkServerIdentity; pin?: string | null; pinRevision?: number; endpoint?: string } = { generation: 0 }
    const webSocketFactory = (socketUrl: string): WebSocket | undefined => {
      const generation = ++context.generation
      context.identity = options.mode === 'local' ? { serverKey: 'local', serverLabel: null } : undefined
      if (options.mode === 'local') return (deps.createLocalWebSocket ?? loopbackWebSocket)(socketUrl)
      {
        const parsed = new URL(socketUrl)
        if (parsed.protocol !== 'wss:' || parsed.username || parsed.password || parsed.href.includes('?') || parsed.href.includes('#')) {
          if (parsed.protocol === 'wss:') {
            const socket = deps.createRemoteWebSocket?.(socketUrl)
            if (!socket) throw new Error('Secure remote transport unavailable')
            return socket
          }
          return loopbackWebSocket(socketUrl) ?? deps.createRemoteWebSocket?.(socketUrl)
        }
        const endpoint = endpointKey(socketUrl)
        const service = `wss://${endpoint}${parsed.pathname}`
        const socket = deps.createRemoteWebSocket?.(socketUrl, fingerprint => {
          const leaf = normalizeFingerprint(fingerprint)
          if (!leaf || context.generation !== generation) return
          context.endpoint = endpoint
          context.pin = deps.getPinFingerprint?.(endpoint) ?? null
          context.pinRevision = deps.getPinRevision?.(endpoint) ?? 0
          const digest = createHash('sha256').update(JSON.stringify([service, leaf])).digest('hex')
          context.identity = { serverKey: `remote:${digest}`, serverLabel: `${sanitizeCertText(endpoint, 230)} · ${digest.slice(0, 12)}` }
        })
        if (!socket) throw new Error('Secure remote transport unavailable')
        return socket
      }
    }
    const client = baseMakeClient(url, { ...options, webSocketFactory })
    sources.set(client, context)
    {
      // Bind filtering to this connection, not the workspace active when the reply arrives.
      const invoke = client.invoke.bind(client)
      client.invoke = async (channel: string, ...args: any[]) => {
        if (options.mode === 'remote' && channel === RPC_CHANNELS.resources.IMPORT) throw new Error('Remote resource imports require a workspace transfer')
        if (options.mode === 'remote' && channel === RPC_CHANNELS.transfer.START && args[0]?.channel === RPC_CHANNELS.resources.IMPORT) throw new Error('Remote resource imports require a workspace transfer')
        let result: any
        try { result = await invoke(channel, ...args) } catch (error) {
          if (options.mode !== 'remote') throw error
          const secrets = [options.token, url]
          try {
            const parsed = new URL(url)
            if (parsed.search) secrets.push(parsed.search, ...Array.from(parsed.searchParams.values()))
          } catch { /* invalid URL will not connect */ }
          const redact = (value: string) => secrets.filter((secret): secret is string => !!secret).reduce((text, secret) => text.split(secret).join('[redacted]'), value)
          const original = error instanceof Error ? error : new Error('Remote request failed')
          const clean = new Error(redact(original.message)) as Error & { code?: string }
          clean.name = redact(original.name)
          const code = (original as Error & { code?: unknown }).code
          if (typeof code === 'string') clean.code = redact(code)
          throw clean
        }
        if ([RPC_CHANNELS.workspaces.GET, RPC_CHANNELS.server.GET_WORKSPACES].includes(channel as never) && Array.isArray(result)) {
          return result.map(item => item && typeof item === 'object' ? publicWorkspace(item) : item)
        }
        if ([RPC_CHANNELS.workspaces.CREATE, RPC_CHANNELS.server.CREATE_WORKSPACE].includes(channel as never) && result && typeof result === 'object') {
          return publicWorkspace(result)
        }
        if (channel === RPC_CHANNELS.window.SWITCH_WORKSPACE) {
          const workspaceId = args[0]
          const returnedId = result && typeof result === 'object' ? (result as { workspaceId?: unknown }).workspaceId : undefined
          if (typeof workspaceId !== 'string' || (returnedId !== undefined && returnedId !== workspaceId)) throw new Error('Invalid workspace switch response')
          const saved = options.mode === 'local' ? deps.getRemoteServerForWorkspace?.(workspaceId) : undefined
          return { workspaceId, remoteServer: options.mode === 'local' ? publicRemoteServer(saved) ?? null : publicRemoteServer((result as any)?.remoteServer) ?? null }
        }
        const clean = (draft: any) => draft && typeof draft === 'object' && Array.isArray(draft.attachments)
          ? { ...draft, attachments: draft.attachments.filter((ref: any) => ref && typeof ref === 'object' && ref.content) }
          : draft
        if (options.mode === 'remote' && channel === RPC_CHANNELS.drafts.GET) return clean(result)
        if (options.mode === 'remote' && channel === RPC_CHANNELS.drafts.GET_ALL && result && typeof result === 'object' && !Array.isArray(result)) {
          return Object.fromEntries(Object.entries(result).map(([key, draft]) => [key, clean(draft)]))
        }
        return result
      }
    }
    if (options.mode === 'remote' && deps.onCertificateTrusted) {
      let endpoint: string | null = null
      try { endpoint = endpointKey(url) } catch { /* an unusable URL never connects anyway */ }
      if (endpoint) {
        stopWatchingTrust.push(deps.onCertificateTrusted((trusted) => {
          if (trusted === endpoint && client.getConnectionState().status !== 'connected') client.reconnectNow()
        }))
      }
    }
    return client
  }
  const snapshotSource = (source: CapabilitySource): LinkSourceSnapshot => {
    const context = sources.get(source)
    const generation = context?.generation
    const identity = context?.identity
    const pin = context?.pin
    const endpoint = context?.endpoint
    const pinRevision = context?.pinRevision
    const revision = deps.getLinkGrantsRevision?.() ?? 0
    const attachment = source.getCapabilityAttachment?.() ?? null
    const route = routedClient?.getCapabilityRouteGeneration()
    return { identity, isCurrent: () => active && !!context && context.generation === generation &&
      source.isCapabilityAttachmentCurrent?.(attachment) === true &&
      (!routedClient || routedClient.isCapabilityRouteCurrent(source as WsRpcClient, route ?? null)) &&
      (deps.getLinkGrantsRevision?.() ?? 0) === revision &&
      (!endpoint || ((deps.getPinFingerprint?.(endpoint) ?? null) === pin && (deps.getPinRevision?.(endpoint) ?? 0) === pinRevision)) }
  }
  const serverUrl = deps.env.CRAFT_SERVER_URL ? validateRemoteUrl(deps.env.CRAFT_SERVER_URL) : undefined

  if (serverUrl) {
    // ── Thin-client mode ────────────────────────────────────────────────
    // Single WsRpcClient connected directly to the remote server; every channel goes there.
    const token = deps.env.CRAFT_SERVER_TOKEN ?? ''

    // Block unencrypted ws:// to non-localhost servers: the token would go out in cleartext
    const parsed = new URL(serverUrl)
    const isLocalhost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '::1' || parsed.hostname === '[::1]'
    if (parsed.protocol === 'ws:' && !isLocalhost) {
      throw new Error(
        `Refusing to connect to remote server over unencrypted ws://. ` +
        `Use wss:// (TLS) for non-localhost connections. ` +
        `Set CRAFT_RPC_TLS_CERT/KEY on the server to enable TLS.`,
      )
    }

    // Workspace ID is optional: if missing, the renderer shows a workspace picker
    const workspaceId = deps.env.CRAFT_WORKSPACE_ID || deps.getWorkspaceId(webContentsId) || undefined
    let attachmentRevision = 0
    let pendingSwitches = 0

    const wsClient = makeClient(serverUrl, {
      token,
      workspaceId,
      webContentsId,
      autoReconnect: true,
      mode: 'remote',
      clientCapabilities: [...REMOTE_CLIENT_CAPABILITIES],
      // Certificates are verified normally. A self-signed or private-CA server connects once the
      // user has confirmed its fingerprint (remote-tls/cert-trust.ts).
    })
    const invokeThin = wsClient.invoke.bind(wsClient)
    wsClient.invoke = async (channel: string, ...args: any[]) => {
      if (channel !== RPC_CHANNELS.window.SWITCH_WORKSPACE) return invokeThin(channel, ...args)
      attachmentRevision++; pendingSwitches++
      try { return await invokeThin(channel, ...args) }
      finally { pendingSwitches--; attachmentRevision++ }
    }
    const stopAttachmentWatch = wsClient.onConnectionStateChanged(() => { attachmentRevision++ })
    registerBaseCapabilities(wsClient, webContentsId, deps.capabilities, snapshotSource)
    registerRemoteBrowserInvoke(wsClient, serverUrl, undefined, deps.capabilities)
    wsClient.connect()

    return {
      client: wsClient,
      isClientOnly: true,
      getAttachedWorkspace: async () => {
        const revision = attachmentRevision
        if (pendingSwitches) return null
        try {
          const id = await invokeThin(RPC_CHANNELS.window.GET_WORKSPACE)
          return !pendingSwitches && revision === attachmentRevision && typeof id === 'string' && id ? { workspaceId: id, revision } : null
        } catch { return null }
      },
      onAvailabilityMayChange: (callback) => wsClient.onConnectionStateChanged(() => callback()),
      retireLinkCapabilities: () => { active = false },
      destroy: () => { active = false; stopAttachmentWatch(); stopWatchingTrust.forEach(stop => stop()); wsClient.destroy() },
    }
  }

  // ── Normal mode ─────────────────────────────────────────────────────────
  // RoutedClient sends LOCAL_ONLY channels to the local server and the rest to whichever
  // server owns the workspace (local or remote).
  const local = deps.getLocalServer()
  if (!local) throw new Error('The local server is not running')
  const workspaceId = deps.getWorkspaceId(webContentsId)

  const localClient = makeClient(`ws://127.0.0.1:${local.port}`, {
    token: local.token,
    workspaceId,
    webContentsId,
    autoReconnect: true,
    mode: 'local',
    clientCapabilities: [
      ...LOCAL_CLIENT_CAPABILITIES.filter(capability => capability !== CLIENT_BROWSER_INVOKE),
      AUTHORIZE_REMOTE_BROWSER,
    ],
  })

  const savedRemote = deps.getRemoteServer(webContentsId)
  const remoteConfig = savedRemote ? validateRemoteWorkspaceConfig(savedRemote) : null

  let initialWorkspaceClient: WsRpcClient
  if (remoteConfig && typeof remoteConfig.url === 'string') {
    // Workspace is remote: connect straight to the remote server
    initialWorkspaceClient = makeClient(remoteConfig.url, {
      token: remoteConfig.token,
      workspaceId: remoteConfig.remoteWorkspaceId,
      webContentsId,
      autoReconnect: true,
      mode: 'remote',
      clientCapabilities: [...REMOTE_CLIENT_CAPABILITIES],
    })
    registerRemoteBrowserInvoke(initialWorkspaceClient, remoteConfig.url, remoteConfig.remoteWorkspaceId, deps.capabilities)
    initialWorkspaceClient.connect()
  } else {
    // Workspace is local: the workspace client IS the local client
    initialWorkspaceClient = localClient
  }

  const routed = new RoutedClient(localClient, initialWorkspaceClient)
  routedClient = routed
  if (remoteConfig) {
    routed.setWorkspaceMapping(workspaceId, remoteConfig.remoteWorkspaceId)
  }

  // Factory for the remote workspace clients that workspace switches create
  routed.setClientFactory((_publicServer, localWorkspaceId) => {
    const saved = deps.getRemoteServerForWorkspace?.(localWorkspaceId)
    if (!saved) throw new Error('Remote workspace configuration is unavailable')
    const remoteServer = validateRemoteWorkspaceConfig(saved)
    const projected = publicRemoteServer(remoteServer)
    if (!projected || projected.url !== _publicServer.url || projected.remoteWorkspaceId !== _publicServer.remoteWorkspaceId || projected.hasToken !== _publicServer.hasToken) throw new Error('Remote workspace configuration changed')
    const remoteClient = makeClient(remoteServer.url, {
      token: remoteServer.token,
      workspaceId: remoteServer.remoteWorkspaceId,
      webContentsId,
      autoReconnect: true,
      mode: 'remote',
      clientCapabilities: [...REMOTE_CLIENT_CAPABILITIES],
    })
    registerRemoteBrowserInvoke(remoteClient, remoteServer.url, remoteServer.remoteWorkspaceId, deps.capabilities)
    return remoteClient
  })

  registerLocalPathCapabilities(localClient, deps.capabilities)
  registerRemoteBrowserAuthorization(localClient, routed, webContentsId, deps.capabilities)
  // Registered on the routed client so a workspace swap carries them to the new client
  registerBaseCapabilities(routed, webContentsId, deps.capabilities, snapshotSource)

  localClient.connect()

  return {
    client: routed,
    isClientOnly: false,
    getAttachedWorkspace: async () => {
      const state = routed.getConnectionState()
      return state.status === 'connected' && state.nativeSetupAttachment && state.nativeSetupWorkspaceId
        ? { workspaceId: state.nativeSetupWorkspaceId, revision: state.nativeSetupAttachment } : null
    },
    retireLinkCapabilities: () => { active = false },
    ownsLocalConnection: clientId => localClient.ownsConnection(clientId),
    localInstallerWorkspace: attachment => {
      const workspace = routed.localInstallerWorkspace(attachment)
      return workspace && deps.getInstallerWorkspace?.(webContentsId) === workspace ? workspace : undefined
    },
    onAvailabilityMayChange: (callback) => {
      // The workspace client's state comes through the routed client; LOCAL_ONLY channels
      // depend on the local client, which a remote workspace's state does not cover.
      const offRouted = routed.onConnectionStateChanged(() => callback())
      const offLocal = localClient.onConnectionStateChanged(() => callback())
      return () => { offRouted(); offLocal() }
    },
    destroy: () => { active = false; stopWatchingTrust.forEach(stop => stop()); routed.destroy() },
  }
}
