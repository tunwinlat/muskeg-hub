/**
 * Wires the renderer transport hosts to the real app: windows, shell, dialogs, browser panes.
 * Everything with logic is in the sibling modules, which take these as plain dependencies.
 */

import { BrowserWindow, dialog, ipcMain, shell, webContents as electronWebContents } from 'electron'
import type { MessageBoxOptions, OpenDialogOptions } from 'electron'
import { addPersistedAllowedLinkScheme, getPersistedAllowedLinkSchemes, getWorkspaceByNameOrId, getWorkspaces } from '@craft-agent/shared/config'
import { i18n } from '@craft-agent/shared/i18n'
import { mainLog } from '../logger'
import { isRendererAppUrl } from '../renderer-url'
import type { WindowManager } from '../window-manager'
import type { CraftyController } from '../crafty/controller'
import type { BrowserPaneManager } from '../browser-pane-manager'
import type { RemoteBrowserAuthorization } from '../remote-browser-authorization'
import { getRemoteTls } from '../remote-tls/registry'
import { createTransport } from './create-transport'
import { RendererTransportManager } from './manager'
import type { CapabilityDeps } from './capabilities'
import type { WebContentsLike } from './types'

export { RendererTransportManager } from './manager'

export interface RendererTransportOptions {
  /** Read when a message arrives: these are created after the transport is registered. */
  getWindowManager(): WindowManager | null
  getCraftyController(): CraftyController | null
  /** The embedded server's port and token; null in a thin client or before it has started. */
  getLocalServer(): { port: number; token: string } | null
  browserPaneManager: BrowserPaneManager
  remoteBrowserAuthorization: RemoteBrowserAuthorization
}

/** The window a dialog should attach to: the one that owns the connection, else any. */
function dialogParent(webContentsId: number): BrowserWindow | undefined {
  const owner = electronWebContents.fromId(webContentsId)
  return (owner && BrowserWindow.fromWebContents(owner)) ||
    BrowserWindow.getFocusedWindow() ||
    BrowserWindow.getAllWindows()[0] ||
    undefined
}

export function initRendererTransport(options: RendererTransportOptions): RendererTransportManager {
  const workspaceOf = (webContentsId: number): string | null =>
    options.getWindowManager()?.getWorkspaceForWindow(webContentsId) ??
    // The Crafty window isn't a managed window; its controller names its target workspace
    options.getCraftyController()?.workspaceForWebContents(webContentsId) ??
    null

  const capabilities: CapabilityDeps = {
    openExternal: (url) => shell.openExternal(url),
    openPath: (path) => shell.openPath(path),
    showItemInFolder: (path) => shell.showItemInFolder(path),
    showMessageBox: async (webContentsId, spec) => {
      const parent = dialogParent(webContentsId)
      const result = parent
        ? await dialog.showMessageBox(parent, spec as MessageBoxOptions)
        : await dialog.showMessageBox(spec as MessageBoxOptions)
      return { response: result.response }
    },
    showOpenDialog: async (webContentsId, spec) => {
      const parent = dialogParent(webContentsId)
      const result = parent
        ? await dialog.showOpenDialog(parent, spec as OpenDialogOptions)
        : await dialog.showOpenDialog(spec as OpenDialogOptions)
      return { canceled: result.canceled, filePaths: result.filePaths }
    },
    dispatchBrowserCapability: (req, scope) => options.browserPaneManager.dispatchCapability(req, scope),
    confirmRemoteBrowserAuthorization: (webContentsId, nonce, ownerIds) =>
      options.remoteBrowserAuthorization.confirm(webContentsId, nonce, ownerIds),
    warn: (message, ...context) => mainLog.warn(message, ...context),
    t: (key, vars) => i18n.t(key, vars) as string,
    // "Always allow" for a link scheme a server asked to open: kept in this device's preferences.json
    isLinkSchemeAllowed: (scheme) => getPersistedAllowedLinkSchemes().includes(scheme),
    allowLinkScheme: (scheme) => { addPersistedAllowedLinkScheme(scheme) },
  }

  const manager = new RendererTransportManager({
    ipcMain,
    isAppUrl: (url) => isRendererAppUrl(url),
    isOwnedWebContents: (id) => {
      const window = options.getWindowManager()?.getWindowByWebContentsId(id)
      if (window && !window.isDestroyed()) return true
      return options.getCraftyController()?.isCraftyWebContents(id) ?? false
    },
    createTransport: (webContents: WebContentsLike) => createTransport(webContents.id, {
      env: process.env,
      getLocalServer: options.getLocalServer,
      getWorkspaceId: (id) => workspaceOf(id) ?? '',
      getInstallerWorkspace: (id) => options.getWindowManager()?.getWorkspaceForWindow(id) ?? null,
      getRemoteServer: (id) => {
        const workspaceId = workspaceOf(id)
        if (!workspaceId) return null
        return getWorkspaceByNameOrId(workspaceId)?.remoteServer ?? null
      },
      getRemoteServerForWorkspace: (id) => getWorkspaces().find(workspace => workspace.id === id)?.remoteServer ?? null,
      capabilities,
      createRemoteWebSocket: (url) => getRemoteTls()?.createWebSocket(url),
      onCertificateTrusted: (listener) => getRemoteTls()?.trust.onTrusted(listener) ?? (() => {}),
    }),
    openExternal: (url) => shell.openExternal(url),
    vcredist: () => ({
      missing: process.env.CRAFT_VCREDIST_MISSING === '1',
      downloadUrl: process.env.CRAFT_VCREDIST_URL,
    }),
    log: mainLog,
  })
  manager.register()
  return manager
}
