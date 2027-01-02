/**
 * Wires the renderer transport hosts to the real app: windows, shell, dialogs, browser panes.
 * Everything with logic is in the sibling modules, which take these as plain dependencies.
 */

import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell, webContents as electronWebContents } from 'electron'
import type { MessageBoxOptions, OpenDialogOptions } from 'electron'
import { getWorkspaceByNameOrId, getWorkspaces } from '@craft-agent/shared/config'
import { LinkGrantStore } from './link-grants'
import { i18n } from '@craft-agent/shared/i18n'
import { resolveCodexRuntime } from '@craft-agent/shared/agent/codex'
import { bindWindowsDirectTrustStore, readWindowsDirectMachineBinding, WINDOWS_DIRECT_PROVIDERS } from '@craft-agent/shared/agent/windows-direct-trust'
import { mainLog } from '../logger'
import { isRendererAppUrl } from '../renderer-url'
import type { WindowManager } from '../window-manager'
import type { CraftyController } from '../crafty/controller'
import type { BrowserPaneManager } from '../browser-pane-manager'
import type { RemoteBrowserAuthorization } from '../remote-browser-authorization'
import { getRemoteTls } from '../remote-tls/registry'
import { createTransport } from './create-transport'
import { RendererTransportManager } from './manager'
import { DesktopWindowsDirectTrust, DesktopWindowsDirectTrustStore } from './windows-direct-trust'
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

function createDesktopWindowsDirectTrust(): DesktopWindowsDirectTrust | undefined {
  if (process.platform !== 'win32' || process.env.CRAFT_SERVER_URL || process.env.CRAFT_HEADLESS) return
  let machineBinding: Promise<string | undefined> | undefined
  const approvalPrefix = async () => {
    const bound = await (machineBinding ??= readWindowsDirectMachineBinding())
    if (!bound) {
      machineBinding = undefined
      throw new Error('Windows provider approval storage unavailable')
    }
    return `${bound}\n`
  }
  const store = new DesktopWindowsDirectTrustStore(app.getPath('userData'), {
    async encrypt(text) {
      if (!await safeStorage.isAsyncEncryptionAvailable()) throw new Error('Windows provider approval storage unavailable')
      return safeStorage.encryptStringAsync(await approvalPrefix() + text)
    },
    async decrypt(bytes) {
      if (!await safeStorage.isAsyncEncryptionAvailable()) throw new Error('Windows provider approval storage unavailable')
      const prefix = await approvalPrefix()
      const { result } = await safeStorage.decryptStringAsync(bytes)
      if (typeof result !== 'string' || !result.startsWith(prefix)) throw new Error('Windows provider approval belongs to another device')
      return result.slice(prefix.length)
    },
  })
  bindWindowsDirectTrustStore(store)
  void Promise.all(WINDOWS_DIRECT_PROVIDERS.map(provider => store.read(provider)))
  const names = { codex: 'Native Codex', antigravity: 'Antigravity', muse: 'Muse Code' }
  const owner = (id: number): BrowserWindow | undefined => {
    const content = electronWebContents.fromId(id)
    return content && !content.isDestroyed() ? BrowserWindow.fromWebContents(content) ?? undefined : undefined
  }
  return new DesktopWindowsDirectTrust(store, {
    bundledCodex: () => resolveCodexRuntime({})?.executable,
    async choose(id, provider) {
      const window = owner(id)
      if (!window) return
      const result = await dialog.showOpenDialog(window, {
        title: i18n.t('windowsDirectTrust.chooseTitle', { provider: names[provider] }),
        properties: ['openFile', 'dontAddToRecent'],
        filters: [{ name: names[provider], extensions: ['exe'] }],
      })
      if (!result.canceled && result.filePaths.length === 1) return result.filePaths[0]
    },
    async confirm(id, provider, executable, digest) {
      const window = owner(id)
      if (!window) return false
      const result = await dialog.showMessageBox(window, {
        type: 'warning',
        title: i18n.t('windowsDirectTrust.title'),
        message: i18n.t('windowsDirectTrust.confirm', { provider: names[provider] }),
        detail: i18n.t('windowsDirectTrust.confirmDetails', { executable, digest }),
        buttons: [i18n.t('common.cancel'), i18n.t('windowsDirectTrust.approve')],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      })
      return result.response === 1
    },
  })
}

export function initRendererTransport(options: RendererTransportOptions): RendererTransportManager {
  // Called after app identity and the single-instance lock have been established.
  const linkGrants = new LinkGrantStore(app.getPath('userData'))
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
    isLinkSchemeAllowed: (scheme, identity) => !!identity && linkGrants.list().some(g => g.serverKey === identity.serverKey && g.scheme === scheme),
    allowLinkScheme: (scheme, identity) => { if (identity) linkGrants.add({ ...identity, scheme }) },
  }

  const manager = new RendererTransportManager({
    ipcMain,
    isAppUrl: (url) => isRendererAppUrl(url),
    linkGrantStore: linkGrants,
    windowsDirectTrust: createDesktopWindowsDirectTrust(),
    isLinkGrantWebContents: (id) => {
      const window = options.getWindowManager()?.getWindowByWebContentsId(id)
      return !!window && !window.isDestroyed()
    },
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
      createRemoteWebSocket: (url, onVerifiedPeer) => getRemoteTls()?.createWebSocket(url, onVerifiedPeer),
      getPinFingerprint: (endpoint) => getRemoteTls()?.trust.pinFingerprint(endpoint) ?? null,
      getPinRevision: (endpoint) => getRemoteTls()?.trust.pinRevision(endpoint) ?? 0,
      getLinkGrantsRevision: () => linkGrants.revision(),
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
