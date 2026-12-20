/**
 * Read an image's pixel dimensions from its first bytes, without decoding any pixels.
 *
 * The preview handlers use this to refuse a decompression bomb (a 1 MB PNG that is 16000x16000)
 * BEFORE the image processor sees it: `sharp` and Electron's `nativeImage` both pay for the full
 * bitmap, and `nativeImage` does it on the main process.
 *
 * Supported: PNG (IHDR), JPEG (any SOFn), GIF (logical screen and every frame rectangle), WebP (VP8,
 * VP8L, VP8X), BMP (DIB header) and ISO-BMFF stills (AVIF/HEIC, the largest `ispe` property).
 *
 * Two outcomes are different on purpose: `detectImageHeaderKind` says whether the first bytes carry a
 * known image signature, and `parseImageHeaderSize` returns `null` when it can't read the size. A
 * file with a known signature whose size can't be read must be refused by callers (a decoder may
 * still decode it, e.g. libjpeg tolerates junk between markers); only a file with no known signature
 * may be passed on as "not one of ours".
 */

import { open, type FileHandle } from 'node:fs/promises'

/** Bytes read from the start of the file. Enough for any header and for the SOF after large EXIF/ICC blocks. */
export const IMAGE_HEADER_READ_BYTES = 512 * 1024

export interface ImageHeaderSize {
  width: number
  height: number
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

function pngSize(b: Buffer): ImageHeaderSize | null {
  // 8 signature + 4 length + 'IHDR' + width + height
  if (b.length < 24 || b.toString('latin1', 12, 16) !== 'IHDR') return null
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) }
}

function jpegSize(b: Buffer): ImageHeaderSize | null {
  let offset = 2
  while (offset + 4 <= b.length) {
    // libjpeg tolerates junk between segments: it skips to the next 0xFF. So must we, or a crafted
    // file hides its SOF from us while the decoder still finds it.
    if (b[offset] !== 0xff) {
      const next = b.indexOf(0xff, offset)
      if (next < 0) return null
      offset = next
      continue
    }
    let marker = b[offset + 1]!
    // Fill bytes: any number of 0xFF may precede the marker code
    while (marker === 0xff && offset + 2 < b.length) { offset++; marker = b[offset + 1]! }
    offset += 2
    // FF 00 is a stuffed zero, not a marker: libjpeg discards it and keeps scanning for the next FF.
    // Never read a length for it, or a decoy SOF can hide the real one. (A buffer that ends in fill
    // bytes leaves marker 0xFF: nothing more to read.)
    if (marker === 0x00) continue
    if (marker === 0xff) return null
    // Standalone markers have no length: SOI, TEM, RSTn
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (marker === 0xd9 || marker === 0xda) return null // EOI / start of scan before any SOF
    if (offset + 2 > b.length) return null
    const length = b.readUInt16BE(offset)
    if (length < 2) return null
    // SOF0-SOF15, except DHT (C4), JPG (C8) and DAC (CC)
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (offset + 7 > b.length) return null
      return { height: b.readUInt16BE(offset + 3), width: b.readUInt16BE(offset + 5) }
    }
    offset += length
  }
  return null
}

/**
 * GIF: the larger of the logical screen and every image rectangle (`left + width`, `top + height`).
 * Decoders (libvips/libnsgif, others) grow the canvas to fit a frame that overflows the screen, so a
 * 1x1 screen with a 16000x16000 frame is a 256 MP image. Walks the block structure (skipping data
 * sub-blocks) with bounded work; incomplete traversal is refused.
 */
function gifSize(b: Buffer): ImageHeaderSize | null {
  if (b.length < 13) return null
  let work = 0
  let frames = 0
  let width = b.readUInt16LE(6)
  let height = b.readUInt16LE(8)
  if (width * height > 40_000_000) return { width, height }
  const packed = b[10]!
  let offset = 13 + (packed & 0x80 ? 3 * (1 << ((packed & 7) + 1)) : 0)
  const skipSubBlocks = (from: number): number => {
    let o = from
    while (o < b.length) {
      if (++work > 100_000) return -1
      const len = b[o]!
      o += 1
      if (len === 0) return o
      o += len
      if (o > b.length) return -1
    }
    return -1
  }
  while (offset < b.length) {
    if (++work > 100_000) return null
    const block = b[offset]!
    if (block === 0x3b) return { width, height }
    if (block === 0x21) { // extension: label, then sub-blocks
      if (offset + 2 > b.length) return null
      offset = skipSubBlocks(offset + 2)
    } else if (block === 0x2c) { // image descriptor: left, top, width, height, packed
      if (++frames > 4096 || offset + 10 > b.length) return null
      const w = b.readUInt16LE(offset + 5)
      const h = b.readUInt16LE(offset + 7)
      width = Math.max(width, w, b.readUInt16LE(offset + 1) + w)
      height = Math.max(height, h, b.readUInt16LE(offset + 3) + h)
      if (width * height > 40_000_000) return { width, height }
      const local = b[offset + 9]!
      offset += 10 + (local & 0x80 ? 3 * (1 << ((local & 7) + 1)) : 0)
      offset = skipSubBlocks(offset + 1) // LZW minimum code size, then the data
    } else {
      return null
    }
    if (offset < 0) return null
  }
  return null
}

function webpSize(b: Buffer): ImageHeaderSize | null {
  if (b.length < 30) return null
  const chunk = b.toString('latin1', 12, 16)
  if (chunk === 'VP8X') {
    return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) }
  }
  if (chunk === 'VP8L') {
    if (b[20] !== 0x2f) return null
    const bits = b.readUInt32LE(21)
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
  }
  if (chunk === 'VP8 ') {
    // Frame tag (3 bytes) then start code 9d 01 2a, then 14-bit width and height
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null
    return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff }
  }
  return null
}

function bmpSize(b: Buffer): ImageHeaderSize | null {
  if (b.length < 26) return null
  const dibSize = b.readUInt32LE(14)
  if (dibSize === 12) return { width: b.readUInt16LE(18), height: b.readUInt16LE(20) } // BITMAPCOREHEADER
  if (dibSize < 40) return null
  return { width: Math.abs(b.readInt32LE(18)), height: Math.abs(b.readInt32LE(22)) } // height < 0: top-down
}

/**
 * AVIF/HEIC: the largest `ispe` (image spatial extents) box wins. A file can carry several (tiles of
 * a grid, thumbnails, a decoy before the real one). This is not a reliable bound on coded image
 * dimensions and must not authorize a preview decode. Returns `null` when traversal exceeds its budget.
 */
function isoBmffSize(b: Buffer): ImageHeaderSize | null {
  // box: size(4) 'ispe'(4) version+flags(4) width(4) height(4)
  let best: ImageHeaderSize | null = null
  let hits = 0
  let at = b.indexOf('ispe', 0, 'latin1')
  while (at >= 0) {
    if (++hits > 4096) return null
    if (at >= 4 && at + 16 <= b.length && b.readUInt32BE(at - 4) >= 20) {
      const width = b.readUInt32BE(at + 8)
      const height = b.readUInt32BE(at + 12)
      if (!best || width * height > best.width * best.height) best = { width, height }
    }
    at = b.indexOf('ispe', at + 4, 'latin1')
  }
  return best
}

export type ImageHeaderKind = 'png' | 'jpeg' | 'gif' | 'webp' | 'bmp' | 'isobmff'

/** The format named by the first bytes of `head`, or `null` when they carry no known image signature. */
export function detectImageHeaderKind(head: Buffer): ImageHeaderKind | null {
  if (head.length >= 8 && PNG_SIGNATURE.every((v, i) => head[i] === v)) return 'png'
  if (head.length >= 2 && head[0] === 0xff && head[1] === 0xd8) return 'jpeg'
  if (head.length >= 4 && head.toString('latin1', 0, 4) === 'GIF8') return 'gif'
  if (head.length >= 12 && head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP') return 'webp'
  if (head.length >= 2 && head[0] === 0x42 && head[1] === 0x4d) return 'bmp'
  if (head.length >= 12 && head.toString('latin1', 4, 8) === 'ftyp') return 'isobmff'
  return null
}

/** Dimensions from the header bytes in `head` (the start of the file), or `null` when unknown/unsupported. */
export function parseImageHeaderSize(head: Buffer): ImageHeaderSize | null {
  let size: ImageHeaderSize | null = null
  switch (detectImageHeaderKind(head)) {
    case 'png': size = pngSize(head); break
    case 'jpeg': size = jpegSize(head); break
    case 'gif': size = gifSize(head); break
    case 'webp': size = webpSize(head); break
    case 'bmp': size = bmpSize(head); break
    case 'isobmff': size = isoBmffSize(head); break
    default: break
  }
  return size && size.width > 0 && size.height > 0 ? size : null
}

/** Frames can follow far into a GIF; scan up to this much of it (the preview source cap). */
const GIF_SCAN_MAX_BYTES = 64 * 1024 * 1024

export interface ImageHeaderRead {
  /** Signature found in the first bytes; `null` when the file isn't a recognised image format. */
  kind: ImageHeaderKind | null
  /** Header dimensions; `null` when the kind is unknown or the size can't be read from the header. */
  size: ImageHeaderSize | null
}

/**
 * Read the first bytes of an image: which format it claims to be and the dimensions its header gives.
 * Pass an already verified handle to read from that exact file (it is left open); a path is opened
 * and closed here. Pass the file's bytes to check exactly the bytes a decoder will get.
 */
export async function readImageHeader(source: string | FileHandle | Buffer): Promise<ImageHeaderRead> {
  // Bytes already read: scan all of them, so a size past the first 512 KB still counts
  if (Buffer.isBuffer(source)) return { kind: detectImageHeaderKind(source), size: parseImageHeaderSize(source) }
  const owned = typeof source === 'string'
  const handle = owned ? await open(source, 'r') : source
  try {
    let buf = Buffer.alloc(IMAGE_HEADER_READ_BYTES)
    let { bytesRead } = await handle.read(buf, 0, buf.length, 0)
    let head = buf.subarray(0, bytesRead)
    const kind = detectImageHeaderKind(head)
    if (kind === 'gif' && bytesRead === buf.length) {
      // A later frame can be the oversized one: read on, as far as the source cap allows
      const { size } = await handle.stat()
      const want = Math.min(size, GIF_SCAN_MAX_BYTES)
      if (want > buf.length) {
        buf = Buffer.alloc(want)
        ;({ bytesRead } = await handle.read(buf, 0, want, 0))
        head = buf.subarray(0, bytesRead)
      }
    }
    return { kind, size: parseImageHeaderSize(head) }
  } finally {
    if (owned) await handle.close()
  }
}

/** Read the first bytes of `path` and return its header dimensions (`null` when not recognised). */
export async function readImageHeaderSize(path: string): Promise<ImageHeaderSize | null> {
  return (await readImageHeader(path)).size
}
