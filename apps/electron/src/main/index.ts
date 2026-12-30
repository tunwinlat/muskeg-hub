// Must run before imports that initialize Electron, loggers, or profile storage.
import './check-recovery-profile'

import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeImage, nativeTheme, session as electronSession, shell } from 'electron'
import { lstatSync } from 'fs'
import { applyAppIdentity, lstatPathKind, getDeepLinkSchemesToRegister, releaseOwnedLegacySchemes, findDeepLinkArg } from './app-identity'
import { getAppDeepLinkSchemes, getPrimaryDeepLinkScheme, PRODUCT_NAME } from '@craft-agent/shared/branding'

// App identity, at module top level and before anything touches userData (Sentry, the
// single-instance lock below): setName -> setPath('userData') -> Windows AppUserModelID.
// Installs from before the rebrand keep using '<appData>/Craft Agents' in place.
const userDataDecision = applyAppIdentity(app, {
  env: process.env,
  platform: process.platform,
  lstat: lstatPathKind(lstatSync),
})
import { createHash, randomUUID } from 'crypto'
import { hostname, homedir } from 'os'
import * as Sentry from '@sentry/electron/main'
import { redactSensitiveHeadersInPlace, redactSensitiveKeysInPlace } from '@craft-agent/shared/utils'

// Initialize Sentry error tracking as early as possible after app import.
// Only enabled in production (packaged) builds to avoid noise during development.
// DSN is baked in at build time via esbuild --define (same pattern as OAuth secrets).
//
// NOTE: Source map upload is intentionally disabled. Stack traces in Sentry will show
// bundled/minified code. To enable source map upload in the future:
//   1. Add SENTRY_AUTH_TOKEN, SENTRY_ORG, SENTRY_PROJECT to CI secrets
//   2. Re-enable the @sentry/vite-plugin in vite.config.ts (handles renderer maps)
//   3. Add @sentry/esbuild-plugin to scripts/electron-build-main.ts (handles main process maps)
Sentry.init({
  dsn: process.env.SENTRY_ELECTRON_INGEST_URL,
  environment: app.isPackaged ? 'production' : 'development',
  release: app.getVersion(),
  // Enabled whenever the ingest URL is available — works in both production (baked via CI)
  // and development (injected via .env / 1Password). Filter by environment in Sentry dashboard.
  enabled: !!process.env.SENTRY_ELECTRON_INGEST_URL,

  // Scrub sensitive data before sending to Sentry.
  // Shared logic in @craft-agent/shared/utils redaction.ts (also used by the
  // renderer hook and the Pages action audit log) — keep semantics there.
  beforeSend(event) {
    // Scrub request headers (authorization, cookies)
    if (event.request?.headers) {
      redactSensitiveHeadersInPlace(event.request.headers)
    }

    // Scrub breadcrumb data that may contain sensitive values
    if (event.breadcrumbs) {
      for (const breadcrumb of event.breadcrumbs) {
        if (breadcrumb.data) {
          redactSensitiveKeysInPlace(breadcrumb.data)
        }
      }
    }

    return event
  },
})

// Initialize i18n for main process (menus, dialogs, etc.)
//
// The main-process i18n instance has no detection plugin (no localStorage in Node)
// — it always starts at `fallbackLng: 'en'`. We hydrate it here from the persisted
// `uiLanguage` preference, which is maintained by the `i18n:changeLanguage` IPC
// handler whenever the user changes Appearance → Language. Without this, the
// renderer would restore its language from localStorage on every restart while
// the main process silently stayed at English — breaking session title language,
// the system prompt's "Preferred language" line, and the native menu.
import { setupI18n, i18n, SUPPORTED_LANGUAGE_CODES, type LanguageCode } from '@craft-agent/shared/i18n'
import { getPersistedUiLanguage, setPersistedUiLanguage } from '@craft-agent/shared/config'
import { CONFIG_DIR } from '@craft-agent/shared/config/paths'
import { registerDefaultZoomIpc } from './zoom'
import { createTrustedIpc } from './trusted-ipc'
import { isEmbeddedServerLoopback, resolveEmbeddedServerTls } from './embedded-server-tls'
import { registerServerSettingsIpc } from './handlers/server-settings'
import { isRendererAppUrl } from './renderer-url'
setupI18n()
const persistedUiLanguage = getPersistedUiLanguage()
if (persistedUiLanguage) {
  void i18n.changeLanguage(persistedUiLanguage)
}
// Note: deferred startup log lives below where mainLog is available (after log.initialize()).

// Set anonymous machine ID for Sentry user tracking (no PII — just a hash).
// Uses hostname + homedir to produce a stable per-machine identifier.
const machineId = createHash('sha256').update(hostname() + homedir()).digest('hex').slice(0, 16)
Sentry.setUser({ id: machineId })

import { join, delimiter } from 'path'
import { existsSync } from 'fs'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { SessionManager, setSessionPlatform, setSessionRuntimeHooks } from '@craft-agent/server-core/sessions'
import { PageThumbnailer } from './page-thumbnailer'
import { registerAllRpcHandlers } from './handlers/index'
import { registerCoreRpcHandlers, registerUnsupportedUpdateHandlers, cleanupRpcClientResources } from '@craft-agent/server-core/handlers/rpc'
import type { PlatformServices } from '../runtime/platform'
import { createElectronPlatform } from './platform'
import type { HandlerDeps } from './handlers/handler-deps'
import { bootstrapServer, releaseServerLock } from '@craft-agent/server-core/bootstrap'
import { createMessagingBootstrap, type MessagingBootstrapHandle } from '@craft-agent/messaging-gateway'
import { getCredentialManager } from '@craft-agent/shared/credentials'
import { initModelRefreshService, getModelRefreshService, setFetcherPlatform } from '@craft-agent/server-core/model-fetchers'
import { setSearchPlatform, setImageProcessor } from '@craft-agent/server-core/services'
import { createApplicationMenu } from './menu'
import { runLinuxSandboxPreflight } from './linux-sandbox-main'
import { WindowManager } from './window-manager'
import { loadWindowState, saveWindowState } from './window-state'
import { getWorkspaces, getWorkspaceByNameOrId, loadStoredConfig, addWorkspace, saveConfig } from '@craft-agent/shared/config'
import { getDefaultWorkspacesDir } from '@craft-agent/shared/workspaces'
import { initializeDocs } from '@craft-agent/shared/docs'
import { initializeReleaseNotes } from '@craft-agent/shared/release-notes'
import { ensureDefaultPermissions } from '@craft-agent/shared/agent/permissions-config'
import { ensureToolIcons, ensurePresetThemes } from '@craft-agent/shared/config'
import { setBundledAssetsRoot } from '@craft-agent/shared/utils'
import { initializeBackendHostRuntime } from '@craft-agent/shared/agent/backend'
import { setPowerShellValidatorRoot } from '@craft-agent/shared/agent'
import { handleDeepLink } from './deep-link'
import { initCrafty, type CraftyController } from './crafty'
import { BrowserPaneManager } from './browser-pane-manager'
import { RemoteBrowserAuthorization } from './remote-browser-authorization'
import { initRendererTransport, type RendererTransportManager } from './renderer-transport'
import { acceptsChromiumCertificate, electronFingerprint } from './remote-tls/cert-trust'
import { installRemoteTls } from './remote-tls/electron'
import { OAuthFlowStore } from '@craft-agent/shared/auth'
import log, { isDebugMode, mainLog, getLogFilePath, getMessagingGatewayLogFilePath, messagingGatewayLog, autoUpdateLog } from './logger'
import { installAppSessionPermissions } from './session-permissions'
import { setPerfEnabled, enableDebug } from '@craft-agent/shared/utils'
import { registerPiModelResolver } from '@craft-agent/shared/config'
import { getPiModelsForAuthProvider, getAllPiModels } from '@craft-agent/shared/config'
import { initNotificationService, initBadgeIcon, initInstanceBadge, updateBadgeCount } from './notifications'
import { scheduleUpdateChecks, setAutoUpdateEventSink, isUpdating, setBeforeUpdateQuitHook, setBeforeUpdateInstallHook, setInstallQuitFailedHook } from './auto-update'
import type { EventSink } from '@craft-agent/server-core/transport'
import { validateGitBashPath, checkVCRedistInstalled } from '@craft-agent/server-core/services'

// Initialize electron-log for renderer process support
log.initialize()
mainLog.info('[identity] userData folder', { source: userDataDecision.source, dir: app.getPath('userData') })

// Diagnostic: report main-process i18n hydration result. We log here (not inline
// at the hydration site above) because mainLog is only available after this point.
mainLog.info('[i18n] startup hydration', {
  persistedUiLanguage: persistedUiLanguage ?? null,
  resolvedLanguageAfterHydration: i18n.resolvedLanguage ?? null,
})

// Enable debug/perf in dev mode (running from source)
if (isDebugMode) {
  process.env.CRAFT_DEBUG = '1'
  enableDebug()
  setPerfEnabled(true)
}

// Bundle CLI tools: resolve platform-specific uv binary and wrapper scripts.
// These are available to all agent Bash sessions via CRAFT_UV, CRAFT_SCRIPTS env vars
// and PATH prepend. uv auto-downloads Python 3.12 on first use (~5s, then cached).
{
  // In packaged app: resources are at process.resourcesPath/app/resources/
  // In dev: resources are at __dirname/../resources/ (sibling of dist/)
  const resourcesBase = app.isPackaged
    ? join(process.resourcesPath, 'app')
    : join(__dirname, '..')
  const platformKey = `${process.platform}-${process.arch}`
  const uvPlatformDir = join(resourcesBase, 'resources', 'bin', platformKey)
  const uvBinary = join(uvPlatformDir, process.platform === 'win32' ? 'uv.exe' : 'uv')
  const binDir = join(resourcesBase, 'resources', 'bin')
  const scriptsDir = join(resourcesBase, 'resources', 'scripts')

  const bundledUvExists = existsSync(uvBinary)
  const fallbackUv = bundledUvExists ? null : 'uv'

  // Runtime resolver hints for shared session tools
  process.env.CRAFT_IS_PACKAGED = app.isPackaged ? '1' : '0'
  process.env.CRAFT_RESOURCES_BASE = resourcesBase
  process.env.CRAFT_APP_ROOT = app.isPackaged ? app.getAppPath() : process.cwd()

  process.env.CRAFT_UV = bundledUvExists ? uvBinary : (fallbackUv ?? uvBinary)

  // Bun runtime (packaged builds should prefer bundled runtime over PATH)
  const bunBinary = join(resourcesBase, 'vendor', 'bun', process.platform === 'win32' ? 'bun.exe' : 'bun')
  if (existsSync(bunBinary)) {
    process.env.CRAFT_BUN = bunBinary
  }

  process.env.CRAFT_SCRIPTS = scriptsDir
  process.env.CRAFT_COMMANDS_ENTRY = app.isPackaged
    ? join(app.getAppPath(), 'packages', 'craft-agents-commands', 'src', 'main.ts')
    : join(process.cwd(), 'packages', 'craft-agents-commands', 'src', 'main.ts')
  process.env.CRAFT_CLI_ENTRY = app.isPackaged
    ? join(app.getAppPath(), 'packages', 'craft-cli', 'src', 'cli.ts')
    : join(process.cwd(), 'packages', 'craft-cli', 'src', 'cli.ts')
  process.env.CRAFT_COMMANDS_DOC_PATH = app.isPackaged
    ? join(resourcesBase, 'resources', 'docs', 'muskeg-cli.md')
    : join(process.cwd(), 'apps', 'electron', 'resources', 'docs', 'muskeg-cli.md')
  process.env.CRAFT_CLI_DOC_PATH = process.env.CRAFT_COMMANDS_DOC_PATH
  process.env.CRAFT_AGENT_VERSION = app.getVersion()
  // Prepend both generic wrappers dir and platform uv dir:
  // - binDir exposes wrapper commands (pdf-tool, docx-tool, ...)
  // - uvPlatformDir exposes raw `uv` for direct shell usage / debugging
  process.env.PATH = `${binDir}${delimiter}${uvPlatformDir}${delimiter}${process.env.PATH}`

  if (!bundledUvExists) {
    mainLog.warn('Bundled uv binary missing, CLI document tools may fail unless uv is available on PATH.', {
      expectedUvPath: uvBinary,
      usingCraftUv: process.env.CRAFT_UV,
    })
  }

  if (isDebugMode) {
    mainLog.info('CLI tools configured:', { uvBinary: process.env.CRAFT_UV, binDir, scriptsDir, bundledUvExists })
  }
}

// Register Pi model resolver so llm-connections.ts can resolve Pi models
// without importing @earendil-works/pi-ai (which breaks the Vite renderer build)
registerPiModelResolver((piAuthProvider) =>
  piAuthProvider ? getPiModelsForAuthProvider(piAuthProvider) : getAllPiModels()
)

// Custom URL scheme for deeplinks: muskeghub://. The legacy craftagents:// is parsed but never
// registered (it belongs to upstream Craft Agents).
// Multi-instance dev: CRAFT_DEEPLINK_SCHEME (muskeghub1, muskeghub2, ...) replaces it.
const DEEPLINK_SCHEMES_TO_REGISTER = getDeepLinkSchemesToRegister(process.env.CRAFT_DEEPLINK_SCHEME)
const DEEPLINK_SCHEME = getPrimaryDeepLinkScheme(process.env.CRAFT_DEEPLINK_SCHEME)
if (process.env.CRAFT_DEEPLINK_SCHEME?.trim() && DEEPLINK_SCHEMES_TO_REGISTER.length === 0) {
  mainLog.warn('Ignoring invalid or reserved CRAFT_DEEPLINK_SCHEME; no deep-link scheme registered')
}

let windowManager: WindowManager | null = null
let sessionManager: SessionManager | null = null
let browserPaneManager: BrowserPaneManager | null = null
let oauthFlowStore: OAuthFlowStore | null = null
let moduleSink: EventSink | null = null
let moduleClientResolver: ((webContentsId: number) => string | undefined) | null = null
let craftyController: CraftyController | null = null
// Transport hosts for the sandboxed renderers (one per window), and the embedded server's address
// they connect to. The hosts' init and state messages carry no token: renderers only get the host's IPC.
let rendererTransport: RendererTransportManager | null = null
let localServerAccess: { port: number; token: string } | null = null

// Messaging gateway: the bootstrap handle is created once sessionManager is
// available (inside createHandlerDeps) and populated with the WS publisher
// after bootstrapServer resolves. Both hosts (Electron + standalone) wire
// through createMessagingBootstrap — do not construct MessagingGatewayRegistry
// directly.
let messagingHandle: MessagingBootstrapHandle | null = null

// Store pending deep link if app not ready yet (cold start)
let pendingDeepLink: string | null = null

// App name and userData were set at the top of this module (applyAppIdentity).
// Multi-instance dev: CRAFT_APP_NAME env var (e.g., "Muskeg Hub [1]") overrides the name.

// Register as default protocol client for muskeghub:// URLs.
// This must be done before app.whenReady() on some platforms.
{
  const devArgs: [string, string[]] | undefined =
    process.defaultApp && process.argv.length >= 2 ? [process.execPath, [process.argv[1]!]] : undefined
  if (!process.defaultApp || devArgs) {
    for (const scheme of DEEPLINK_SCHEMES_TO_REGISTER) {
      if (devArgs) {
        // Development mode: need to pass the app path
        app.setAsDefaultProtocolClient(scheme, ...devArgs)
      } else {
        // Production mode
        app.setAsDefaultProtocolClient(scheme)
      }
    }
    // 1.0.0/1.0.1 also claimed craftagents:// at every launch. Give it back if we still own it,
    // so an upstream Craft Agents install gets its links again. Never touches another app's claim.
    for (const { scheme, outcome } of releaseOwnedLegacySchemes(app, { platform: process.platform, devArgs })) {
      if (outcome === 'released') mainLog.info(`Released legacy deep-link scheme ${scheme}://`)
      else if (outcome !== 'not-owned') mainLog.warn(`Could not release legacy deep-link scheme ${scheme}:// (${outcome})`)
    }
  }
}

// Apply network proxy settings early (Node-level only — Electron sessions require app.whenReady)
import { applyConfiguredProxySettings } from './network-proxy'
void applyConfiguredProxySettings()

// Main-process TLS (wss:// from the windows' transport hosts, fetches) should trust the OS's
// certificate authorities like Chromium does. Feature-detected; logs and carries on if unavailable.
import { mergeSystemCertificates } from './system-ca'
mergeSystemCertificates(undefined, mainLog)

// Remote server TLS: system proxy, and certificate pinning for a self-signed or private-CA server
// (see remote-tls/). The thin client's WebSocket runs in this process through Node `ws`.
const remoteTls = installRemoteTls()

// Requests that Chromium itself makes to the configured CRAFT_SERVER_URL (not the WebSocket) get
// the same rule: an untrusted certificate is accepted only if its SHA-256 fingerprint is the one
// the user pinned for that host and port. Verification is never switched off for any origin.
if (process.env.CRAFT_SERVER_URL) {
  const configuredServerUrl = process.env.CRAFT_SERVER_URL
  app.on('certificate-error', (event, _webContents, url, _error, certificate, callback) => {
    if (acceptsChromiumCertificate(configuredServerUrl, url, electronFingerprint(certificate.fingerprint), remoteTls.trust)) {
      event.preventDefault()
      callback(true)
      return
    }
    callback(false)
  })
}

// Handle deeplink on macOS (when app is already running)
app.on('open-url', (event, url) => {
  event.preventDefault()
  mainLog.info('Received deeplink:', url)

  if (windowManager) {
    // From the OS: untrusted (any web page can open our scheme)
    handleDeepLink(url, windowManager, moduleSink ?? undefined, moduleClientResolver ?? undefined, undefined, { trusted: false }).catch(err => {
      mainLog.error('Failed to handle deep link:', err)
    })
  } else {
    // App not ready - store for later
    pendingDeepLink = url
  }
})

// Handle deeplink on Windows/Linux (single instance check)
const gotTheLock = app.requestSingleInstanceLock()
if (!gotTheLock) {
  app.quit()
} else {
  app.on('second-instance', (_event, commandLine, _workingDirectory) => {
    // Someone tried to run a second instance, we should focus our window.
    // On Windows/Linux, the deeplink is in commandLine
    const url = findDeepLinkArg(commandLine, getAppDeepLinkSchemes(process.env.CRAFT_DEEPLINK_SCHEME))
    if (url && windowManager) {
      mainLog.info('Received deeplink from second instance:', url)
      // From another process's command line: untrusted
      handleDeepLink(url, windowManager, moduleSink ?? undefined, moduleClientResolver ?? undefined, undefined, { trusted: false }).catch(err => {
        mainLog.error('Failed to handle deep link:', err)
      })
    } else if (windowManager) {
      // No deep link - just focus the first window
      const windows = windowManager.getAllWindows()
      if (windows.length > 0) {
        const win = windows[0].window
        if (win.isMinimized()) win.restore()
        win.focus()
      }
    }
  })
}

// Helper to create initial windows on startup
async function createInitialWindows(): Promise<void> {
  if (!windowManager) return

  // Load saved window state
  const savedState = loadWindowState()
  let workspaces = getWorkspaces()

  // If no workspaces exist, create default "My Workspace" on first run
  if (workspaces.length === 0) {
    // Ensure config file exists (addWorkspace requires it)
    if (!loadStoredConfig()) {
      saveConfig({ workspaces: [], activeWorkspaceId: null, activeSessionId: null })
    }
    const defaultPath = join(getDefaultWorkspacesDir(), 'my-workspace')
    sessionManager?.recoverPendingBranchFiles(defaultPath)
    addWorkspace({ rootPath: defaultPath, name: 'My Workspace' })
    workspaces = getWorkspaces() // Refresh after creation
    mainLog.info('Created default workspace on first run')
  }

  const validWorkspaceIds = workspaces.map(ws => ws.id)

  if (savedState?.windows.length) {
    // Restore windows from saved state
    let restoredCount = 0

    for (const saved of savedState.windows) {
      // Skip invalid workspaces
      if (!validWorkspaceIds.includes(saved.workspaceId)) continue

      // Restore main window with focused mode if it was saved
      mainLog.info(`Restoring window: workspaceId=${saved.workspaceId}, focused=${saved.focused ?? false}, url=${saved.url ?? 'none'}`)
      const win = windowManager.createWindow({
        workspaceId: saved.workspaceId,
        focused: saved.focused,
        restoreUrl: saved.url,
      })
      win.setBounds(saved.bounds)

      restoredCount++
    }

    if (restoredCount > 0) {
      mainLog.info(`Restored ${restoredCount} window(s) from saved state`)
      return
    }
  }

  // Default: open window for first workspace
  windowManager.createWindow({ workspaceId: workspaces[0].id })
  mainLog.info(`Created window for first workspace: ${workspaces[0].name}`)
}

app.whenReady().then(async () => {
  if (!gotTheLock) return
  // Linux AppImage on a host that blocks Chromium's sandbox: ask before anything opens (#89).
  if (!runLinuxSandboxPreflight()) return

  // Export packaged state as env var so logger.ts (and headless Bun) don't need 'electron'
  process.env.CRAFT_IS_PACKAGED = app.isPackaged ? 'true' : 'false'

  // Register bundled assets root so all seeding functions can find their files
  // (docs, permissions, themes, tool-icons resolve via getBundledAssetsDir)
  setBundledAssetsRoot(__dirname)

  // Initialize backend runtime bootstrapping (Codex vendor root, Claude SDK runtime paths).
  initializeBackendHostRuntime({
    hostRuntime: {
      appRootPath: app.isPackaged ? app.getAppPath() : process.cwd(),
      resourcesPath: process.resourcesPath,
      isPackaged: app.isPackaged,
    },
  })

  // Register PowerShell validator root so it can find the bundled parser script
  // (Windows only: validates PowerShell commands in Explore mode using AST analysis)
  setPowerShellValidatorRoot(join(__dirname, 'resources'))

  // Initialize bundled docs
  initializeDocs()

  // Initialize bundled release notes
  initializeReleaseNotes()

  // Ensure default permissions file exists (copies bundled default.json on first run)
  ensureDefaultPermissions()

  // Seed tool icons to ~/.craft-agent/tool-icons/ (copies bundled SVGs on first run)
  ensureToolIcons()

  // Seed preset themes to ~/.craft-agent/themes/ (copies bundled theme JSONs on first run)
  ensurePresetThemes()

  // Re-apply proxy settings now that Electron sessions are available
  // (first call before app.whenReady only configured Node-level proxy)
  await applyConfiguredProxySettings()

  // Deny-by-default web permissions for every app window (they all use the default session);
  // blocks navigator.clipboard.readText() from a compromised renderer. See session-permissions.ts.
  installAppSessionPermissions(electronSession.defaultSession, {
    ownsWebContents: (id) => !!windowManager?.getWindowByWebContentsId(id)
      || (craftyController?.isCraftyWebContents(id) ?? false),
    isAppUrl: isRendererAppUrl,
  }, (kind, permission) => {
    mainLog.info(`[permissions] denied ${kind} ${permission}`)
  })

  // Note: electron-updater handles pending updates internally via autoInstallOnAppQuit

  // Application menu is created after windowManager initialization (see below)

  // Set dock icon on macOS (required for dev mode, bundled apps use Info.plist)
  if (process.platform === 'darwin' && app.dock) {
    // In packaged app, resources are at dist/resources/ (same level as __dirname)
    // In dev, resources are at ../resources/ (sibling of dist/)
    const dockIconPath = [
      join(__dirname, 'resources/icon.png'),
      join(__dirname, '../resources/icon.png'),
    ].find(p => existsSync(p))

    if (dockIconPath) {
      app.dock.setIcon(dockIconPath)
      // Initialize badge icon for canvas-based badge overlay
      initBadgeIcon(dockIconPath)
    }

    // Multi-instance dev: show instance number badge on dock icon
    // CRAFT_INSTANCE_NUMBER is set by detect-instance.sh for numbered folders
    const instanceNum = process.env.CRAFT_INSTANCE_NUMBER
    if (instanceNum) {
      const num = parseInt(instanceNum, 10)
      if (!isNaN(num) && num > 0) {
        initInstanceBadge(num)
      }
    }
  }

  try {
    // Initialize window manager
    windowManager = new WindowManager()
    const windows = windowManager
    // Every direct-IPC channel registers through this and refuses callers that aren't the right
    // app window. Windows and the Crafty controller are looked up per message: they come later.
    const ipc = createTrustedIpc({
      ipcMain,
      isMainWindowWebContents: (id) => {
        const win = windowManager?.getWindowByWebContentsId(id)
        return !!win && !win.isDestroyed()
      },
      isCraftyWebContents: (id) => craftyController?.isCraftyWebContents(id) ?? false,
      isAppUrl: (url) => isRendererAppUrl(url),
      log: mainLog,
    })
    registerDefaultZoomIpc(ipc, () => windows.getAllWindows().map(managed => managed.window))

    // Create the application menu (needs windowManager for New Window action)
    createApplicationMenu(windowManager)

    // When CRAFT_SERVER_URL is set, this Electron instance is a thin client —
    // it only creates windows whose preload connects to the remote server.
    // Skip server-side initialization (SessionManager, model refresh, platform injection).
    const isClientOnly = !!process.env.CRAFT_SERVER_URL
    const isHeadless = !!process.env.CRAFT_HEADLESS

    if (isClientOnly) {
      mainLog.info('Client-only mode (server initialization skipped)')
    }

    // Initialize notification service (always — triggered by server push events)
    initNotificationService(windowManager)

    // Initialize browser pane manager (always — even in headless, for deps wiring)
    browserPaneManager = new BrowserPaneManager()
    browserPaneManager.setWindowManager(windowManager)
    browserPaneManager.registerToolbarIpc(ipc)
    const remoteBrowserAuthorization = new RemoteBrowserAuthorization()
    // The sandboxed renderers reach the server (and shell, dialogs, browser panes) only through
    // these per-window transport hosts: the connections and their tokens live in this process.
    rendererTransport = initRendererTransport({
      getWindowManager: () => windowManager,
      getCraftyController: () => craftyController,
      getLocalServer: () => localServerAccess,
      browserPaneManager,
      remoteBrowserAuthorization,
    })

    if (isClientOnly) {
      const { registerRemoteServerOps, createSenderCheck } = await import('./handlers/remote-server-ops')
      const { transferThinResources } = await import('./handlers/thin-resource-transfer')
      const { connectToRemote } = await import('./handlers/workspace')
      const { normalizeRemoteWorkspaceUrl } = await import('@craft-agent/shared/config')
      const configuredUrl = normalizeRemoteWorkspaceUrl(process.env.CRAFT_SERVER_URL)
      const configuredToken = process.env.CRAFT_SERVER_TOKEN ?? ''
      const endpoint = new URL(configuredUrl)
      if (endpoint.protocol === 'ws:' && !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)) throw new Error('Remote server requires TLS')
      const sender = createSenderCheck((id) => {
        const win = windowManager?.getWindowByWebContentsId(id)
        return !!win && !win.isDestroyed()
      }, (url) => isRendererAppUrl(url))
      registerRemoteServerOps(ipc, {
        connectToRemote,
        getWorkspaces: () => [],
        getLocalServerToken: () => null,
        writeClipboardText: (text) => clipboard.writeText(text),
        checkSender: sender,
      }, undefined, (event, ...args) => transferThinResources({
        attachedWorkspace: async (request) => {
          if (!sender(request).ok) return null
          const host = rendererTransport?.getHost(request.sender.id)
          const witness = await host?.attachedWorkspace()
          return sender(request).ok && rendererTransport?.getHost(request.sender.id) === host ? witness ?? null : null
        },
        connect: (workspaceId) => connectToRemote(configuredUrl, configuredToken, workspaceId, { requestTimeout: 120_000 }),
        confirmOverwrite: async (request, target) => {
          const win = windowManager?.getWindowByWebContentsId(request.sender.id)
          if (!win || win.isDestroyed()) return false
          const name = target.name.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, 200)
          const choice = await dialog.showMessageBox(win, {
            type: 'warning', buttons: ['Cancel', 'Overwrite'], defaultId: 0, cancelId: 0,
            message: 'Overwrite resources in the remote workspace?',
            detail: `Workspace: ${name}\nServer: ${endpoint.host}\nExisting resources with matching IDs will be replaced.`,
          })
          return choice.response === 1
        },
      }, event, args[0], args[1], args[2], args[3], args[4], ...args.slice(5)))
    }

    // Linux sandbox status and "revoke Always" for App settings (#117): two fixed channels, no arguments.
    // Registered in thin-client mode too: the preflight ran in this process whatever server it talks to,
    // and the channels need no server.
    {
      const { registerLinuxSandboxOps, createLinuxSandboxSenderCheck } = await import('./handlers/linux-sandbox-ops')
      const { getSandboxStatusForSettings, revokeAlwaysForSettings } = await import('./linux-sandbox-main')
      const { isRendererAppUrl } = await import('./renderer-url')
      registerLinuxSandboxOps(ipc, {
        getStatus: getSandboxStatusForSettings,
        revokeAlways: revokeAlwaysForSettings,
        checkSender: createLinuxSandboxSenderCheck(
          (id) => {
            const win = windowManager?.getWindowByWebContentsId(id)
            return !!win && !win.isDestroyed()
          },
          (url) => isRendererAppUrl(url),
        ),
      })
    }

    // Build real PlatformServices from Electron APIs
    const platform: PlatformServices = createElectronPlatform({
      app,
      nativeImage,
      shell,
      nativeTheme,
      logger: log,
      isDebugMode,
      getLogFilePath,
      captureError: (err) => Sentry.captureException(err),
    })

    if (!isClientOnly) {
      // Restore persisted Git Bash path on Windows (must happen before any SDK subprocess spawn)
      if (process.platform === 'win32') {
        const { getGitBashPath, clearGitBashPath } = await import('@craft-agent/shared/config')
        const gitBashPath = getGitBashPath()
        if (gitBashPath) {
          const validation = await validateGitBashPath(gitBashPath)
          if (validation.valid) {
            process.env.CLAUDE_CODE_GIT_BASH_PATH = validation.path
          } else {
            clearGitBashPath()
            delete process.env.CLAUDE_CODE_GIT_BASH_PATH
            mainLog.warn(`Cleared invalid persisted Git Bash path: ${gitBashPath}`)
          }
        }
      }

      // Check for VC++ Redistributable on Windows (required by onnxruntime / markitdown).
      // Without it, document conversion tools (PDF, PPTX, DOCX, XLSX) crash with DLL errors.
      // Sets env var so renderer can show an actionable toast with install button.
      if (process.platform === 'win32') {
        const vcCheck = checkVCRedistInstalled()
        if (!vcCheck.installed) {
          mainLog.warn('[vcredist]', vcCheck.message)
          process.env.CRAFT_VCREDIST_MISSING = '1'
          if (vcCheck.downloadUrl) {
            process.env.CRAFT_VCREDIST_URL = vcCheck.downloadUrl
          }
        } else if (isDebugMode) {
          mainLog.info('[vcredist]', vcCheck.message)
        }
      }

      // Pre-import power manager (async import needed for applyPlatformToSubsystems)
      const { onSessionStarted, onSessionStopped } = await import('./power-manager')

      // Client ID tracking for Electron IPC bridge (webContentsId → clientId)
      const clientMap = new Map<number, string>()
      const resolveClientId = (wcId: number) => clientMap.get(wcId)

      // Read embedded server config (Server settings page)
      const { getServerConfig, setServerConfig } = await import('@craft-agent/shared/config')
      const embeddedServerConfig = getServerConfig()
      const serverModeEnabled = embeddedServerConfig.enabled && !isClientOnly

      // Derive host/port/token from server config (or env overrides)
      const serverToken = serverModeEnabled && embeddedServerConfig.token
        ? embeddedServerConfig.token
        : randomUUID()
      const hostOverride = process.env.CRAFT_RPC_HOST
      const portOverride = process.env.CRAFT_RPC_PORT ? parseInt(process.env.CRAFT_RPC_PORT, 10) : undefined
      const rpcPort = portOverride ?? (serverModeEnabled ? embeddedServerConfig.port : 0)
      const { host: rpcHost, tls, loopbackTlsFailure } = resolveEmbeddedServerTls(
        hostOverride ?? (serverModeEnabled ? '0.0.0.0' : '127.0.0.1'),
        serverModeEnabled ? embeddedServerConfig : undefined,
      )
      if (loopbackTlsFailure) {
        mainLog.error('[server-mode] TLS failed. Only the loopback listener will start.', loopbackTlsFailure)
      } else if (tls) {
        mainLog.info('[server-mode] TLS enabled')
      }

      if (serverModeEnabled) {
        mainLog.info(`[server-mode] Enabled — binding ${rpcHost}:${rpcPort}${tls ? ' (TLS)' : ''}`)
      }

      // Bootstrap the WS RPC server via shared bootstrap function.
      const instance = await bootstrapServer<SessionManager, HandlerDeps>({
        serverToken,
        rpcHost,
        rpcPort,
        bindBeforeInitialization: true,
        tls,
        bundledAssetsRoot: __dirname,
        serverId: 'local',
        serverVersion: app.getVersion(),
        platformFactory: () => platform,
        applyPlatformToSubsystems: (p) => {
          setFetcherPlatform(p)
          setSessionPlatform(p)
          setSessionRuntimeHooks({
            updateBadgeCount,
            onSessionStarted,
            onSessionStopped,
            captureException: (error, context) => {
              Sentry.captureException(error instanceof Error ? error : new Error(String(error)), {
                tags: {
                  ...(context?.errorSource ? { errorSource: context.errorSource } : {}),
                  ...(context?.sessionId ? { sessionId: context.sessionId } : {}),
                },
              })
            },
          })
          setSearchPlatform(p)
          setImageProcessor(p.imageProcessor)
        },
        createSessionManager: () => {
          const sm = new SessionManager()
          sm.setBrowserPaneManager(browserPaneManager!)
          browserPaneManager!.setSessionPrivacyLookup(id => sm.getSessionPrivacy(id))
          // Page preview posters: offscreen capture is Electron-main-only. On
          // capture, nudge the watcher so the pages:changed push carries the
          // fresh thumbnail pointer to open grids.
          const pageThumbnailer = new PageThumbnailer({
            log: (m) => mainLog.info(m),
            onCaptured: ({ workspaceRootPath, slug }) => {
              sm.notifyConfigFileChange(workspaceRootPath, `pages/${slug}/page.json`)
            },
          })
          sm.setPageThumbnailer((req) => pageThumbnailer.enqueue(req))
          return sm
        },
        bindRpcServer: (sm, server) => sm.setRpcServer(server),
        createHandlerDeps: ({ sessionManager: sm, platform: p, oauthFlowStore: ofs }) => {
          // The messaging handle is built here because it needs sessionManager.
          // The WS publisher is attached after bootstrapServer resolves (via
          // handle.setPublisher) because wsServer isn't available yet.
          messagingHandle = createMessagingBootstrap({
            sessionManager: sm,
            credentialManager: getCredentialManager(),
            getMessagingDir: (wsId: string) =>
              join(CONFIG_DIR, 'workspaces', wsId, 'messaging'),
            getLegacyMessagingDir: (wsId: string) => {
              const ws = getWorkspaces().find((w) => w.id === wsId)
              return ws ? join(ws.rootPath, 'messaging') : undefined
            },
            // Route messaging diagnostics through the dedicated messaging log
            // at ~/.craft-agent/logs/messaging-gateway.log.
            logger: messagingGatewayLog,
            // WhatsApp worker runs under Electron's embedded Node via
            // ELECTRON_RUN_AS_NODE (WhatsAppAdapter defaults nodeBin to
            // process.execPath). In dev we resolve worker.cjs from the
            // monorepo; in packaged builds it's shipped via extraResources
            // (see apps/electron/electron-builder.yml).
            whatsapp: {
              workerEntry: app.isPackaged
                ? join(process.resourcesPath, 'messaging-whatsapp-worker', 'worker.cjs')
                : join(process.cwd(), 'packages', 'messaging-whatsapp-worker', 'dist', 'worker.cjs'),
              pairingMode: 'qr',
            },
          })
          return {
            sessionManager: sm,
            platform: p,
            windowManager: windowManager ?? undefined,
            browserPaneManager: browserPaneManager ?? undefined,
            oauthFlowStore: ofs,
            messagingRegistry: messagingHandle.registry,
            remoteBrowserAuthorization,
            ownsLocalNativeSetupConnection: (windowId: number, clientId: string, workspaceId: string) =>
              windowManager?.getWorkspaceForWindow(windowId) === workspaceId &&
              rendererTransport?.getHost(windowId)?.ownsLocalConnection(clientId) === true,
          }
        },
        // Headless: register only core handlers (no GUI handlers for browser, settings, etc.)
        // GUI: register all handlers (core + GUI)
        registerAllRpcHandlers: isHeadless
          ? (server, deps, serverCtx) => {
              registerCoreRpcHandlers(server, deps, serverCtx)
              // Headless never self-updates; answer update RPCs as unsupported ('web').
              registerUnsupportedUpdateHandlers(server)
            }
          : registerAllRpcHandlers,
        setSessionEventSink: (sm, sink) => sm.setEventSink(sink),
        initializeSessionManager: (sm) => sm.initialize(),
        cleanupSessionManager: (sm) => sm.cleanup(),
        initModelRefreshService: () => initModelRefreshService(async (slug: string) => {
          const { getCredentialManager } = await import('@craft-agent/shared/credentials')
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
        onClientConnected: ({ clientId, webContentsId }) => {
          if (webContentsId != null) clientMap.set(webContentsId, clientId)
        },
        cleanupClientResources: (clientId) => {
          for (const [wcId, cId] of clientMap) {
            if (cId === clientId) { clientMap.delete(wcId); break }
          }
          cleanupRpcClientResources(clientId)
        },
      }).catch((error) => {
        // Bootstrap did not finish, so quit-time cleanup cannot reach its local manager.
        mainLog.error('Failed to initialize embedded server:', error)
        app.exit(1)
        throw error
      })

      // Capture module-level references for before-quit cleanup and deep-link handlers
      sessionManager = instance.sessionManager
      oauthFlowStore = instance.oauthFlowStore
      moduleSink = instance.wsServer.push.bind(instance.wsServer)
      moduleClientResolver = resolveClientId
      // The window transport hosts connect to this server (see renderer-transport/)
      localServerAccess = { port: instance.port, token: instance.token }

      // -----------------------------------------------------------------------
      // Messaging Gateway — attach the WS publisher, init local workspaces,
      // install the fan-out event sink. The handle was created inside
      // createHandlerDeps so the registry could be wired into HandlerDeps.
      // -----------------------------------------------------------------------
      try {
        if (!messagingHandle) {
          throw new Error('Messaging handle was not constructed in createHandlerDeps')
        }

        messagingHandle.setPublisher(instance.wsServer.push.bind(instance.wsServer))

        // Skip remote-owned workspaces — messaging runs on the remote server.
        const localWorkspaceIds = getWorkspaces()
          .filter((ws) => !ws.remoteServer)
          .map((ws) => ws.id)
        await messagingHandle.initializeWorkspaces(localWorkspaceIds)

        // Compose fan-out event sink: RPC push + messaging gateway dispatch.
        // Always install — this lets workspaces enable messaging at runtime
        // without a process restart.
        const baseSink = instance.wsServer.push.bind(instance.wsServer)
        instance.sessionManager.setEventSink(messagingHandle.wrapSink(baseSink))
        if (messagingHandle.registry.size > 0) {
          mainLog.info(`[messaging] Fan-out sink active for ${messagingHandle.registry.size} workspace(s)`)
        }
      } catch (err) {
        mainLog.error('[messaging] Gateway initialization failed:', err)
      }

      // Remove workspace from config (cleanup stale entries)
      ipc.handle('workspace:remove', 'main-window', async (_event, workspaceId: string) => {
        const { removeWorkspace: remove } = await import('@craft-agent/shared/config')
        return remove(workspaceId)
      })

      // Transfer session to another workspace — orchestrated in main process so
      // bundles can be moved directly between owning servers. Every connection is
      // outbound from this process: remote sources/targets are reached over WS,
      // a local target imports in-process on the embedded server — the local
      // machine never needs to accept an inbound connection.
      ipc.handle('session:transferToWorkspace', 'main-window', async (_event, sessionId: string, targetWorkspaceId: string, sessionIndex?: number, sessionCount?: number) => {
        const idx = sessionIndex ?? 0
        const count = sessionCount ?? 1
        const { getWorkspaceByNameOrId } = await import('@craft-agent/shared/config')
        const { connectToRemote } = await import('./handlers/workspace')
        const { CHUNKED_TRANSFER_THRESHOLD, getChunkCount, invokeChunked, prepareChunkedPayload } = await import('./chunked-rpc')

        // The pull side (sessions:export) returns the whole bundle as a single
        // unchunked response frame — up to MAX_BUNDLE_SIZE_BYTES over WAN — so
        // the 30s default request timeout is not enough for transfer clients.
        const TRANSFER_REQUEST_TIMEOUT_MS = 120_000

        const targetWorkspace = getWorkspaceByNameOrId(targetWorkspaceId)
        if (!targetWorkspace) throw new Error(`Workspace ${targetWorkspaceId} not found`)
        if (!sessionManager) throw new Error('Session manager not initialized')

        const sourceWorkspaceLocalId = windowManager?.getWorkspaceForWindow(_event.sender.id)
        if (!sourceWorkspaceLocalId) throw new Error('Unable to resolve source workspace for transfer')

        const sourceWorkspace = getWorkspaceByNameOrId(sourceWorkspaceLocalId)
        if (!sourceWorkspace) throw new Error(`Source workspace ${sourceWorkspaceLocalId} not found`)

        let bundle: any = null

        if (sourceWorkspace.remoteServer) {
          const { url: sourceUrl, token: sourceToken, remoteWorkspaceId: sourceRemoteWorkspaceId } = sourceWorkspace.remoteServer
          console.log(`[Transfer] Exporting remote-owned session ${sessionId} from workspace ${sourceRemoteWorkspaceId}...`)
          const { client: sourceClient, error: sourceError } = await connectToRemote(sourceUrl, sourceToken, sourceRemoteWorkspaceId, { requestTimeout: TRANSFER_REQUEST_TIMEOUT_MS })
          if (!sourceClient) throw new Error(sourceError ?? 'Connection failed to source remote server')

          try {
            bundle = await sourceClient.invoke('sessions:export', sessionId)
            if (!bundle) throw new Error(`Failed to export session ${sessionId}`)

            try {
              console.log('[Transfer] Generating conversation summary on source server...')
              const transferPayload = await sourceClient.invoke('sessions:exportRemoteTransfer', sessionId)
              if (transferPayload?.summary && bundle.session?.header) {
                ;(bundle.session.header as any).transferredSessionSummary = transferPayload.summary
                ;(bundle.session.header as any).transferredSessionSummaryApplied = false
                console.log(`[Transfer] Summary generated: ${transferPayload.summary.length} chars`)
              }
            } catch {
              console.warn('[Transfer] Source-server summary generation failed')
            }
          } finally {
            sourceClient.destroy()
          }
        } else {
          console.log(`[Transfer] Exporting local-owned session ${sessionId} from workspace ${sourceWorkspace.id}...`)
          bundle = await sessionManager.exportSession(sessionId, sourceWorkspace.id)
          if (!bundle) throw new Error(`Failed to export session ${sessionId}`)

          try {
            console.log('[Transfer] Generating conversation summary...')
            const transferPayload = await sessionManager.exportRemoteSessionTransfer(sessionId, sourceWorkspace.id)
            if (transferPayload?.summary && bundle.session?.header) {
              ;(bundle.session.header as any).transferredSessionSummary = transferPayload.summary
              ;(bundle.session.header as any).transferredSessionSummaryApplied = false
              console.log(`[Transfer] Summary generated: ${transferPayload.summary.length} chars`)
            }
          } catch (err) {
            console.warn('[Transfer] Summary generation failed:', err)
          }
        }

        console.log(`[Transfer] Export complete: ${bundle.session?.messages?.length ?? 0} messages, ${bundle.files?.length ?? 0} files`)

        const emitProgress = (chunkSent: number, chunkTotal: number) => {
          try { _event.sender.send('transfer:progress', { sessionIndex: idx, sessionCount: count, chunkSent, chunkTotal }) } catch { /* renderer may be gone */ }
        }

        if (!targetWorkspace.remoteServer) {
          // Local target — import in-process on the embedded server. Same method
          // the sessions:import RPC handler runs on a remote target, so the
          // result shape matches the remote path.
          console.log(`[Transfer] Target workspace ${targetWorkspace.id} is local → importing in-process`)
          emitProgress(0, 1)
          const result = await sessionManager.importSession(targetWorkspace.id, bundle, 'fork')
          emitProgress(1, 1)
          return result
        }

        const { url, token, remoteWorkspaceId } = targetWorkspace.remoteServer
        console.log('[Transfer] Connecting to target remote server')
        const { client, error } = await connectToRemote(url, token, remoteWorkspaceId, { requestTimeout: TRANSFER_REQUEST_TIMEOUT_MS })
        if (!client) throw new Error(error ?? 'Connection failed to target remote server')
        console.log('[Transfer] Connected to target remote server')

        try {
          const preparedBundle = prepareChunkedPayload(bundle)
          const payloadSize = preparedBundle.bytes.length
          const payloadMB = (payloadSize / (1024 * 1024)).toFixed(1)

          if (payloadSize < CHUNKED_TRANSFER_THRESHOLD) {
            console.log(`[Transfer] Bundle size: ${payloadMB}MB (< 5MB threshold) → using direct RPC`)
            emitProgress(0, 1)
            const result = await client.invoke('sessions:import', remoteWorkspaceId, bundle, 'fork')
            emitProgress(1, 1)
            return result
          }

          const chunkCount = getChunkCount(payloadSize)
          console.log(`[Transfer] Bundle size: ${payloadMB}MB (>= 5MB threshold) → using chunked transfer (${chunkCount} chunks)`)
          return await invokeChunked(
            client,
            'sessions:import',
            [remoteWorkspaceId, bundle, 'fork'],
            1,
            emitProgress,
            preparedBundle,
          )
        } finally {
          client.destroy()
        }
      })

      // App relaunch (for server config changes — NOT an update install)
      ipc.handle('app:relaunch', 'main-window', () => {
        app.relaunch()
        app.exit(0)
      })

      // Language change: sync from renderer to main process, persist, and rebuild native menu.
      // Persistence here is what lets the next app launch hydrate main's i18n correctly —
      // see the `getPersistedUiLanguage()` block at the top of this file.
      ipc.handle('i18n:changeLanguage', 'main-window', async (_event, lang: unknown) => {
        const previousResolved = i18n.resolvedLanguage ?? null
        if (typeof lang !== 'string' || !SUPPORTED_LANGUAGE_CODES.includes(lang as LanguageCode)) {
          // Defense-in-depth: renderer guarantees a supported code, but if a renegade
          // caller hands us garbage we drop it silently rather than poison i18n state.
          mainLog.warn('[i18n] changeLanguage IPC rejected — unsupported code', {
            incoming: lang,
            previousResolved,
          })
          return
        }
        const code = lang as LanguageCode
        await i18n.changeLanguage(code)
        setPersistedUiLanguage(code)
        mainLog.info('[i18n] changeLanguage IPC applied', {
          incoming: code,
          previousResolved,
          newResolved: i18n.resolvedLanguage ?? null,
        })
        const { rebuildMenu } = await import('./menu')
        await rebuildMenu()
      })

      // Server config RPC handlers (LOCAL_ONLY — Electron-specific)
      const runningServerState = {
        host: rpcHost,
        port: instance.port,
        tls: !!tls,
        token: serverToken,
        enabled: serverModeEnabled,
      }

      // Typed remote-server operations for the renderer (they replace the old arbitrary-URL
      // cross-server IPC). Each validates its sender and arguments and calls one fixed channel.
      {
        const { registerRemoteServerOps, createSenderCheck } = await import('./handlers/remote-server-ops')
        const { connectToRemote } = await import('./handlers/workspace')
        const { getWorkspaces: getSavedWorkspaces } = await import('@craft-agent/shared/config')
        const { createLocalResourceTransferClient } = await import('@craft-agent/server-core/handlers/rpc/resources')
        const sender = createSenderCheck((id) => {
          const win = windowManager?.getWindowByWebContentsId(id)
          return !!win && !win.isDestroyed()
        }, (url) => isRendererAppUrl(url))
        registerRemoteServerOps(ipc, {
          connectToRemote,
          getWorkspaces: () => getSavedWorkspaces(),
          getLocalServerToken: () => runningServerState.token || null,
          writeClipboardText: (text) => clipboard.writeText(text),
          // Main app windows only: not the Crafty window, a Pages iframe or a navigated-away page
          checkSender: sender,
        }, {
          getWorkspaces: () => getSavedWorkspaces(),
          getSourceWorkspaceId: (event) => windowManager?.getWorkspaceForWindow(event.sender.id) ?? null,
          attachedWorkspace: async (request) => {
            if (!sender(request).ok) return null
            const host = rendererTransport?.getHost(request.sender.id)
            const witness = await host?.attachedWorkspace()
            return sender(request).ok && rendererTransport?.getHost(request.sender.id) === host ? witness ?? null : null
          },
          registrationVersion: () => {
            try {
              const info = lstatSync(join(CONFIG_DIR, 'config.json'), { bigint: true })
              return info.isFile() ? `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}` : null
            } catch { return null }
          },
          connectLocal: async (workspaceId) => ({ client: createLocalResourceTransferClient({ sessionManager: instance.sessionManager, platform: instance.platform, oauthFlowStore: instance.oauthFlowStore }, workspaceId), error: null }),
          connectRemote: (url, token, workspaceId) => connectToRemote(url, token, workspaceId, { requestTimeout: 120_000 }),
          confirmOverwrite: async (event, target) => {
            const win = windowManager?.getWindowByWebContentsId(event.sender.id)
            if (!win || win.isDestroyed()) return false
            const targetName = (target.name ?? target.id).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, 200)
            let host = ''
            try { host = new URL(target.remoteServer!.url).host } catch { return false }
            const choice = await dialog.showMessageBox(win, {
              type: 'warning', buttons: ['Cancel', 'Overwrite'], defaultId: 0, cancelId: 0,
              message: 'Overwrite resources in the remote workspace?',
              detail: `Workspace: ${targetName}\nServer: ${host}\nExisting resources with matching IDs will be replaced.`,
            })
            return choice.response === 1
          },
        })
      }

      // The renderer never receives the server token: config and status carry `hasToken` only,
      // and the token reaches the clipboard through `server:copyServerToken` (main-side write).
      instance.wsServer.handle(RPC_CHANNELS.settings.GET_SERVER_CONFIG, async () => {
        const { getServerConfig: getConfig, toPublicServerConfig } = await import('@craft-agent/shared/config')
        return toPublicServerConfig(getConfig())
      })

      registerServerSettingsIpc(ipc, {
        getConfig: getServerConfig,
        setConfig: setServerConfig,
        getWindow: (id) => windows.getWindowByWebContentsId(id),
        isAppUrl: isRendererAppUrl,
        hostOverride,
        portOverride,
        async showConfirmation(owner, confirmation) {
          const rotating = confirmation.kind === 'rotate-token'
          const message = rotating
            ? i18n.t('settings.server.regenerateToken')
            : i18n.t('settings.server.confirmChanges')
          const detail = rotating
            ? i18n.t('settings.server.confirmRotateTokenDetail')
            : [
                confirmation.network
                  ? i18n.t('settings.server.confirmNetworkDetail', { port: confirmation.port })
                  : i18n.t('settings.server.confirmLocalDetail', { port: confirmation.port }),
                confirmation.network && !confirmation.tlsConfigured ? i18n.t('settings.server.noTlsWarning') : '',
              ].filter(Boolean).join('\n')
          const { response } = await dialog.showMessageBox(owner, {
            type: 'warning',
            title: PRODUCT_NAME,
            message,
            detail,
            buttons: [i18n.t('common.cancel'), message],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
          })
          return response
        },
      })

      instance.wsServer.handle(RPC_CHANNELS.settings.GET_SERVER_STATUS, async () => {
        const { getServerConfig: getConfig, tokenHintFor } = await import('@craft-agent/shared/config')
        const saved = getConfig()
        const protocol = runningServerState.tls ? 'wss' : 'ws'

        // Determine display host (LAN IP if bound to 0.0.0.0)
        let displayHost = runningServerState.host
        if (displayHost === '0.0.0.0' || displayHost === '::') {
          const os = await import('os')
          const nets = os.networkInterfaces()
          for (const name of Object.keys(nets)) {
            for (const net of nets[name] ?? []) {
              if (net.family === 'IPv4' && !net.internal) {
                displayHost = net.address
                break
              }
            }
            if (displayHost !== '0.0.0.0' && displayHost !== '::') break
          }
        }

        // Only compare port/tls/token when at least one side has server mode enabled.
        // When both are disabled, the running port is random — comparing it to the
        // saved default (9100) would always produce a false "restart required" banner.
        const needsRestart = saved.enabled !== runningServerState.enabled
          || ((saved.enabled || runningServerState.enabled) && (
            (portOverride === undefined && saved.port !== runningServerState.port)
            || (!!saved.tlsCertPath) !== runningServerState.tls
            || saved.tlsCertPath !== embeddedServerConfig.tlsCertPath
            || saved.tlsKeyPath !== embeddedServerConfig.tlsKeyPath
            || (saved.token ?? '') !== runningServerState.token
          ))

        return {
          running: true,
          host: runningServerState.host,
          port: runningServerState.port,
          tls: runningServerState.tls,
          url: `${protocol}://${displayHost}:${runningServerState.port}`,
          hasToken: !!runningServerState.token,
          tokenHint: tokenHintFor(runningServerState.token),
          needsRestart,
          insecureWarning: isInsecureBind,
        }
      })

      // TLS enforcement — warn when server mode binds to a network address without TLS
      // Mirrors the hard guard in packages/server/src/index.ts but warns instead of blocking,
      // since the user explicitly enabled server mode via UI (may be on a trusted LAN).
      const isInsecureBind = serverModeEnabled && !tls
        && !isEmbeddedServerLoopback(rpcHost)
      if (isInsecureBind) {
        mainLog.warn(
          '[server-mode] WARNING: Listening on a network address without TLS. ' +
          'Auth tokens will be sent in cleartext. ' +
          'Configure TLS certificates in Settings > Server.'
        )
      }

      // Wire EventSink to Electron-specific services
      // Must happen BEFORE createInitialWindows() so event handlers use WS from the start
      windowManager.setRpcEventSink(moduleSink!, resolveClientId)
      const { setMenuEventSink } = await import('./menu')
      setMenuEventSink(moduleSink!, resolveClientId)
      const { setNotificationEventSink } = await import('./notifications')
      setNotificationEventSink(moduleSink!, resolveClientId)

      // Headless: print connection details
      if (isHeadless) {
        console.log(`CRAFT_SERVER_URL=${instance.protocol}://${instance.host}:${instance.port}`)
        console.log(`CRAFT_SERVER_TOKEN=${instance.token}`)
      }
    }

    // Create initial windows (restores from saved state or opens first workspace)
    // In headless mode the server runs without any UI — skip window creation.
    if (!isHeadless) {
      await createInitialWindows()
    }

    // Crafty (spike): the system-wide helper, macOS desktop only. Registers its IPC either way so
    // Settings can show why it's unavailable; starts only when its setting is on.
    if (!isHeadless && process.platform === 'darwin') {
      craftyController = initCrafty({
        windowManager: windows,
        sessionManager,
        openSession: async (workspaceId, sessionId) => {
          // A click in Crafty, whose window never activates the app: bring it in front of the app you were in
          app.focus({ steal: true })
          const url = `${DEEPLINK_SCHEME}://workspace/${workspaceId}/allSessions/session/${sessionId}`
          const result = await handleDeepLink(url, windows, moduleSink ?? undefined, moduleClientResolver ?? undefined, undefined, { trusted: true })
          if (!result.success) mainLog.warn('[crafty] could not open the session', { sessionId, error: result.error })
        },
        openCraft: async (workspaceId) => {
          const window = workspaceId ? windows.focusOrCreateWindow(workspaceId) : windows.getLastActiveWindow()
          if (!window || window.isDestroyed()) {
            mainLog.warn('[crafty] no app window to open', { workspaceId })
            return
          }
          if (window.isMinimized()) window.restore()
          app.focus({ steal: true })
          window.show()
          window.focus()
        },
      }, ipc)
    }

    // Run credential health check at startup to detect issues early
    // (corruption, machine migration, missing credentials for default connection)
    // Skip in thin-client mode — credentials are managed by the remote server.
    if (!isClientOnly) {
      try {
        const { getCredentialManager } = await import('@craft-agent/shared/credentials')
        const credentialManager = getCredentialManager()
        const health = await credentialManager.checkHealth()
        if (!health.healthy) {
          mainLog.warn('Credential health check failed:', health.issues)
          // Issues will be displayed in Settings → AI when user navigates there
        }
      } catch (err) {
        mainLog.error('Credential health check error:', err)
      }
    }

    // Initialize power manager (loads setting, must happen after config is available)
    // Non-critical — powerSaveBlocker may not work on headless/xvfb setups
    try {
      const { initPowerManager } = await import('./power-manager')
      await initPowerManager()
    } catch (err) {
      mainLog.warn('[power] Power manager init failed (non-critical):', err instanceof Error ? err.message : err)
    }

    // Set Sentry context tags for error grouping (no PII — just config classification).
    // Runs after init so config and auth state are available.
    // Derives values from the default LLM connection instead of legacy config fields.
    try {
      const { getLlmConnection, getDefaultLlmConnection } = await import('@craft-agent/shared/config')
      const workspaces = getWorkspaces()
      const defaultConnSlug = getDefaultLlmConnection()
      const defaultConn = defaultConnSlug ? getLlmConnection(defaultConnSlug) : null
      Sentry.setTag('authType', defaultConn?.authType ?? 'unknown')
      Sentry.setTag('providerType', defaultConn?.providerType ?? 'unknown')
      Sentry.setTag('hasCustomEndpoint', String(!!defaultConn?.baseUrl))
      Sentry.setTag('model', defaultConn?.defaultModel ?? 'default')
      Sentry.setTag('workspaceCount', String(workspaces.length))
    } catch (err) {
      mainLog.warn('Failed to set Sentry context tags:', err)
    }

    // In-app updates. scheduleUpdateChecks() applies the support gate (packaged Windows NSIS or
    // Linux AppImage with an app-update.yml feed, no kill switch); on any other build it creates
    // no timers and never touches the network. See auto-update.ts.
    if (moduleSink) setAutoUpdateEventSink(moduleSink)
    // Snapshot multi-window state BEFORE quitAndInstall. electron-updater
    // (Squirrel.Mac) destroys BrowserWindows between quitAndInstall and
    // before-quit firing; saving from before-quit alone would overwrite
    // window-state.json with an empty array.
    setBeforeUpdateQuitHook(() => captureAndSaveWindowState('pre-update'))
    // Before the installer hands off, run the full quit cleanup and mark the app
    // as quitting so before-quit's guard returns early instead of cancelling
    // Squirrel.Mac's quit with preventDefault (#891).
    setBeforeUpdateInstallHook(async () => {
      isQuitting = true
      windowManager?.setAppQuitting(true)
      await performQuitCleanup()
    })
    // If quitAndInstall throws after the cleanup above already ran, the process
    // is a zombie: sessions flushed but no watchers/messaging/lock, and isQuitting
    // makes the next quit skip the flush. The only honest recovery is a controlled
    // relaunch into a fresh process (#891).
    setInstallQuitFailedHook(() => {
      mainLog.error('[auto-update] quitAndInstall failed after cleanup — relaunching')
      dialog.showMessageBoxSync({
        type: 'error',
        title: 'Update failed',
        message: 'The update could not be installed.',
        detail: `${PRODUCT_NAME} will restart now. The update will be retried on the next launch.`,
      })
      app.relaunch()
      app.exit(0)
    })
    // First check ~10 s after launch, then every 6 h; timers are cleared in performQuitCleanup.
    // Headless mode has no UI to offer "Restart to update", so it never self-updates.
    stopUpdateChecks = isHeadless ? null : scheduleUpdateChecks()

    // Process pending deep link from cold start
    if (pendingDeepLink) {
      mainLog.info('Processing pending deep link:', pendingDeepLink)
      // Cold-start link from the OS (open-url before ready): untrusted
      await handleDeepLink(pendingDeepLink, windowManager, moduleSink ?? undefined, moduleClientResolver ?? undefined, undefined, { trusted: false })
      pendingDeepLink = null
    }

    mainLog.info('App initialized successfully')
    if (isDebugMode) {
      mainLog.info('Debug mode enabled - logs at:', getLogFilePath())
    }
    mainLog.info('Messaging gateway log path:', getMessagingGatewayLogFilePath())
  } catch (error) {
    mainLog.error('Failed to initialize app:', error instanceof Error ? error.message : error, (error as any)?.stack)
    // Continue anyway - the app will show errors in the UI
  }

  // macOS: Re-create window when dock icon is clicked
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && windowManager) {
      // Open first workspace or last focused
      const workspaces = getWorkspaces()
      if (workspaces.length > 0) {
        const savedState = loadWindowState()
        const wsId = savedState?.lastFocusedWorkspaceId || workspaces[0].id
        // Verify workspace still exists
        if (workspaces.some(ws => ws.id === wsId)) {
          windowManager.createWindow({ workspaceId: wsId })
        } else {
          windowManager.createWindow({ workspaceId: workspaces[0].id })
        }
      }
    }
  })
})

app.on('window-all-closed', () => {
  if (process.env.CRAFT_HEADLESS) return  // headless server stays alive
  // On macOS, apps typically stay active until explicitly quit
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

// Track if we're in the process of quitting (to avoid re-entry)
let isQuitting = false

/**
 * Capture the current multi-window state and persist it to disk.
 * Called from two sites:
 *   - before-quit (normal quit path, reason='before-quit')
 *   - installUpdate hook (auto-update path, reason='pre-update'), because
 *     electron-updater destroys BrowserWindows between quitAndInstall and
 *     before-quit firing — by the time before-quit runs, getWindowStates()
 *     returns an empty array and would clobber the on-disk state.
 * Returns the number of windows saved, or -1 if windowManager isn't ready.
 */
function captureAndSaveWindowState(reason: 'before-quit' | 'pre-update'): number {
  if (!windowManager) return -1
  const windows = windowManager.getWindowStates()
  const focusedWindow = BrowserWindow.getFocusedWindow()
  const lastFocusedWorkspaceId = focusedWindow
    ? windowManager.getWorkspaceForWindow(focusedWindow.webContents.id) ?? undefined
    : undefined
  saveWindowState({ windows, lastFocusedWorkspaceId })
  mainLog.info('[window-state] saved', { windowCount: windows.length, reason })
  return windows.length
}

// Flush sessions and release all quit-time resources. Shared by the normal quit
// path (before-quit) and the update-install handoff (beforeUpdateInstallHook), so
// the two cleanup sequences can't drift (#891).
let quitCleanupRan = false
// Stops the launch/periodic update-check timers (set once the app is ready).
let stopUpdateChecks: (() => void) | null = null
async function performQuitCleanup(): Promise<void> {
  // Idempotent: a failed update install may retry, and the update path plus a
  // subsequent quit must not dispose already-disposed services.
  if (quitCleanupRan) {
    mainLog.info('Quit cleanup already ran, skipping')
    return
  }
  quitCleanupRan = true

  // Stop update-check timers so no check starts during shutdown.
  stopUpdateChecks?.()
  stopUpdateChecks = null

  if (sessionManager) {
    try {
      await sessionManager.flushAllSessions()
      mainLog.info('Flushed all pending session writes')
    } catch (error) {
      mainLog.error('Failed to flush sessions:', error)
    }
    // Clean up SessionManager resources (file watchers, timers, etc.)
    sessionManager.cleanup()
  }

  // Release Crafty's global shortcut, window and native host
  craftyController?.dispose()

  // Close the windows' server connections
  await rendererTransport?.dispose()

  // Clean up browser pane instances
  if (browserPaneManager) {
    browserPaneManager.destroyAll()
  }

  // Clean up OAuth flow store (stop periodic cleanup timer)
  if (oauthFlowStore) {
    oauthFlowStore.dispose()
  }

  // Stop all model refresh timers
  getModelRefreshService().stopAll()

  // Stop messaging gateways so the WhatsApp worker subprocess exits cleanly.
  if (messagingHandle) {
    try {
      await messagingHandle.dispose()
    } catch (err) {
      mainLog.error('[messaging] dispose failed:', err)
    }
  }

  // Clean up power manager (release power blocker)
  const { cleanup: cleanupPowerManager } = await import('./power-manager')
  cleanupPowerManager()

  // Release the server lock file so the next launch doesn't see a stale PID.
  releaseServerLock()
}

// Save window state and clean up resources before quitting
app.on('before-quit', async (event) => {
  // Avoid re-entry when we call app.exit()
  if (isQuitting) return
  isQuitting = true

  // Ensure Cmd+Q/app quit bypasses layered window close interception (Cmd+W behavior).
  windowManager?.setAppQuitting(true)

  if (windowManager) {
    const windows = windowManager.getWindowStates()
    // Empty-snapshot guard: during update-quit, electron-updater has already
    // destroyed all BrowserWindows by the time before-quit fires. The pre-update
    // hook already saved the real state — don't let this late save overwrite it.
    if (windows.length === 0 && isUpdating()) {
      mainLog.warn('[window-state] skip save: empty snapshot during update-quit (pre-update snapshot wins)')
    } else {
      captureAndSaveWindowState('before-quit')
    }
    // Diagnostic correlation with installUpdate's [update-flow] log. During an
    // update-quit, record it to the dedicated always-on auto-update log (#891)
    // so the install/quit handoff is diagnosable in production; normal quits
    // stay on the debug-only main log.
    const isUpdateQuit = isUpdating()
    const beforeQuitSave = {
      windowCount: windows.length,
      electronWindowCount: BrowserWindow.getAllWindows().length,
      isUpdating: isUpdateQuit,
      reason: isUpdateQuit ? 'update-quit' : 'user-quit',
    }
    if (isUpdateQuit) {
      autoUpdateLog.info('before-quit save', beforeQuitSave)
    } else {
      mainLog.info('[update-flow] before-quit save', beforeQuitSave)
    }
  }

  // Normal quit: flush + clean up, then exit. The update-install path does NOT
  // reach here — installUpdate's beforeUpdateInstallHook already ran
  // performQuitCleanup and set isQuitting, so the guard at the top returns early
  // and Squirrel.Mac's quit proceeds uninterrupted so the update installs (#891).
  if (sessionManager) {
    event.preventDefault()
    await performQuitCleanup()
    app.exit(0)
  }
})

// Handle uncaught exceptions — forward to Sentry explicitly since registering
// a custom handler can interfere with @sentry/electron's automatic capture.
process.on('uncaughtException', (error) => {
  mainLog.error('Uncaught exception:', error)
  Sentry.captureException(error)
})

process.on('unhandledRejection', (reason, promise) => {
  mainLog.error('Unhandled rejection at:', promise, 'reason:', reason)
  Sentry.captureException(reason instanceof Error ? reason : new Error(String(reason)))
})
