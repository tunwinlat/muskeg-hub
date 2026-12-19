#!/usr/bin/env bun
/**
 * @craft-agent/server — standalone headless Muskeg Hub server.
 *
 * Usage:
 *   CRAFT_SERVER_TOKEN=<secret> bun run packages/server/src/index.ts
 *
 * Environment:
 *   CRAFT_SERVER_TOKEN         — required bearer token for client auth
 *   CRAFT_RPC_HOST             — bind address (default: 127.0.0.1)
 *   CRAFT_RPC_PORT             — bind port (default: 9100)
 *   CRAFT_RPC_TLS_CERT         — path to PEM certificate file (enables TLS/wss)
 *   CRAFT_RPC_TLS_KEY          — path to PEM private key file (required with cert)
 *   CRAFT_RPC_TLS_CA           — path to PEM CA chain file (optional)
 *   CRAFT_APP_ROOT             — app root path (default: cwd)
 *   CRAFT_RESOURCES_PATH       — resources path (default: cwd/resources)
 *   CRAFT_IS_PACKAGED          — 'true' for production (default: false)
 *   CRAFT_VERSION              — app version (default: 0.0.0-dev)
 *   CRAFT_DEBUG                — 'true' for debug logging
 *   CRAFT_WEBUI_DIR            — path to built web UI assets (enables web UI on RPC port)
 *   CRAFT_WEBUI_PASSWORD       — password for web login, separate from the token (falls back to CRAFT_SERVER_TOKEN)
 *   CRAFT_WEBUI_SESSION_SECRET — optional secret for signing web session cookies (default: derived from the token)
 *   CRAFT_WEBUI_SECURE_COOKIE  — optional true/false override for the session cookie Secure flag
 *   CRAFT_WEBUI_WS_URL         — optional browser-facing ws:// or wss:// URL returned by /api/config
 *   CRAFT_WEBUI_PUBLIC_URL     — the Web UI's public origin (https://host[:port]; http only on localhost).
 *                                Source sign-in from the Web UI redirects to <origin>/api/oauth/callback,
 *                                which must be registered in each OAuth app. Unset: Web UI sign-in is refused.
 *   CRAFT_WEBUI_ALLOWED_ORIGINS — optional comma-separated origins (https://host[:port]) besides the
 *                                Web UI's own that may open cookie-authenticated WebSocket connections
 *   CRAFT_WEBUI_TRUSTED_PROXIES — optional comma-separated reverse-proxy IPs/CIDRs whose X-Forwarded-For
 *                                identifies the client for login rate limiting (e.g. 127.0.0.1)
 *   CRAFT_MESSAGING_WA_WORKER  — absolute path to worker.cjs (default: packages/messaging-whatsapp-worker/dist/worker.cjs)
 *   CRAFT_MESSAGING_NODE_BIN   — Node binary used to spawn the WhatsApp worker (default: node)
 *
 * Every CRAFT_<X> variable may also be given as MUSKEG_<X> (CRAFT_<X> wins when both are set;
 * see packages/shared/src/config/env-aliases.ts). The CRAFT_SERVER_URL= / CRAFT_SERVER_TOKEN= lines
 * printed at startup are a machine-readable contract (CLI spawner, scripts) and keep their names.
 *
 * CRAFT_SERVER_TOKEN, CRAFT_WEBUI_PASSWORD and CRAFT_WEBUI_SESSION_SECRET are read once at startup
 * and removed from process.env, so agents, MCP servers and scripts started by the server never
 * inherit them. Each can also come from a file (`<NAME>_FILE`) or a systemd credential of the same
 * name (`LoadCredential=`), which keeps it out of the process environment entirely.
 */

// Must stay the first import: folds MUSKEG_* env vars into CRAFT_* before any module reads them.
import '@craft-agent/shared/config/apply-env-aliases'
import { dirname, isAbsolute, join } from 'node:path'
import { readFileSync, existsSync } from 'node:fs'
import { version as packageVersion } from '../package.json'
import { formatWebuiUrl } from './webui-url'
import { enableDebug } from '@craft-agent/shared/utils/debug'
import { setPowerShellValidatorRoot, assertSessionToolsZodSupport } from '@craft-agent/shared/agent'
import { bootstrapServer, startHealthHttpServer, generateServerToken } from '@craft-agent/server-core/bootstrap'
import { validateSession, createWebuiHandler, nodeHttpAdapter, prepareNativeCodexConnection, deriveWebuiSessionSecret, parseTrustedProxies, broadTrustedProxyEntries, parseWebuiPublicUrl, webOAuthCallbackUrl } from '@craft-agent/server-core/webui'
import type { WebuiHandler } from '@craft-agent/server-core/webui'
import { getCredentialManager } from '@craft-agent/shared/credentials'
import { getWorkspaces, loadStoredConfig, saveConfig, takeCraftServerSecretsFromEnv } from '@craft-agent/shared/config'
import { nativeCodexProfileDir } from '@craft-agent/shared/agent/codex'
import { CONFIG_DIR } from '@craft-agent/shared/config/paths'
import { createMessagingBootstrap, type MessagingBootstrapHandle } from '@craft-agent/messaging-gateway'

// --generate-token: print a crypto-random token and exit
if (process.argv.includes('--generate-token')) {
  console.log(generateServerToken())
  process.exit(0)
}
import { parseAllowedOrigins, type WsRpcTlsOptions } from '@craft-agent/server-core/transport'
import { registerCoreRpcHandlers, registerUnsupportedUpdateHandlers, cleanupRpcClientResources } from '@craft-agent/server-core/handlers/rpc'
import { SessionManager, setSessionPlatform, setSessionRuntimeHooks } from '@craft-agent/server-core/sessions'
import { initModelRefreshService, setFetcherPlatform } from '@craft-agent/server-core/model-fetchers'
import { setSearchPlatform, setImageProcessor } from '@craft-agent/server-core/services'
import type { HandlerDeps } from '@craft-agent/server-core/handlers'

// Take the secrets out of process.env before anything can start a subprocess: agents run shell
// commands, and every process the server starts would otherwise inherit them.
const serverSecrets = takeCraftServerSecretsFromEnv()

process.env.CRAFT_IS_PACKAGED ??= 'false'

// Prevent unhandled rejections from crashing the server.
// SDK subprocess abort can reject promises that propagate up unhandled;
// Bun (unlike Node) terminates the process on unhandled rejections by default.
process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason)
  console.error(`[server] Unhandled rejection (caught, not crashing): ${msg}`)
})

if (process.env.CRAFT_DEBUG === 'true' || process.env.CRAFT_DEBUG === '1') {
  enableDebug()
}

function parseOptionalBooleanEnv(name: string, value: string | undefined): boolean | undefined {
  if (value == null || value.trim() === '') return undefined

  const normalized = value.trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false

  console.error(`Invalid ${name}: expected one of true/false/1/0/yes/no/on/off.`)
  process.exit(1)
}

function parseOptionalWebSocketUrl(name: string, value: string | undefined): string | undefined {
  if (value == null || value.trim() === '') return undefined

  try {
    const url = new URL(value)
    if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
      throw new Error('must use ws:// or wss://')
    }
    return value
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`Invalid ${name}: ${message}`)
    process.exit(1)
  }
}

function parseWebuiPublicUrlEnv(name: string, value: string | undefined): string | undefined {
  try {
    return parseWebuiPublicUrl(value)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`Invalid ${name}: ${message}`)
    process.exit(1)
  }
}

function parseOriginListEnv(name: string, value: string | undefined): string[] {
  try {
    return parseAllowedOrigins(value)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`Invalid ${name}: ${message}`)
    process.exit(1)
  }
}

function parseTrustedProxiesEnv(name: string, value: string | undefined): string[] {
  try {
    const entries = [...parseTrustedProxies(value).entries]
    const broad = broadTrustedProxyEntries(entries)
    if (broad.length > 0) {
      console.warn(`[server] ${name} contains very broad ranges (${broad.join(', ')}): almost any client counts as a trusted proxy and can pick its own login rate-limit key via X-Forwarded-For. List only your proxies' addresses.`)
    }
    return entries
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`Invalid ${name}: ${message}`)
    process.exit(1)
  }
}

// In dev (monorepo), bundled assets root is the repo root (4 levels up from this file).
// In packaged mode, use CRAFT_BUNDLED_ASSETS_ROOT env or cwd.
const bundledAssetsRoot = process.env.CRAFT_BUNDLED_ASSETS_ROOT
  ?? join(import.meta.dir, '..', '..', '..', '..')

// Headless startup never runs Electron's validator initialization. Prefer
// packaged resources when present; source deployments ship the parser in shared.
const powerShellValidatorRoot = [
  process.env.CRAFT_RESOURCES_PATH,
  join(bundledAssetsRoot, 'resources'),
  join(import.meta.dir, '..', '..', 'shared', 'src', 'agent'),
].find((dir): dir is string => Boolean(dir && existsSync(join(dir, 'powershell-parser.ps1'))))
if (powerShellValidatorRoot) {
  setPowerShellValidatorRoot(powerShellValidatorRoot)
  console.log('[server] PowerShell validator initialized')
} else {
  console.warn('[server] PowerShell parser resource missing; tool validation may reject PowerShell commands')
}

// Codex/Pi sessions build their session-tool schemas with Zod 4's z.toJSONSchema. A stale nested
// node_modules/zod (Zod 3) makes every such session fail at start, so say so once, loudly, at boot.
// Warn rather than exit: Claude-backed sessions do not need it.
try {
  assertSessionToolsZodSupport()
} catch (err) {
  console.error(`[server] ${err instanceof Error ? err.message : String(err)}`)
}

// TLS configuration — when cert + key paths are provided, server listens on wss://
let tls: WsRpcTlsOptions | undefined
const tlsCertPath = process.env.CRAFT_RPC_TLS_CERT
const tlsKeyPath = process.env.CRAFT_RPC_TLS_KEY
if (tlsCertPath || tlsKeyPath) {
  if (!tlsCertPath || !tlsKeyPath) {
    console.error('TLS requires both CRAFT_RPC_TLS_CERT and CRAFT_RPC_TLS_KEY.')
    process.exit(1)
  }
  tls = {
    cert: readFileSync(tlsCertPath),
    key: readFileSync(tlsKeyPath),
    ...(process.env.CRAFT_RPC_TLS_CA ? { ca: readFileSync(process.env.CRAFT_RPC_TLS_CA) } : {}),
  }
}

// Web UI configuration
const webuiDir = process.env.CRAFT_WEBUI_DIR || undefined
const webuiEnabled = webuiDir && existsSync(webuiDir)
const webuiSecureCookies = parseOptionalBooleanEnv('CRAFT_WEBUI_SECURE_COOKIE', process.env.CRAFT_WEBUI_SECURE_COOKIE)
const webuiWsUrl = parseOptionalWebSocketUrl('CRAFT_WEBUI_WS_URL', process.env.CRAFT_WEBUI_WS_URL)
const webuiAllowedOrigins = parseOriginListEnv('CRAFT_WEBUI_ALLOWED_ORIGINS', process.env.CRAFT_WEBUI_ALLOWED_ORIGINS)
const webuiPublicUrl = parseWebuiPublicUrlEnv('CRAFT_WEBUI_PUBLIC_URL', process.env.CRAFT_WEBUI_PUBLIC_URL)
// Source OAuth redirect URI for Web UI sign-ins: from configuration only, never request headers
const webuiOAuthCallbackUrl = webuiEnabled && webuiPublicUrl ? webOAuthCallbackUrl(webuiPublicUrl) : undefined
const webuiTrustedProxies = parseTrustedProxiesEnv('CRAFT_WEBUI_TRUSTED_PROXIES', process.env.CRAFT_WEBUI_TRUSTED_PROXIES)
const serverToken = serverSecrets.CRAFT_SERVER_TOKEN
const webuiPassword = serverSecrets.CRAFT_WEBUI_PASSWORD
// Session cookies are signed with their own key, never the RPC bearer token itself.
const webuiSessionSecret = serverToken
  ? deriveWebuiSessionSecret(serverToken, serverSecrets.CRAFT_WEBUI_SESSION_SECRET)
  : undefined

// ---------------------------------------------------------------------------
// Create WebUI handler early so it can be embedded in the WsRpcServer.
// The handler is a pure function — it doesn't need the session manager yet
// because health checks are injected lazily via getHealthCheck().
// ---------------------------------------------------------------------------

let webuiHandler: WebuiHandler | null = null
let webuiNodeHandler: ReturnType<typeof nodeHttpAdapter> | undefined

// Health check is injected lazily — the session manager isn't ready until
// after bootstrap completes, but the handler captures the closure.
let healthCheckFn: (() => { status: string }) | null = null

if (webuiEnabled && serverToken && webuiSessionSecret) {
  if (!webuiPassword) {
    console.warn('[server] CRAFT_WEBUI_PASSWORD is not set; the Web UI login accepts the server token. Set a separate password.')
  }
  const rpcPort = parseInt(process.env.CRAFT_RPC_PORT ?? '9100', 10)
  const rpcProtocol = tls ? 'wss' as const : 'ws' as const

  webuiHandler = createWebuiHandler({
    webuiDir: webuiDir!,
    secret: webuiSessionSecret,
    password: webuiPassword ?? serverToken,
    secureCookies: webuiSecureCookies,
    publicWsUrl: webuiWsUrl,
    wsProtocol: rpcProtocol,
    // WebUI is served on the same port as WS — wsPort matches the RPC port
    wsPort: rpcPort,
    getHealthCheck: () => healthCheckFn?.() ?? { status: 'starting' },
    logger: { info: console.log, warn: console.warn, error: console.error } as any,
    // Login rate limiting is per socket peer; behind these proxies, per X-Forwarded-For client.
    trustedProxies: webuiTrustedProxies,
    oauthCallbackUrl: webuiOAuthCallbackUrl,
  })

  webuiNodeHandler = nodeHttpAdapter(webuiHandler.fetch)
  if (webuiTrustedProxies.length > 0) {
    console.log(`[server] Web UI login rate limiting uses X-Forwarded-For from trusted proxies: ${webuiTrustedProxies.join(', ')}`)
  }
  if (webuiOAuthCallbackUrl) {
    console.log(`[server] Web UI source sign-in redirect URI (register it in each OAuth app): ${webuiOAuthCallbackUrl}`)
  } else {
    console.warn('[server] CRAFT_WEBUI_PUBLIC_URL is not set; source sign-in from the Web UI is refused until it is.')
  }
}

// Resolve WhatsApp worker paths up-front so the helper + Docker env stay in sync.
// The worker is a Node subprocess — Bun cannot run it directly — so we must
// pass an explicit `nodeBin` (Electron defaults nodeBin to process.execPath
// which is correct there but wrong under Bun).
const waWorkerEntry = process.env.CRAFT_MESSAGING_WA_WORKER
  ?? join(bundledAssetsRoot, 'packages', 'messaging-whatsapp-worker', 'dist', 'worker.cjs')
const waNodeBin = process.env.CRAFT_MESSAGING_NODE_BIN ?? 'node'

// Built inside createHandlerDeps (needs sessionManager), populated with the WS
// publisher after bootstrapServer resolves.
let messagingHandle: MessagingBootstrapHandle | null = null

const instance = await (async () => {
  try {
    return await bootstrapServer<SessionManager, HandlerDeps>({
      bundledAssetsRoot,
      serverVersion: process.env.CRAFT_VERSION ?? packageVersion,
      tls,
      serverToken,
      // When web UI is enabled, accept JWT session cookies on WebSocket upgrade — only from the
      // Web UI's own origin or CRAFT_WEBUI_ALLOWED_ORIGINS (the transport checks Origin).
      validateSessionCookie: webuiEnabled && webuiSessionSecret
        ? async (cookieHeader) => {
            const session = await validateSession(cookieHeader, webuiSessionSecret)
            return session !== null
          }
        : undefined,
      allowedOrigins: webuiAllowedOrigins,
      // Embed the WebUI HTTP handler on the WS server's port
      httpHandler: webuiNodeHandler,
      applyPlatformToSubsystems: (platform) => {
        setFetcherPlatform(platform)
        setSessionPlatform(platform)
        setSessionRuntimeHooks({
          updateBadgeCount: () => {},
          captureException: (error) => {
            const err = error instanceof Error ? error : new Error(String(error))
            platform.captureError?.(err)
          },
        })
        setSearchPlatform(platform)
        setImageProcessor(platform.imageProcessor)
      },
      initModelRefreshService: () => initModelRefreshService(async (slug: string) => {
        const manager = getCredentialManager()
        const [apiKey, oauth] = await Promise.all([
          manager.getLlmApiKey(slug).catch(() => null),
          manager.getLlmOAuth(slug).catch(() => null),
        ])
        return {
          apiKey: apiKey ?? undefined,
          oauthAccessToken: oauth?.accessToken,
          oauthRefreshToken: oauth?.refreshToken,
          oauthIdToken: oauth?.idToken,
        }
      }),
      createSessionManager: () => new SessionManager(),
      bindRpcServer: (sm, server) => sm.setRpcServer(server),
      createHandlerDeps: ({ sessionManager, platform, oauthFlowStore }) => {
        messagingHandle = createMessagingBootstrap({
          sessionManager,
          credentialManager: getCredentialManager(),
          getMessagingDir: (wsId: string) =>
            join(CONFIG_DIR, 'workspaces', wsId, 'messaging'),
          // Headless has no legacy messaging dir — workspaces start clean.
          whatsapp: {
            workerEntry: waWorkerEntry,
            nodeBin: waNodeBin,
            pairingMode: 'qr',
          },
        })
        return {
          sessionManager,
          platform,
          oauthFlowStore,
          messagingRegistry: messagingHandle.registry,
          webOAuthCallbackUrl: webuiOAuthCallbackUrl,
        }
      },
      // No desktop updater here: update RPCs report updatesSupported:false, reason 'web'.
      registerAllRpcHandlers: (server, deps, serverCtx) => {
        registerCoreRpcHandlers(server, deps, serverCtx)
        registerUnsupportedUpdateHandlers(server)
      },
      setSessionEventSink: (sessionManager, sink) => {
        if (!messagingHandle) {
          // createHandlerDeps always runs before setSessionEventSink, but be
          // defensive in case bootstrapServer's ordering ever changes.
          sessionManager.setEventSink(sink)
          return
        }
        sessionManager.setEventSink(messagingHandle.wrapSink(sink))
      },
      initializeSessionManager: async (sessionManager) => {
        await sessionManager.initialize()
      },
      cleanupSessionManager: async (sessionManager) => {
        try {
          await sessionManager.flushAllSessions()
        } finally {
          sessionManager.cleanup()
        }
      },
      cleanupClientResources: cleanupRpcClientResources,
    })
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
})()

// ---------------------------------------------------------------------------
// Messaging post-bootstrap: bind the WS publisher and initialize local
// workspaces. Remote-owned workspaces are skipped because their messaging
// runs on the remote server.
// ---------------------------------------------------------------------------
// CRAFT_DISABLE_MESSAGING lets a dev/test server share a config dir with a live app
// without both processes fighting over the same Telegram/WhatsApp connections (409s).
const messagingDisabled = process.env.CRAFT_DISABLE_MESSAGING === 'true' || process.env.CRAFT_DISABLE_MESSAGING === '1'
if (messagingHandle !== null && !messagingDisabled) {
  const handle: MessagingBootstrapHandle = messagingHandle
  handle.setPublisher(instance.wsServer.push.bind(instance.wsServer))
  try {
    const localWorkspaceIds = getWorkspaces()
      .filter((ws) => !ws.remoteServer)
      .map((ws) => ws.id)
    await handle.initializeWorkspaces(localWorkspaceIds)
  } catch (error) {
    console.error('[messaging] Workspace initialization failed:', error)
  }
} else if (messagingDisabled) {
  console.log('[messaging] Disabled via CRAFT_DISABLE_MESSAGING — skipping workspace messaging init')
}

// Wire up the lazy health check now that the session manager is ready
if (webuiHandler) {
  const { getHealthCheck } = await import('@craft-agent/server-core/handlers/rpc/server')
  const depsLike = { sessionManager: instance.sessionManager } as any
  healthCheckFn = () => getHealthCheck(depsLike)

  // Wire up OAuth callback deps so /api/oauth/callback works
  const { getSourceCredentialManager, loadWorkspaceSources } = await import('@craft-agent/shared/sources')
  const { getWorkspaceByNameOrId } = await import('@craft-agent/shared/config')
  const { pushTyped } = await import('@craft-agent/server-core/transport')
  const { RPC_CHANNELS } = await import('@craft-agent/shared/protocol')

  webuiHandler.setOAuthCallbackDeps({
    flowStore: instance.oauthFlowStore,
    credManager: getSourceCredentialManager(),
    sessionManager: instance.sessionManager,
    pushSourcesChanged: (workspaceId: string) => {
      const ws = getWorkspaceByNameOrId(workspaceId)
      const sources = ws ? loadWorkspaceSources(ws.rootPath) : []
      pushTyped(instance.wsServer, RPC_CHANNELS.sources.CHANGED, { to: 'workspace', workspaceId }, workspaceId, sources)
    },
  })
}

// Start HTTP health endpoint if CRAFT_HEALTH_PORT is set
const healthPort = parseInt(process.env.CRAFT_HEALTH_PORT ?? '0', 10)
const healthServer = await startHealthHttpServer({
  port: healthPort,
  deps: { sessionManager: instance.sessionManager },
  wsServer: instance.wsServer,
  platform: instance.platform,
})

console.log(`CRAFT_SERVER_URL=${instance.protocol}://${instance.host}:${instance.port}`)
// A managed service can supply the token via a private file without journaling it.
if (process.env.CRAFT_PRINT_SERVER_TOKEN !== '0') {
  console.log(`CRAFT_SERVER_TOKEN=${instance.token}`)
}
if (webuiHandler) {
  console.log(`CRAFT_WEBUI_URL=${formatWebuiUrl(instance.protocol, instance.host, instance.port)}`)
}

// Block binding to a non-localhost address without TLS — tokens would be sent in cleartext.
// Override with --allow-insecure-bind for explicitly trusted networks.
const isLocalBind = instance.host === '127.0.0.1' || instance.host === 'localhost' || instance.host === '::1'
if (!isLocalBind && instance.protocol === 'ws') {
  if (process.argv.includes('--allow-insecure-bind')) {
    console.warn(
      '\n⚠️  WARNING: Server is listening on a network address without TLS.\n' +
      '   Authentication tokens will be sent in cleartext.\n' +
      '   Set CRAFT_RPC_TLS_CERT and CRAFT_RPC_TLS_KEY to enable wss://.\n'
    )
  } else {
    console.error(
      '\n❌  Refusing to bind to a network address without TLS.\n' +
      '   Authentication tokens would be sent in cleartext.\n\n' +
      '   Options:\n' +
      '     1. Set CRAFT_RPC_TLS_CERT and CRAFT_RPC_TLS_KEY to enable wss://\n' +
      '     2. Pass --allow-insecure-bind to override (NOT recommended for production)\n'
    )
    await instance.stop()
    process.exit(1)
  }
}

const shutdown = async () => {
  webuiHandler?.dispose()
  healthServer?.stop()
  if (messagingHandle) {
    try {
      await messagingHandle.dispose()
    } catch (error) {
      console.error('[messaging] dispose failed:', error)
    }
  }
  await instance.stop()
  process.exit(0)
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
