/**
 * Permission policy for the app's own windows (Electron's default session).
 *
 * Without handlers Chromium grants most web permissions, and a compromised renderer could use
 * `navigator.clipboard.readText()` to read back whatever main just put on the clipboard (for
 * example a copied server token). The policy is deny by default; only what the renderer really
 * uses is allowed.
 *
 * Allowed:
 * - `clipboard-sanitized-write`: every Copy button calls `navigator.clipboard.writeText()`.
 * - `fullscreen`: HTML element fullscreen (media and image viewers).
 *
 * Everything else is denied, including `clipboard-read`, `clipboard-write`, `media`, `geolocation`
 * and `notifications`. Desktop notifications go through main (`electronAPI.showNotification`), and
 * no renderer code reads the clipboard: pasting into inputs is a native action that this
 * permission doesn't gate.
 *
 * The browser pane uses its own partition with its own, looser handlers (browser-pane-manager.ts).
 */

import type { Session, WebContents } from 'electron'

interface AppPermissionPolicy {
  ownsWebContents(id: number): boolean
  isAppUrl(url: string): boolean
}

/** Installs the deny-by-default policy on `ses`. */
export function installAppSessionPermissions(
  ses: Pick<Session, 'setPermissionRequestHandler' | 'setPermissionCheckHandler'>,
  policy: AppPermissionPolicy,
  log: (kind: 'check' | 'request', permission: string) => void = () => {},
): void {
  function isAllowed(
    webContents: WebContents | null,
    permission: string,
    details?: { isMainFrame: boolean; requestingUrl?: string },
  ): boolean {
    if (permission === 'fullscreen') return true
    if (permission !== 'clipboard-sanitized-write') return false
    // Electron passes the containing WebContents for subframes as well. Require the
    // attributed frame and its committed URL, since a file: origin cannot identify a page.
    if (details?.isMainFrame !== true || !details.requestingUrl) return false
    if (!webContents || webContents.isDestroyed() || !policy.ownsWebContents(webContents.id)) return false
    return policy.isAppUrl(details.requestingUrl) && policy.isAppUrl(webContents.getURL())
  }

  ses.setPermissionCheckHandler((webContents, permission, _requestingOrigin, details) => {
    const allowed = isAllowed(webContents, permission, details)
    if (!allowed) log('check', permission)
    return allowed
  })
  ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const allowed = isAllowed(webContents, permission, details)
    if (!allowed) log('request', permission)
    callback(allowed)
  })
}
