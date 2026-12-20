import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp, { type Sharp } from 'sharp'
import { createHeadlessPlatform } from '../runtime/platform-headless'
import {
  IMAGE_PREVIEW_DEFAULT_SIZE,
  IMAGE_PREVIEW_MAX_SIZE,
  IMAGE_PREVIEW_MIN_SIZE,
  assertImagePixelsWithinLimit,
  buildImagePreview,
  clampImagePreviewSize,
  isImageTooLargeError,
  readImageBytesWithinLimit,
} from './image-preview'
import type { FileHandle } from 'node:fs/promises'

const dir = mkdtempSync(join(tmpdir(), 'image-preview-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const processor = createHeadlessPlatform().imageProcessor

/** Pseudo-random pixels so the files are not trivially compressible. */
function noise(width: number, height: number, channels: 3 | 4): Buffer {
  const data = Buffer.alloc(width * height * channels)
  let seed = 12345
  for (let i = 0; i < data.length; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    data[i] = seed >> 16
  }
  return data
}

async function write(name: string, image: Sharp): Promise<string> {
  const path = join(dir, name)
  writeFileSync(path, await image.toBuffer())
  return path
}

const decode = (dataUrl: string) => Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64')

it('bounds positional reads against the size recorded when the handle was opened', async () => {
  const path = join(dir, 'growing-read')
  writeFileSync(path, 'abc')
  const handle = await open(path, 'r')
  try {
    expect((await readImageBytesWithinLimit(handle, 3, 3)).toString()).toBe('abc')
    await expect(readImageBytesWithinLimit(handle, 2, 3)).rejects.toThrow()
    writeFileSync(path, 'abcd')
    await expect(readImageBytesWithinLimit(handle, 8, 3)).rejects.toThrow('changed')
  } finally {
    await handle.close()
  }
})

describe('clampImagePreviewSize', () => {
  it('defaults, and snaps up to the fixed steps 64/256/720/1280', () => {
    expect(clampImagePreviewSize(undefined)).toBe(IMAGE_PREVIEW_DEFAULT_SIZE)
    expect(clampImagePreviewSize(NaN)).toBe(IMAGE_PREVIEW_DEFAULT_SIZE)
    expect(clampImagePreviewSize('900')).toBe(IMAGE_PREVIEW_DEFAULT_SIZE)
    expect(clampImagePreviewSize(1)).toBe(IMAGE_PREVIEW_MIN_SIZE)
    expect(clampImagePreviewSize(-500)).toBe(IMAGE_PREVIEW_MIN_SIZE)
    expect(clampImagePreviewSize(1_000_000)).toBe(IMAGE_PREVIEW_MAX_SIZE)
    expect(clampImagePreviewSize(Infinity)).toBe(IMAGE_PREVIEW_DEFAULT_SIZE)
    expect(clampImagePreviewSize(64)).toBe(64)
    expect(clampImagePreviewSize(65)).toBe(256)
    expect(clampImagePreviewSize(256)).toBe(256)
    expect(clampImagePreviewSize(300.9)).toBe(720)
    expect(clampImagePreviewSize(721)).toBe(1280)
    expect(clampImagePreviewSize(1280)).toBe(1280)
    // Every size a client can send lands on one of four values, so it can't vary the cache key
    const seen = new Set<number>()
    for (let n = 0; n <= 3000; n++) seen.add(clampImagePreviewSize(n))
    expect([...seen].sort((a, b) => a - b)).toEqual([64, 256, 720, 1280])
  })
})

describe('verified handle input', () => {
  it('builds the preview from the opened file, not from the path it was opened by', async () => {
    const original = await write('handle-a.png', sharp(noise(300, 200, 3), { raw: { width: 300, height: 200, channels: 3 } }).png())
    const handle = await open(original, 'r')
    try {
      // The path now names a different, larger image; the handle still reads the original
      const swapped = await write('handle-b.png', sharp(noise(900, 600, 3), { raw: { width: 900, height: 600, channels: 3 } }).png())
      renameSync(swapped, original)
      const result = await buildImagePreview(handle, 1280, processor)
      expect([result.sourceWidth, result.sourceHeight]).toEqual([300, 200])
      expect(await assertImagePixelsWithinLimit(handle)).toEqual({ width: 300, height: 200 })
    } finally {
      await handle.close()
    }
  })

  it('leaves the handle open for the caller', async () => {
    const path = await write('handle-c.png', sharp(noise(64, 64, 3), { raw: { width: 64, height: 64, channels: 3 } }).png())
    const handle = await open(path, 'r')
    try {
      await buildImagePreview(handle, 256, processor)
      expect((await handle.stat()).isFile()).toBe(true)
    } finally {
      await handle.close()
    }
  })
})

/** A handle over `next()`'s bytes, asked again on every read, as a file rewritten in place between reads would be. */
function rewritingHandle(statSize: number, next: () => Buffer): FileHandle {
  return {
    stat: async () => ({ size: statSize, isFile: () => true }),
    read: async (buf: Buffer, offset: number, length: number, position: number) =>
      ({ bytesRead: next().copy(buf, offset, position, position + length), buffer: buf }),
    readFile: async () => { throw new Error('must read through the bounded reader') },
  } as unknown as FileHandle
}

const pngHeader = (width: number, height: number) => {
  const b = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).copy(b)
  b.write('IHDR', 12, 'latin1')
  b.writeUInt32BE(width, 16)
  b.writeUInt32BE(height, 20)
  return b
}

describe('pixel cap on the bytes that are decoded', () => {
  it('checks and decodes the same bytes when the file is rewritten between reads', async () => {
    const small = await sharp(noise(40, 30, 3), { raw: { width: 40, height: 30, channels: 3 } }).png().toBuffer()
    const bomb = Buffer.concat([pngHeader(16000, 16000), Buffer.alloc(small.length)]).subarray(0, small.length)
    let reads = 0
    const result = await buildImagePreview(rewritingHandle(small.length, () => (reads++ === 0 ? small : bomb)), 256, processor)
    expect([result.sourceWidth, result.sourceHeight]).toEqual([40, 30])
  })

  it('refuses a file that grows past its stat size while it is read', async () => {
    const grown = Buffer.concat([pngHeader(10, 10), Buffer.alloc(1024)])
    await expect(readImageBytesWithinLimit(rewritingHandle(33, () => grown))).rejects.toThrow('Image changed while it was read')
    await expect(readImageBytesWithinLimit(rewritingHandle(2048, () => grown), 1024)).rejects.toThrow('too large')
  })

  it('refuses HEIC even when an oversized ispe follows a small decoy', async () => {
    const box = (type: string, body: Buffer) => {
      const head = Buffer.alloc(8)
      head.writeUInt32BE(8 + body.length)
      head.write(type, 4, 'latin1')
      return Buffer.concat([head, body])
    }
    const ispe = (w: number, h: number) => {
      const b = Buffer.alloc(12)
      b.writeUInt32BE(w, 4)
      b.writeUInt32BE(h, 8)
      return box('ispe', b)
    }
    const path = join(dir, 'decoy.heic')
    writeFileSync(path, Buffer.concat([
      box('ftyp', Buffer.from('heic\0\0\0\0mif1heic', 'latin1')),
      box('free', ispe(100, 100)),
      box('mdat', Buffer.alloc(600 * 1024)),
      box('meta', ispe(16000, 16000)),
    ]))
    const handle = await open(path, 'r')
    try {
      const error = await buildImagePreview(handle, 256, processor).then(() => null, (e) => e)
      expect(error?.message).toContain('Unsupported image format')
    } finally {
      await handle.close()
    }
  })
})

describe('buildImagePreview', () => {
  it('downscales a large opaque PNG to JPEG within maxSize, keeping the aspect ratio and the source size', async () => {
    const path = await write('big-opaque.png', sharp(noise(1600, 900, 3), { raw: { width: 1600, height: 900, channels: 3 } }).png())
    const result = await buildImagePreview(path, 720, processor)
    expect(result.mime).toBe('image/jpeg')
    expect(result.dataUrl.startsWith('data:image/jpeg;base64,')).toBe(true)
    expect(result.sourceWidth).toBe(1600)
    expect(result.sourceHeight).toBe(900)
    expect(result.width).toBe(720)
    expect(Math.abs(result.height - 405)).toBeLessThanOrEqual(1)
    const meta = await sharp(decode(result.dataUrl)).metadata()
    expect(meta.format).toBe('jpeg')
    expect([meta.width, meta.height]).toEqual([result.width, result.height])
  })

  it('keeps transparency by encoding a PNG with alpha as PNG', async () => {
    const rgba = noise(1000, 800, 4)
    for (let i = 3; i < rgba.length; i += 4) rgba[i] = i % 8 === 3 ? 0 : 255
    const path = await write('alpha.png', sharp(rgba, { raw: { width: 1000, height: 800, channels: 4 } }).png())
    const result = await buildImagePreview(path, 500, processor)
    expect(result.mime).toBe('image/png')
    const meta = await sharp(decode(result.dataUrl)).metadata()
    expect(meta.format).toBe('png')
    expect(meta.hasAlpha).toBe(true)
    expect(Math.max(result.width, result.height)).toBe(500)
  })

  it('encodes a JPEG source as JPEG', async () => {
    const path = await write('photo.jpg', sharp(noise(1200, 1200, 3), { raw: { width: 1200, height: 1200, channels: 3 } }).jpeg({ quality: 95 }))
    const result = await buildImagePreview(path, 300, processor)
    expect(result.mime).toBe('image/jpeg')
    expect([result.width, result.height]).toEqual([300, 300])
  })

  it('never upscales: a source smaller than maxSize keeps its own size', async () => {
    // Large file for its size so it is re-encoded rather than passed through
    const path = await write('small-noisy.png', sharp(noise(400, 300, 4), { raw: { width: 400, height: 300, channels: 4 } }).png())
    const result = await buildImagePreview(path, 1280, processor)
    expect([result.width, result.height]).toEqual([400, 300])
    expect([result.sourceWidth, result.sourceHeight]).toEqual([400, 300])
  })

  it('returns the original bytes for a small image that fits', async () => {
    const path = await write('tiny.png', sharp({ create: { width: 32, height: 32, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0.5 } } }).png())
    const original = Buffer.from(await Bun.file(path).arrayBuffer())
    const result = await buildImagePreview(path, 720, processor)
    expect(result.mime).toBe('image/png')
    expect(decode(result.dataUrl).equals(original)).toBe(true)
    expect([result.width, result.height]).toEqual([32, 32])
  })

  it('returns the original when it is smaller than the re-encoded copy', async () => {
    // A flat 600x600 opaque PNG is a few KB; JPEG at q80 is not smaller than it, so the file wins
    const path = await write('flat.png', sharp({ create: { width: 600, height: 600, channels: 3, background: '#336699' } }).png({ compressionLevel: 9 }))
    const original = Buffer.from(await Bun.file(path).arrayBuffer())
    const result = await buildImagePreview(path, 720, processor)
    expect(decode(result.dataUrl).length).toBeLessThanOrEqual(original.length)
    expect([result.width, result.height]).toEqual([600, 600])
  })

  it('is much smaller than the source for a big image', async () => {
    const path = await write('huge.png', sharp(noise(2400, 1600, 3), { raw: { width: 2400, height: 1600, channels: 3 } }).png())
    const sourceBytes = Buffer.from(await Bun.file(path).arrayBuffer()).length
    const result = await buildImagePreview(path, 720, processor)
    expect(result.dataUrl.length).toBeLessThan(sourceBytes / 5)
  })

  it('rejects input that is not an image, cleanly', async () => {
    const text = join(dir, 'notes.txt')
    writeFileSync(text, 'not an image at all')
    await expect(buildImagePreview(text, 720, processor)).rejects.toThrow('Not a valid image')
    const fake = join(dir, 'fake.png')
    writeFileSync(fake, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('garbage')]))
    await expect(buildImagePreview(fake, 720, processor)).rejects.toThrow()
  })

  it('rejects a directory and a missing file', async () => {
    await expect(buildImagePreview(dir, 720, processor)).rejects.toThrow('Not a file')
    await expect(buildImagePreview(join(dir, 'missing.png'), 720, processor)).rejects.toThrow()
  })
})
