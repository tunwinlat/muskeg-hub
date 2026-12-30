/**
 * Electron wiring for the remote TLS service: the pin file in the config directory, Chromium's
 * proxy resolver and the native confirmation dialog.
 */

import { join } from 'node:path'
import { app, BrowserWindow, dialog, session } from 'electron'
import { i18n } from '@craft-agent/shared/i18n'
import { CONFIG_DIR } from '@craft-agent/shared/config/paths'
import { mainLog } from '../logger'
import { CertificateTrust, FilePinStore, type TrustPrompter, type TrustPromptRequest } from './cert-trust'
import { buildTrustDialog, TRUST_BUTTON_INDEX } from './trust-dialog'
import { setRemoteTls, type RemoteTls } from './registry'
import { createRemoteWebSocket } from './secure-websocket'

export const REMOTE_SERVER_PINS_FILE = 'remote-server-pins.json'

class DialogPrompter implements TrustPrompter {
  async confirm(request: TrustPromptRequest): Promise<boolean> {
    const dialogOptions = buildTrustDialog(request, (key, options) => i18n.t(key, options))
    const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
    const result = parent ? await dialog.showMessageBox(parent, dialogOptions) : await dialog.showMessageBox(dialogOptions)
    return result.response === TRUST_BUTTON_INDEX
  }
}

/** Create the service and make it the app-wide one. Call once, after `app` is available. */
export function installRemoteTls(): RemoteTls {
  const trust = new CertificateTrust({
    store: new FilePinStore(join(CONFIG_DIR, REMOTE_SERVER_PINS_FILE)),
    prompter: new DialogPrompter(),
    log: (message) => mainLog.warn(`[remote-tls] ${message}`),
  })
  const resolveProxy = async (url: string): Promise<string> => {
    await app.whenReady()
    return session.defaultSession.resolveProxy(url)
  }
  const service: RemoteTls = {
    trust,
    createWebSocket: (url, onVerifiedPeer) => createRemoteWebSocket(url, {
      trust,
      resolveProxy,
      onVerifiedPeer,
      log: (message) => mainLog.info(`[remote-tls] ${message}`),
    }),
  }
  setRemoteTls(service)
  return service
}
