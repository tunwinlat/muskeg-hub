/**
 * Thumbnails for the session files sidebar (#176).
 *
 * Desktop and Web UI load them the same way: the guarded `sessions:readFilePreview` RPC, addressed by
 * session id and the file's path relative to the session folder. The server scopes the read to that
 * session and refuses it while the session is Private and locked on this connection. There is no local
 * shortcut (the old `thumbnail://` protocol read any absolute path in the main process), and the
 * renderer CSP no longer allows `file:` images.
 */

import type { SessionFile } from '../../../shared/types'
import { loadSessionFilePreview, SESSION_FILE_PREVIEW_SIZE } from '../../lib/file-loaders'

/** Extensions shown as image thumbnails. Everything else keeps its file-type icon. */
export const THUMBNAIL_EXTENSIONS: ReadonlySet<string> = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico',
])

/**
 * True when the sidebar should ask the server for a thumbnail of `file`. A file without
 * `relativePath` (an older server) shows its icon: the absolute path is never used for this.
 */
export function canThumbnailSessionFile(
  sessionId: string | undefined,
  file: Pick<SessionFile, 'name' | 'type' | 'relativePath'>,
): boolean {
  if (!sessionId || file.type !== 'file' || !file.relativePath) return false
  const ext = file.name.split('.').pop()?.toLowerCase() ?? ''
  return THUMBNAIL_EXTENSIONS.has(ext)
}

/** The thumbnail of a session file as a data URL. Rejects (the caller shows the icon) when it can't be had. */
export function loadSessionFileThumbnail(
  sessionId: string,
  file: Pick<SessionFile, 'name' | 'type' | 'relativePath'>,
): Promise<string> {
  if (!canThumbnailSessionFile(sessionId, file)) {
    return Promise.reject(new Error('No thumbnail for this file'))
  }
  return loadSessionFilePreview(sessionId, file.relativePath!, SESSION_FILE_PREVIEW_SIZE)
}
