/**
 * Renderer preload: exposes `window.electronAPI` to a sandboxed, context-isolated renderer.
 *
 * The sandbox means this script has no Node: only `electron`'s renderer modules
 * (`contextBridge`, `ipcRenderer`, `webUtils`) are available. So it does not hold any
 * connection itself. The WebSocket clients (thin client or local server plus the
 * optional remote workspace), the capability handlers (shell, dialogs, browser panes)
 * and the loopback OAuth listener live in the main process, one transport host per
 * webContents (`main/renderer-transport/`). This file builds an IPC-backed client
 * that talks to that host and feeds it to the same `buildClientApi` as before, so
 * `window.electronAPI` keeps its method names, event subscriptions and return shapes.
 *
 * Never import Node built-ins, `ws`, or modules that pull them in. The preload bundle is
 * checked for this (`src/preload/__tests__/bootstrap-bundle.test.ts`) and built with
 * esbuild's browser platform so the build fails if it happens.
 */

import '@sentry/electron/preload'
import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { TransportConnectionState } from '@craft-agent/server-core/transport'
import { buildClientApi } from '../transport/build-api'
import { CHANNEL_MAP } from '../transport/channel-map'
import type { SourceOAuthArgs, SourceOAuthResult } from '../transport/source-oauth'
import type { ElectronAPI } from '../shared/types'
import type { CraftyApi, CraftyTargetState } from '../shared/crafty'
import { RENDERER_RPC, type RendererTransportInit, type RendererTransportInitFailure } from '../shared/renderer-transport'
import { IpcTransportClient } from './ipc-transport-client'

// ---------------------------------------------------------------------------
// Connection setup: ask main for this window's transport host
// ---------------------------------------------------------------------------

// Synchronous on purpose: the API must be exposed before the page's scripts run.
const init: RendererTransportInit | RendererTransportInitFailure = ipcRenderer.sendSync(RENDERER_RPC.INIT)
if (!init || init.ok !== true) {
  // For example a thin client pointed at a non-local ws:// URL, which main refuses.
  throw new Error(init?.error ?? 'Could not initialise the renderer transport')
}

const client = new IpcTransportClient(ipcRenderer, init)

// ---------------------------------------------------------------------------
// Build ElectronAPI proxy
// ---------------------------------------------------------------------------

const api = buildClientApi(client, CHANNEL_MAP, (ch) => client.isChannelAvailable(ch))

;(api as ElectronAPI).listAllowedLinkSchemes = () => client.request(RENDERER_RPC.LINK_GRANTS_LIST)
;(api as ElectronAPI).revokeAllowedLinkScheme = (serverKey, scheme) => client.request(RENDERER_RPC.LINK_GRANTS_REVOKE, serverKey, scheme)
;(api as ElectronAPI).clearAllowedLinkSchemes = () => client.request(RENDERER_RPC.LINK_GRANTS_CLEAR)
;(api as ElectronAPI).windowsDirectTrust = (attachment, action, provider) =>
  client.request(RENDERER_RPC.WINDOWS_DIRECT_TRUST, attachment, action, provider)

;(api as any).getRuntimeEnvironment = (): 'electron' | 'web' => 'electron'

// ---------------------------------------------------------------------------
// Transport state API (exposed to renderer)
// ---------------------------------------------------------------------------

;(api as any).getTransportConnectionState = async () => client.getConnectionState()
;(api as any).onTransportConnectionStateChanged = (callback: (state: TransportConnectionState) => void) => {
  return client.onConnectionStateChanged(callback)
}
;(api as any).reconnectTransport = async () => {
  client.reconnectNow()
}

// ── Sign-in flows ────────────────────────────────────────────────────────
// The loopback callback listener, the browser launch and the orchestration run in main
// (`main/renderer-transport/oauth.ts`); each flow has its own IPC handler.
;(api as any).performOAuth = async (args: SourceOAuthArgs): Promise<SourceOAuthResult> => {
  try {
    return await client.request<SourceOAuthResult>(RENDERER_RPC.OAUTH_SOURCE, args)
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'OAuth flow failed' }
  }
}

// Claude OAuth is two-step: main opens the browser → the user copies the code → pastes it in the UI.
;(api as any).startClaudeOAuth = async (): Promise<{
  success: boolean
  authUrl?: string
  error?: string
}> => {
  try {
    return await client.request(RENDERER_RPC.OAUTH_CLAUDE)
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : 'Claude OAuth failed',
    }
  }
}

// Overrides the startChatGptOAuth API method so the renderer call is unchanged.
;(api as any).startChatGptOAuth = async (connectionSlug: string): Promise<{ success: boolean; error?: string }> => {
  try {
    return await client.request(RENDERER_RPC.OAUTH_CHATGPT, connectionSlug)
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'ChatGPT OAuth flow failed' }
  }
}

// App lifecycle — direct IPC (not WS RPC) since it restarts the server itself
;(api as ElectronAPI).relaunchApp = () => ipcRenderer.invoke('app:relaunch')
;(api as ElectronAPI).removeWorkspace = (workspaceId: string) => ipcRenderer.invoke('workspace:remove', workspaceId)
;(api as ElectronAPI).getDefaultZoomLevel = () => ipcRenderer.invoke('zoom:getDefault')
;(api as ElectronAPI).setDefaultZoomLevel = (level: number) => ipcRenderer.invoke('zoom:setDefault', level)
// Crafty (macOS): direct IPC to the main-process controller, never to a remote server.
// The window-only calls are refused by main for any window but the Crafty window.
const crafty: CraftyApi = {
  getStatus: () => ipcRenderer.invoke('crafty:getStatus'),
  setEnabled: (enabled) => ipcRenderer.invoke('crafty:setEnabled', enabled),
  openPermissionSettings: (kind) => ipcRenderer.invoke('crafty:openPermissionSettings', kind),
  requestAccessibility: () => ipcRenderer.invoke('crafty:requestAccessibility'),
  nextEvent: () => ipcRenderer.invoke('crafty:nextEvent'),
  cursor: () => ipcRenderer.invoke('crafty:cursor'),
  setInteractive: (interactive) => ipcRenderer.invoke('crafty:setInteractive', interactive),
  focusPanel: (invocationId) => ipcRenderer.invoke('crafty:focusPanel', invocationId),
  hide: (reason) => ipcRenderer.invoke('crafty:hide', reason),
  setFollow: (strategy) => ipcRenderer.invoke('crafty:setFollow', strategy),
  setTarget: (target) => ipcRenderer.invoke('crafty:setTarget', target),
  onTargetChanged: (callback) => {
    const handler = (_event: unknown, state: CraftyTargetState) => callback(state)
    ipcRenderer.on('crafty:targetChanged', handler)
    return () => { ipcRenderer.removeListener('crafty:targetChanged', handler) }
  },
  createSession: (invocationId, model) => ipcRenderer.invoke('crafty:createSession', invocationId, model),
  listSessions: (invocationId) => ipcRenderer.invoke('crafty:listSessions', invocationId),
  insert: (request) => ipcRenderer.invoke('crafty:insert', request),
  captureRegion: (invocationId) => ipcRenderer.invoke('crafty:captureRegion', invocationId),
  useRecentScreenshot: (invocationId) => ipcRenderer.invoke('crafty:useRecentScreenshot', invocationId),
  openInCraft: (workspaceId, sessionId) => ipcRenderer.invoke('crafty:openInCraft', workspaceId, sessionId),
  openCraft: (invocationId) => ipcRenderer.invoke('crafty:openCraft', invocationId),
  metric: (metric) => ipcRenderer.invoke('crafty:metric', metric),
  setDoubleTap: (value) => ipcRenderer.invoke('crafty:setDoubleTap', value),
  setOpenWith: (value) => ipcRenderer.invoke('crafty:setOpenWith', value),
  warp: (invocationId, point) => ipcRenderer.invoke('crafty:warp', invocationId, point),
  resignKey: (invocationId) => ipcRenderer.invoke('crafty:resignKey', invocationId),
  transform: (request) => ipcRenderer.invoke('crafty:transform', request),
}
;(api as ElectronAPI).crafty = crafty
;// Typed remote-server operations: main validates the sender and arguments and calls one fixed channel
;(api as ElectronAPI).createRemoteWorkspace = (params) => ipcRenderer.invoke('server:createRemoteWorkspace', params)
;(api as ElectronAPI).importResourceToWorkspace = (targetWorkspaceId, bundle, mode) =>
  ipcRenderer.invoke('server:importResourceToWorkspace', targetWorkspaceId, bundle, mode)
;(api as ElectronAPI).transferResourceToWorkspace = (sourceWorkspaceId, targetWorkspaceId, resourceType, ids, mode) =>
  ipcRenderer.invoke('server:transferResourceToWorkspace', sourceWorkspaceId, targetWorkspaceId, resourceType, ids, mode)
;(api as ElectronAPI).copyServerToken = () => ipcRenderer.invoke('server:copyServerToken')
;(api as ElectronAPI).setServerConfig = (config, expected) => ipcRenderer.invoke('server:setConfig', config, expected)
;(api as ElectronAPI).regenerateServerToken = () => ipcRenderer.invoke('server:regenerateToken')
// Linux sandbox status and "revoke Always" (#117): fixed channels, nothing is passed to main
;(api as ElectronAPI).getLinuxSandboxStatus = () => ipcRenderer.invoke('linuxSandbox:getStatus')
;(api as ElectronAPI).revokeLinuxSandboxAlways = () => ipcRenderer.invoke('linuxSandbox:revokeAlways')
;(api as ElectronAPI).transferSessionToWorkspace = (sessionId: string, targetWorkspaceId: string, sessionIndex?: number, sessionCount?: number) =>
  ipcRenderer.invoke('session:transferToWorkspace', sessionId, targetWorkspaceId, sessionIndex, sessionCount)
;(api as ElectronAPI).onTransferProgress = (cb: (progress: { sessionIndex: number; sessionCount: number; chunkSent: number; chunkTotal: number }) => void) => {
  const handler = (_e: any, progress: { sessionIndex: number; sessionCount: number; chunkSent: number; chunkTotal: number }) => cb(progress)
  ipcRenderer.on('transfer:progress', handler)
  return () => { ipcRenderer.removeListener('transfer:progress', handler) }
}

// System warnings: the startup checks main made (Visual C++ runtime on Windows)
;(api as ElectronAPI).getSystemWarnings = async () => ({
  vcredistMissing: client.vcredist.missing,
  downloadUrl: client.vcredist.downloadUrl,
})

// Native window material, passed by the main process as a launch argument (window-manager.ts).
// Read synchronously so the first paint already knows whether the canvas may be translucent.
const WINDOW_VIBRANCY_ARG = '--craft-window-vibrancy='
;(api as ElectronAPI).getWindowVibrancy = () => {
  // A sandboxed preload gets `process.argv` (with additionalArguments) but nothing else of Node
  const argv: string[] = typeof process !== 'undefined' && Array.isArray(process.argv) ? process.argv : []
  const value = argv.find(arg => arg.startsWith(WINDOW_VIBRANCY_ARG))?.slice(WINDOW_VIBRANCY_ARG.length)
  return value === 'under-window' || value === 'mica' ? value : null
}

// i18n: sync language changes to main process (for native menus/dialogs)
;(api as ElectronAPI).changeLanguage = (lang: string) => ipcRenderer.invoke('i18n:changeLanguage', lang)

// webUtils.getPathForFile: returns the absolute OS path of a File object obtained
// from <input type="file"> or OS drag-drop. Returns null for Files fabricated from
// Blobs (clipboard paste, web-drag) — those are content-only, no filesystem path.
;(api as ElectronAPI).getFilePath = (file: File) => {
  try {
    return webUtils.getPathForFile(file) || null
  } catch {
    return null
  }
}

contextBridge.exposeInMainWorld('electronAPI', api)
