/**
 * Who may call the browser pane's toolbar channels (`browser-toolbar:*`).
 *
 * The toolbar is its own BrowserView with a small preload. A call is honoured only from the
 * top-level frame of a pane's toolbar view, showing the toolbar page (or the inline fallback page
 * the manager loads when the toolbar page fails), and only about that pane's own instance. The
 * page view (arbitrary web content, no preload), the overlay, a frame inside the toolbar page
 * and every other webContents are refused, and so is one pane's toolbar acting on another pane.
 *
 * No `electron` import: the manager hands in what it knows about its panes.
 */

import { validateRendererSender } from './renderer-transport/sender-validation'
import type { CustomSenderPolicy } from './trusted-ipc'

/** Start of the data: URL the toolbar view shows when its page fails to load. */
export const TOOLBAR_FALLBACK_URL_PREFIX = 'data:text/html;charset=UTF-8,'

export interface ToolbarViewLike {
  /** The pane's instance id: the first argument of every toolbar call. */
  instanceId: string
  webContentsId: number
  isDestroyed(): boolean
}

export function createToolbarSenderPolicy(toolbars: () => Iterable<ToolbarViewLike>): CustomSenderPolicy {
  const ownerOf = (webContentsId: number): ToolbarViewLike | undefined => {
    for (const toolbar of toolbars()) {
      if (toolbar.webContentsId === webContentsId && !toolbar.isDestroyed()) return toolbar
    }
    return undefined
  }

  return (event, { args, isAppUrl }) => {
    const check = validateRendererSender(
      event,
      (id) => ownerOf(id) !== undefined,
      (url) => isAppUrl(url) || url.startsWith(TOOLBAR_FALLBACK_URL_PREFIX),
    )
    if (!check.ok) return check
    if (ownerOf(check.webContents.id)?.instanceId !== args[0]) return { ok: false, reason: 'toolbar of another instance' }
    return check
  }
}
