import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { getWorkspaces } from '@craft-agent/shared/config'
import { getPrimaryDeepLinkScheme } from '@craft-agent/shared/branding'
import type { RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from './handler-deps'
import { validateRemoteUrl, validateToken } from './remote-validation'
import { endpointKey } from '../remote-tls/cert-trust'
import { getRemoteTls } from '../remote-tls/registry'
import { windowCaptureClip, type WindowRegionCapture } from '../../shared/window-capture'

export const GUI_HANDLED_CHANNELS = [
  RPC_CHANNELS.remote.TEST_CONNECTION,
  RPC_CHANNELS.remote.TEST_SAVED_CONNECTION,
  RPC_CHANNELS.window.OPEN_WORKSPACE,
  RPC_CHANNELS.window.OPEN_SESSION_IN_NEW_WINDOW,
  RPC_CHANNELS.window.CLOSE,
  RPC_CHANNELS.window.CONFIRM_CLOSE,
  RPC_CHANNELS.window.CANCEL_CLOSE,
  RPC_CHANNELS.window.SET_TRAFFIC_LIGHTS,
  RPC_CHANNELS.window.CAPTURE_REGION,
] as const

/** Remote discovery is an untrusted response, including from older servers. */
export function sanitizeDiscoveredWorkspaces(discovered: unknown): Array<{ id: string; name: string }> {
  if (!Array.isArray(discovered)) throw new Error('Invalid workspace discovery response')
  return discovered.map((item: unknown) => {
    if (!item || typeof item !== 'object') throw new Error('Invalid workspace discovery response')
    const { id, name } = item as Record<string, unknown>
    if (typeof id !== 'string' || !id || id.length > 256 || typeof name !== 'string' || name.length > 200) {
      throw new Error('Invalid workspace discovery response')
    }
    return { id, name }
  })
}

export async function testSavedRemoteConnection<T>(
  id: unknown,
  list: () => Array<{ id: string; remoteServer?: { url: string; token: string } | null }>,
  test: (url: string, token: string) => Promise<T>,
  replacementToken?: unknown,
): Promise<T | { ok: false; error: string }> {
  if (typeof id !== 'string' || !id || id.length > 256) return { ok: false, error: 'Invalid workspace ID' }
  const remote = list().find(workspace => workspace.id === id)?.remoteServer
  if (!remote) return { ok: false, error: 'Remote workspace not found' }
  let token: string
  try { token = replacementToken === undefined ? validateToken(remote.token) : validateToken(replacementToken) }
  catch { return { ok: false, error: 'Invalid token' } }
  return test(remote.url, token)
}

/**
 * Connect to a remote server and wait for handshake.
 * When workspaceId is provided, the handshake is scoped to that workspace so
 * workspace-context RPC handlers (for example sessions:export) can resolve it.
 * opts.requestTimeout overrides the 30s default — session transfers pull whole
 * bundles as one response frame and need more headroom over WAN.
 * Returns the connected client or null + error message.
 */
export async function connectToRemote(url: string, token: string, workspaceId?: string, opts?: { requestTimeout?: number }) {
  try {
    url = validateRemoteUrl(url)
    token = validateToken(token)
    if (workspaceId !== undefined && (typeof workspaceId !== 'string' || !workspaceId || workspaceId.length > 256)) throw new Error()
  } catch { return { client: null, error: 'Invalid remote connection details' } }
  const { WsRpcClient } = await import('../../transport/client')
  const remoteTls = getRemoteTls()
  if (new URL(url).protocol === 'wss:' && !remoteTls) return { client: null, error: 'Connection failed' }

  const attempt = async () => {
    const client = new WsRpcClient(url, {
      token,
      workspaceId,
      autoReconnect: false,
      requestTimeout: opts?.requestTimeout,
      // System proxy and certificate pinning (remote-tls/). Certificates are verified normally;
      // a self-signed server needs the user's confirmation of its fingerprint.
      webSocketFactory: remoteTls ? (target) => {
        const socket = remoteTls.createWebSocket(target)
        if (!socket && new URL(target).protocol === 'wss:') throw new Error('Secure remote transport unavailable')
        return socket
      } : undefined,
    })

    let failure: ReturnType<typeof client.getConnectionState>['lastError']
    const connected = await new Promise<boolean>((resolve) => {
      const timeout = setTimeout(() => resolve(false), 10_000)
      const unsub = client.onConnectionStateChanged((state) => {
        if (state.status === 'connected') {
          clearTimeout(timeout)
          unsub()
          resolve(true)
        } else if (state.status === 'failed') {
          failure = state.lastError
          clearTimeout(timeout)
          unsub()
          resolve(false)
        }
      })
      client.connect()
    })
    return { client, connected, failure }
  }

  let { client, connected, failure } = await attempt()

  if (!connected && remoteTls) {
    // A refused certificate is the one failure the user can fix on the spot: ask, then retry once.
    let endpoint: string | null = null
    try { endpoint = endpointKey(url) } catch { /* not a usable URL */ }
    const refusal = endpoint ? remoteTls.trust.takeRejection(endpoint) : undefined
    if (refusal && (await remoteTls.trust.requestTrust(refusal, { explicit: true }))) {
      client.destroy()
      ;({ client, connected, failure } = await attempt())
    } else if (refusal) {
      client.destroy()
      return { client: null, error: refusal.message }
    }
  }

  if (!connected) {
    failure ??= client.getConnectionState().lastError
    client.destroy()
    return { client: null, error: failure?.kind === 'auth' || failure?.code === 'AUTH_FAILED' ? 'Invalid token' : 'Connection failed' }
  }

  return { client, error: null }
}

export function registerWorkspaceGuiHandlers(server: RpcServer, deps: HandlerDeps): void {
  const windowManager = deps.windowManager

  // Test connection to a remote Craft Agent Server.
  // Pure discovery — returns list of existing workspaces or needsWorkspace flag.
  // Workspace creation is handled separately via the createRemoteWorkspace IPC → server:createWorkspace.
  // The renderer supplies the URL and token, so both are validated here (ws:/wss: only, no URL
  // credentials or fragment) before main opens a connection. A bad argument is a failed test.
  const testConnection = async (urlArg: unknown, tokenArg: unknown) => {
    let url: string
    let token: string
    try {
      url = validateRemoteUrl(urlArg)
      token = validateToken(tokenArg)
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Invalid connection details' }
    }
    const { client, error } = await connectToRemote(url, token)
    if (!client) return { ok: false, error: error === 'Invalid token' ? error : 'Connection failed' }

    // Read server version from handshake_ack (null for old servers)
    const serverVersion = client.getServerVersion() ?? undefined

    try {
      console.log(`[TEST_CONNECTION] invoking ${RPC_CHANNELS.server.GET_WORKSPACES} on remote server...`)
      // Older servers may include internal workspace fields and saved credentials.
      // Discovery needs only the identifier and display name.
      const workspaces = sanitizeDiscoveredWorkspaces(await client.invoke(RPC_CHANNELS.server.GET_WORKSPACES))
      console.log(`[TEST_CONNECTION] remote returned ${workspaces?.length ?? 'null'} workspaces:`, JSON.stringify(workspaces?.map(w => ({ id: w.id, name: w.name }))))

      if (workspaces.length === 0) {
        console.log('[TEST_CONNECTION] → returning needsWorkspace=true')
        return { ok: true, needsWorkspace: true, serverVersion }
      }

      const result = {
        ok: true,
        serverVersion,
        remoteWorkspaces: workspaces,
        // Convenience: auto-select if exactly one
        remoteWorkspaceId: workspaces.length === 1 ? workspaces[0].id : undefined,
        remoteWorkspaceName: workspaces.length === 1 ? workspaces[0].name : undefined,
      }
      console.log(`[TEST_CONNECTION] → returning ${workspaces.length} workspaces`)
      return result
    } catch {
      return { ok: false, error: 'Unable to retrieve remote workspaces' }
    } finally {
      client.destroy()
    }
  }
  server.handle(RPC_CHANNELS.remote.TEST_CONNECTION, async (_ctx, urlArg: unknown, tokenArg: unknown) => testConnection(urlArg, tokenArg))
  server.handle(RPC_CHANNELS.remote.TEST_SAVED_CONNECTION, async (_ctx, id: unknown, replacementToken?: unknown, ...extra: unknown[]) => {
    if (extra.length) return { ok: false, error: 'Invalid connection details' }
    return testSavedRemoteConnection(id, getWorkspaces, testConnection, replacementToken)
  })

  // Open workspace in new window (or focus existing)
  server.handle(RPC_CHANNELS.window.OPEN_WORKSPACE, async (_ctx, workspaceId: string) => {
    if (!windowManager) return
    windowManager.focusOrCreateWindow(workspaceId)
  })

  // Open a session in a new window
  server.handle(RPC_CHANNELS.window.OPEN_SESSION_IN_NEW_WINDOW, async (_ctx, workspaceId: string, sessionId: string) => {
    if (!windowManager) return
    const deepLink = `${getPrimaryDeepLinkScheme()}://allSessions/session/${sessionId}`
    windowManager.createWindow({
      workspaceId,
      focused: true,
      initialDeepLink: deepLink,
      initialDeepLinkTrusted: true,
    })
  })

  // Close the calling window (triggers close event which may be intercepted)
  server.handle(RPC_CHANNELS.window.CLOSE, (ctx) => {
    if (!windowManager) return
    windowManager.closeWindow(ctx.webContentsId!)
  })

  // Confirm close - force close the window (bypasses interception).
  server.handle(RPC_CHANNELS.window.CONFIRM_CLOSE, (ctx) => {
    if (!windowManager) return
    windowManager.forceCloseWindow(ctx.webContentsId!)
  })

  // Cancel close - renderer handled the request (closed a modal/panel).
  server.handle(RPC_CHANNELS.window.CANCEL_CLOSE, (ctx) => {
    if (!windowManager) return
    windowManager.cancelPendingClose(ctx.webContentsId!)
  })

  // Show/hide macOS traffic light buttons (for fullscreen overlays)
  server.handle(RPC_CHANNELS.window.SET_TRAFFIC_LIGHTS, (ctx, visible: boolean) => {
    if (!windowManager) return
    windowManager.setTrafficLightsVisible(ctx.webContentsId!, visible)
  })

  // A picture of a region of the calling window, as it is on screen. Only the caller's own window:
  // the region is cut to its content, so nothing outside it can be captured.
  server.handle(RPC_CHANNELS.window.CAPTURE_REGION, async (ctx, region: unknown): Promise<WindowRegionCapture | null> => {
    const win = windowManager?.getWindowByWebContentsId(ctx.webContentsId!)
    if (!win || win.isDestroyed() || !win.isVisible()) return null
    const [width, height] = win.getContentSize()
    const clip = windowCaptureClip(region, win.webContents.getZoomFactor(), { width, height })
    if (!clip) return null
    const image = await win.webContents.capturePage(clip)
    if (image.isEmpty()) return null
    const png = image.toPNG()
    const zoom = win.webContents.getZoomFactor() || 1
    return {
      base64: png.toString('base64'),
      mimeType: 'image/png',
      width: Math.round(clip.width / zoom),
      height: Math.round(clip.height / zoom),
      bytes: png.length,
    }
  })
}
