/**
 * Inline image preview tier (`file:readImagePreview`).
 *
 * Markdown images in a transcript used to arrive as the full file in a base64 data URL, so a few
 * retina screenshots or generated images cost tens of megabytes on the wire and as decoded bitmaps in
 * the renderer. This builds a bounded copy instead: at most `maxSize` px on the long edge, never
 * upscaled, with the source's own dimensions so the renderer can reserve the aspect ratio. The full
 * file stays available through `file:readDataUrl` for the lightbox.
 *
 * Encoding rule (the `ImageProcessor` writes only PNG and JPEG, so no WebP):
 *  - The source fits within `maxSize` and is a small PNG/JPEG/GIF/WebP: return its bytes untouched.
 *    Re-encoding would cost time and could grow it, and a GIF keeps its animation.
 *  - Source cannot carry transparency (JPEG, or a PNG without an alpha channel or tRNS chunk): JPEG,
 *    quality 80. A photo or screenshot is several times smaller than as PNG.
 *  - Anything else (PNG with alpha, GIF, WebP, AVIF, BMP, ...): PNG, so transparency is kept. We
 *    can't tell that an RGBA PNG is fully opaque without decoding its pixels, so such screenshots
 *    stay PNG; they are still resized.
 *  - When the source already fits and is a PNG/JPEG/GIF/WebP, the original bytes win if they are not
 *    larger than the re-encoded copy.
 *
 * This module does no access checks: callers authorize the path first (see the file handlers).
 */

import { readFile, stat, type FileHandle } from 'node:fs/promises'
import { CodedError, type ImagePreviewResult } from '@craft-agent/shared/protocol'
import type { ImageProcessor } from '../runtime/platform'
import { detectImageHeaderKind, readImageHeader } from './image-header'

export const IMAGE_PREVIEW_DEFAULT_SIZE = 720
export const IMAGE_PREVIEW_MIN_SIZE = 64
export const IMAGE_PREVIEW_MAX_SIZE = 1280
export const IMAGE_PREVIEW_JPEG_QUALITY = 80
/** Sources up to this size that already fit are returned as they are, without decoding them. */
const PASS_THROUGH_MAX_BYTES = 128 * 1024
/** A preview decodes the whole source, so refuse files that could exhaust memory. */
export const IMAGE_PREVIEW_MAX_SOURCE_BYTES = 64 * 1024 * 1024

/**
 * Sources with more pixels than this are refused before any decode (`IMAGE_TOO_LARGE`).
 * 40 MP covers every phone/camera photo (12-50 MP is common, 48 MP+ modes are rare), 8K screenshots
 * (33 MP) and 6000x6000 renders, and keeps a decode near ~0.2-0.5 s and ~160 MB of RGBA. The
 * measured abuse case, a 1 MB 16000x16000 PNG (256 MP), costs ~13 s of CPU; 8000x8000 (64 MP) ~3.8 s.
 */
export const IMAGE_PREVIEW_MAX_PIXELS = 40_000_000

/** The only preview sizes the server builds, so a client can't vary `maxSize` to miss the cache every time. */
export const IMAGE_PREVIEW_SIZE_STEPS = [64, 256, 720, 1280] as const

/** Error code the renderer checks (`err.code === 'IMAGE_TOO_LARGE'`); the message carries no path. */
export const IMAGE_TOO_LARGE_CODE = 'IMAGE_TOO_LARGE'

export function imageTooLargeError(): CodedError {
  return new CodedError(IMAGE_TOO_LARGE_CODE, `${IMAGE_TOO_LARGE_CODE}: Image has too many pixels to preview`)
}

export function isImageTooLargeError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === IMAGE_TOO_LARGE_CODE
}

/**
 * Snap a client-supplied size UP to the next step (64/256/720/1280, so the result is never smaller
 * than asked, and anything above 1280 becomes 1280); anything that isn't a finite number gets the default.
 */
export function clampImagePreviewSize(maxSize: unknown): number {
  if (typeof maxSize !== 'number' || !Number.isFinite(maxSize)) return IMAGE_PREVIEW_DEFAULT_SIZE
  const wanted = Math.floor(maxSize)
  return IMAGE_PREVIEW_SIZE_STEPS.find((step) => step >= wanted) ?? IMAGE_PREVIEW_MAX_SIZE
}

/**
 * Refuse an image whose header says it has more than `IMAGE_PREVIEW_MAX_PIXELS`, before anything
 * decodes it. Throws `IMAGE_TOO_LARGE`; a file with no recognisable header throws "Not a valid image"
 * (fail closed: dimensions we can't read cheaply can't be bounded).
 *
 * `allowUnknown` lets a file through (returns `null`) ONLY when its first bytes carry no known image
 * signature at all. Public preview handlers do not enable it. A file that
 * claims PNG/JPEG/GIF/WebP/BMP/AVIF/HEIC but whose size can't be read is still refused: decoders are
 * more forgiving than our parsers (libjpeg skips junk between markers), so "can't parse" must not
 * mean "can't be a bomb". ISO-BMFF previews, including AVIF and HEIC, are refused because their
 * container dimensions alone do not bound the coded image.
 */
export async function assertImagePixelsWithinLimit(source: string | FileHandle | Buffer, opts: { allowUnknown: true }): Promise<{ width: number; height: number } | null>
export async function assertImagePixelsWithinLimit(source: string | FileHandle | Buffer, opts?: { allowUnknown?: boolean }): Promise<{ width: number; height: number }>
export async function assertImagePixelsWithinLimit(source: string | FileHandle | Buffer, opts?: { allowUnknown?: boolean }): Promise<{ width: number; height: number } | null> {
  // Container properties do not bound the coded image. Refuse before scanning or decoding.
  if (Buffer.isBuffer(source) && detectImageHeaderKind(source) === 'isobmff') throw new Error('Unsupported image format for preview')
  const { kind, size } = await readImageHeader(source)
  if (kind === 'isobmff') throw new Error('Unsupported image format for preview')
  if (!size) {
    if (opts?.allowUnknown && kind === null) return null
    throw new Error('Not a valid image')
  }
  if (size.width * size.height > IMAGE_PREVIEW_MAX_PIXELS) throw imageTooLargeError()
  return size
}

/**
 * Read a verified handle's whole file, refusing more than `maxBytes` even when it grows after a stat.
 * Check the pixel cap on these bytes and decode the same bytes: a second read could see a rewritten file.
 */
export async function readImageBytesWithinLimit(handle: FileHandle, maxBytes = IMAGE_PREVIEW_MAX_SOURCE_BYTES): Promise<Buffer> {
  const { size } = await handle.stat()
  if (size > maxBytes) throw new Error('Image is too large to preview')
  const buf = Buffer.alloc(size + 1) // one spare byte detects a file that grew
  let total = 0
  for (let n = 1; n > 0 && total < buf.length; total += n) {
    ;({ bytesRead: n } = await handle.read(buf, total, buf.length - total, total))
  }
  if (total > size) throw new Error('Image changed while it was read')
  return buf.subarray(0, total)
}

/** Throws `IMAGE_TOO_LARGE` when the decoder's own dimensions exceed the cap (the header can understate them). */
export function assertDimensionsWithinLimit(dims: { width: number; height: number }): void {
  if (dims.width * dims.height > IMAGE_PREVIEW_MAX_PIXELS) throw imageTooLargeError()
}

type SourceFormat = 'png' | 'jpeg' | 'gif' | 'webp' | 'other'

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

function detectFormat(b: Buffer): SourceFormat {
  if (b.length >= 8 && PNG_SIGNATURE.every((v, i) => b[i] === v)) return 'png'
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg'
  if (b.length >= 6 && b.toString('latin1', 0, 4) === 'GIF8') return 'gif'
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp'
  return 'other'
}

/** True when a PNG has an alpha channel (colour type 4 or 6) or a tRNS chunk (transparent palette/colour key). */
function pngMayBeTransparent(b: Buffer): boolean {
  if (b.length < 26) return true // Can't tell: keep PNG
  const colorType = b[25]!
  if (colorType === 4 || colorType === 6) return true
  // tRNS sits between IHDR and the first IDAT
  let offset = 8
  while (offset + 8 <= b.length) {
    const length = b.readUInt32BE(offset)
    const type = b.toString('latin1', offset + 4, offset + 8)
    if (type === 'tRNS') return true
    if (type === 'IDAT' || type === 'IEND') return false
    offset += 12 + length
  }
  return true
}

function canBeOpaque(format: SourceFormat, source: Buffer): boolean {
  if (format === 'jpeg') return true
  if (format === 'png') return !pngMayBeTransparent(source)
  return false
}

const PASS_THROUGH_MIME: Partial<Record<SourceFormat, string>> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
}

/**
 * Build the preview of the image at `source`: an authorized path, or an already verified handle
 * (the caller's `withValidatedFile` handle), which is read from and left open.
 * Throws `IMAGE_TOO_LARGE` over the pixel cap and "Not a valid image" for input the processor cannot decode.
 */
export async function buildImagePreview(
  source: string | FileHandle,
  maxSize: number,
  imageProcessor: ImageProcessor,
): Promise<ImagePreviewResult> {
  const fromHandle = typeof source !== 'string'
  const info = fromHandle ? await source.stat() : await stat(source)
  if (!info.isFile()) throw new Error('Not a file')
  if (info.size > IMAGE_PREVIEW_MAX_SOURCE_BYTES) {
    throw new Error(`Image is too large to preview (${Math.round(info.size / 1024 / 1024)} MB)`)
  }
  const bytes = fromHandle ? await readImageBytesWithinLimit(source) : await readFile(source)
  await assertImagePixelsWithinLimit(bytes) // header only, on the bytes decoded below: nothing decodes an over-cap image
  const meta = await imageProcessor.getMetadata(bytes)
  if (!meta || !(meta.width > 0) || !(meta.height > 0)) throw new Error('Not a valid image')
  // The header can understate (a GIF whose frame outgrows its screen, an AVIF with a decoy ispe): trust the
  // decoder's size before `process` does the expensive part. Where `getMetadata` itself decodes (Electron's
  // nativeImage), the header gate above is the only protection; see `ImageProcessor.metadataIsHeaderOnly`.
  assertDimensionsWithinLimit(meta)

  const format = detectFormat(bytes)
  const passThroughMime = PASS_THROUGH_MIME[format]
  const fits = meta.width <= maxSize && meta.height <= maxSize
  const toResult = (bytes: Buffer, mime: string, width: number, height: number): ImagePreviewResult => ({
    dataUrl: `data:${mime};base64,${bytes.toString('base64')}`,
    mime,
    width,
    height,
    sourceWidth: meta.width,
    sourceHeight: meta.height,
  })

  if (fits && passThroughMime && bytes.length <= PASS_THROUGH_MAX_BYTES) {
    return toResult(bytes, passThroughMime, meta.width, meta.height)
  }

  const asJpeg = canBeOpaque(format, bytes)
  const encoded = await imageProcessor.process(bytes, {
    // Never upscale: a source that fits is only re-encoded
    ...(fits ? {} : { resize: { width: maxSize, height: maxSize }, fit: 'inside' as const }),
    format: asJpeg ? 'jpeg' : 'png',
    ...(asJpeg ? { quality: IMAGE_PREVIEW_JPEG_QUALITY } : {}),
  })

  if (fits && passThroughMime && bytes.length <= encoded.length) {
    return toResult(bytes, passThroughMime, meta.width, meta.height)
  }
  // The processor's rounding decides the final size, so ask it rather than compute it
  const outMeta = await imageProcessor.getMetadata(encoded)
  const scale = fits ? 1 : Math.min(maxSize / meta.width, maxSize / meta.height)
  return toResult(
    encoded,
    asJpeg ? 'image/jpeg' : 'image/png',
    outMeta?.width ?? Math.max(1, Math.round(meta.width * scale)),
    outMeta?.height ?? Math.max(1, Math.round(meta.height * scale)),
  )
}
