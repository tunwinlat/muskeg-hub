/**
 * The renderer's shared image loaders (see `cached-loader.ts`) and the one place a
 * `PRIVATE_LOCKED` refusal on a file read reaches the window (#101).
 *
 * File reads in a private session fail with `PRIVATE_LOCKED` when this connection's unlock has
 * expired on the server (30 min without reaching a private session) or was lost with a new
 * connection. Image components only know "failed", so the window kept showing Private as
 * unlocked while every image stayed broken. The handler registered by App locks Private for the
 * window, which brings up the locked view and the PIN prompt; opening the session again then
 * reloads its images.
 */

import type { ImagePreviewResult } from '@craft-agent/shared/protocol'
import type { InlineImage } from '@craft-agent/ui'
import { isPrivateLockedError } from '../atoms/private-sessions'
import { createCachedLoader, isLoadDiscardedError } from './cached-loader'

let privateLockedHandler: (() => void) | null = null

/** App registers what to do when a file read is refused with PRIVATE_LOCKED (lock Private here). */
export function setPrivateLockedFileHandler(handler: (() => void) | null): void {
  privateLockedHandler = handler
}

/** Rethrows `error`, telling the window first when it is a PRIVATE_LOCKED refusal. */
export function rethrowReportingPrivateLock(error: unknown): never {
  if (isPrivateLockedError(error)) privateLockedHandler?.()
  throw error
}

/** `readFileDataUrl`: full-size image as a data URL (image-preview blocks, the image overlay). */
export const fileDataUrlLoader = createCachedLoader(
  (path) => window.electronAPI.readFileDataUrl(path),
  { onPrivateLocked: () => privateLockedHandler?.() },
)

const PREVIEW_KEY_SEPARATOR = ':'

/** Longest side (px) of a session-file thumbnail in the session files sidebar. */
export const SESSION_FILE_PREVIEW_SIZE = 64

/**
 * `readSessionFilePreview`: small server-rendered PNG of a file in a session's own folder (session
 * files sidebar, desktop and web). Addressed by session id and folder-relative path, so the server
 * scopes the read to that session and checks its Private lock on this connection (#176).
 */
export const sessionFilePreviewLoader = createCachedLoader(
  (key) => {
    const [sessionId, relativePath, maxSize] = JSON.parse(key) as [string, string, number]
    return window.electronAPI.readSessionFilePreview(sessionId, relativePath, maxSize)
  },
  { onPrivateLocked: () => privateLockedHandler?.(), concurrency: 4 },
)

export function loadSessionFilePreview(
  sessionId: string,
  relativePath: string,
  maxSize: number = SESSION_FILE_PREVIEW_SIZE,
): Promise<string> {
  return sessionFilePreviewLoader.load(JSON.stringify([sessionId, relativePath, maxSize]))
}

/** Default longest side (px) of an inline transcript image preview. */
export const INLINE_IMAGE_PREVIEW_SIZE = 720

/**
 * `readImagePreview`: bounded inline preview of an image plus its source dimensions (transcript
 * `image-preview` blocks). Cached like the full-size loader; the budget counts the data URL.
 */
export const imagePreviewLoader = createCachedLoader<ImagePreviewResult>(
  (key) => {
    const at = key.indexOf(PREVIEW_KEY_SEPARATOR)
    return window.electronAPI.readImagePreview(key.slice(at + 1), Number(key.slice(0, at)))
  },
  {
    onPrivateLocked: () => privateLockedHandler?.(),
    concurrency: 4,
    sizeOf: (preview) => preview?.dataUrl?.length ?? 0,
  },
)

export function loadImagePreview(path: string, maxSize: number = INLINE_IMAGE_PREVIEW_SIZE): Promise<ImagePreviewResult> {
  return imagePreviewLoader.load(`${maxSize}${PREVIEW_KEY_SEPARATOR}${path}`)
}

/** Raster types the server can downscale. SVG and GIF keep today's path (vector, animation). */
const PREVIEWABLE_RASTER = /\.(png|jpe?g|webp|bmp|avif)$/i

export function isPreviewableRaster(path: string): boolean {
  return PREVIEWABLE_RASTER.test(path)
}

/** The server refused to decode an image over its pixel cap (`IMAGE_TOO_LARGE`). Same dual check as PRIVATE_LOCKED. */
export function isImageTooLargeError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return typeof error === 'string' && /\bIMAGE_TOO_LARGE\b/.test(error)
  if ((error as { code?: unknown }).code === 'IMAGE_TOO_LARGE') return true
  const message = (error as { message?: unknown }).message
  return typeof message === 'string' && /\bIMAGE_TOO_LARGE\b/.test(message)
}

/** Coded errors may cross the desktop bridge as message-only errors. */
function isUnsupportedPreviewError(error: unknown): boolean {
  if ((error as { code?: unknown } | null)?.code === 'IMAGE_PREVIEW_UNSUPPORTED') return true
  const message = typeof error === 'string' ? error : (error as { message?: unknown } | null)?.message
  return typeof message === 'string' && /\bIMAGE_PREVIEW_UNSUPPORTED\b/.test(message)
}

/**
 * An image for inline display in the transcript: the bounded preview for raster files, the full
 * file for everything else (SVG, GIF, TIFF, ICO and other types outside the raster allowlist never
 * go through the preview channel). If the preview cannot be had (an older server without the
 * channel, an image the server cannot decode, a malformed reply) the full-size path is used
 * instead, so an image never fails to show just because the preview did. A preview discarded by
 * a Private lock (`LOAD_DISCARDED`) is not retried either. `PRIVATE_LOCKED` is not retried (the
 * loader already reported it, and the full-size read would be
 * refused the same way) and `IMAGE_TOO_LARGE` (the full-size read would hand the renderer the
 * very image the server declined to decode; the result is a `tooLarge` placeholder instead).
 * `IMAGE_PREVIEW_UNSUPPORTED` also fails without a raw-file retry.
 */
export async function loadInlineImage(path: string): Promise<InlineImage> {
  if (isPreviewableRaster(path)) {
    try {
      const preview = await loadImagePreview(path)
      if (typeof preview?.dataUrl !== 'string' || preview.dataUrl.length === 0) {
        throw new Error('Image preview reply had no data URL')
      }
      const ratio = preview.sourceWidth > 0 && preview.sourceHeight > 0
        ? preview.sourceWidth / preview.sourceHeight
        : undefined
      return { dataUrl: preview.dataUrl, ratio, isPreview: true }
    } catch (error) {
      if (isPrivateLockedError(error)) throw error
      // Private locked while the preview was pending: don't go and fetch the full-size image instead.
      if (isLoadDiscardedError(error)) throw error
      if (isUnsupportedPreviewError(error)) throw error
      if (isImageTooLargeError(error)) return { dataUrl: '', isPreview: true, tooLarge: true }
    }
  }
  return { dataUrl: await fileDataUrlLoader.load(path), isPreview: false }
}

/** Drop every cached image (Private locked: its images must not stay in memory). */
export function clearFileLoaderCaches(): void {
  fileDataUrlLoader.clear()
  sessionFilePreviewLoader.clear()
  imagePreviewLoader.clear()
}
