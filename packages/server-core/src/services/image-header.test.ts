import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { detectImageHeaderKind, parseImageHeaderSize, readImageHeader, readImageHeaderSize } from './image-header'
import { IMAGE_PREVIEW_MAX_PIXELS, assertImagePixelsWithinLimit, isImageTooLargeError } from './image-preview'

const dir = mkdtempSync(join(tmpdir(), 'image-header-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const solid = (w: number, h: number) =>
  sharp({ create: { width: w, height: h, channels: 3, background: { r: 200, g: 30, b: 90 } } })

describe('parseImageHeaderSize', () => {
  it('reads PNG, JPEG, GIF and WebP written by sharp', async () => {
    const png = await solid(123, 45).png().toBuffer()
    const jpeg = await solid(321, 99).jpeg().toBuffer()
    const progressive = await solid(77, 55).jpeg({ progressive: true }).toBuffer()
    const gif = await solid(31, 17).gif().toBuffer()
    const webp = await solid(65, 33).webp().toBuffer()
    const webpLossless = await solid(40, 22).webp({ lossless: true }).toBuffer()
    expect(parseImageHeaderSize(png)).toEqual({ width: 123, height: 45 })
    expect(parseImageHeaderSize(jpeg)).toEqual({ width: 321, height: 99 })
    expect(parseImageHeaderSize(progressive)).toEqual({ width: 77, height: 55 })
    expect(parseImageHeaderSize(gif)).toEqual({ width: 31, height: 17 })
    expect(parseImageHeaderSize(webp)).toEqual({ width: 65, height: 33 })
    expect(parseImageHeaderSize(webpLossless)).toEqual({ width: 40, height: 22 })
  })

  it('reads BMP (bottom-up and top-down) and AVIF', async () => {
    const bmp = Buffer.alloc(54)
    bmp.write('BM', 0, 'latin1'); bmp.writeUInt32LE(40, 14); bmp.writeInt32LE(300, 18); bmp.writeInt32LE(-200, 22)
    expect(parseImageHeaderSize(bmp)).toEqual({ width: 300, height: 200 })
    const avif = await solid(48, 24).avif({ effort: 0 }).toBuffer()
    expect(parseImageHeaderSize(avif)).toEqual({ width: 48, height: 24 })
  })

  it('finds a JPEG size after a large APP segment', async () => {
    const jpeg = await solid(10, 10).jpeg().toBuffer()
    const app = Buffer.alloc(2 + 2 + 60000); app[0] = 0xff; app[1] = 0xe1; app.writeUInt16BE(60002, 2)
    const padded = Buffer.concat([jpeg.subarray(0, 2), app, jpeg.subarray(2)])
    expect(parseImageHeaderSize(padded)).toEqual({ width: 10, height: 10 })
  })

  it('returns null for text, truncated and zero-sized headers', () => {
    expect(parseImageHeaderSize(Buffer.from('hello world, not an image'))).toBeNull()
    expect(parseImageHeaderSize(Buffer.alloc(0))).toBeNull()
    expect(parseImageHeaderSize(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]))).toBeNull()
    expect(parseImageHeaderSize(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]))).toBeNull()
    expect(parseImageHeaderSize(Buffer.from('GIF89a\0\0\0\0'))).toBeNull() // 0x0
  })
})

/** GIF with a 1x1 logical screen and one image descriptor of `w`x`h` at (`left`, `top`). */
function gifWithFrame(w: number, h: number, left = 0, top = 0): Buffer {
  const head = Buffer.alloc(13); head.write('GIF89a', 0, 'latin1'); head.writeUInt16LE(1, 6); head.writeUInt16LE(1, 8)
  const desc = Buffer.alloc(10); desc[0] = 0x2c; desc.writeUInt16LE(left, 1); desc.writeUInt16LE(top, 3); desc.writeUInt16LE(w, 5); desc.writeUInt16LE(h, 7)
  return Buffer.concat([head, desc, Buffer.from([0x02, 0x02, 0x4c, 0x01, 0x00, 0x3b])])
}

/** A box: size, type, payload. */
const box = (type: string, payload: Buffer) => { const b = Buffer.alloc(8 + payload.length); b.writeUInt32BE(b.length, 0); b.write(type, 4, 'latin1'); payload.copy(b, 8); return b }
const ispe = (w: number, h: number) => { const p = Buffer.alloc(12); p.writeUInt32BE(w, 4); p.writeUInt32BE(h, 8); return box('ispe', p) }
const ftyp = (brand: string) => box('ftyp', Buffer.concat([Buffer.from(brand, 'latin1'), Buffer.alloc(4), Buffer.from(brand, 'latin1')]))

/** Rewrite the SOF dimensions of a JPEG (height, width). */
function patchJpegSof(jpeg: Buffer, w: number, h: number): Buffer {
  const out = Buffer.from(jpeg)
  for (let o = 2; o + 9 < out.length; ) {
    const m = out[o + 1]!
    if (m >= 0xc0 && m <= 0xc2) { out.writeUInt16BE(h, o + 5); out.writeUInt16BE(w, o + 7); return out }
    o += 2 + out.readUInt16BE(o + 2)
  }
  throw new Error('no SOF')
}
/** Insert `extra` right after the first (APP0/JFIF) segment, i.e. before the SOF. */
function insertBeforeSof(jpeg: Buffer, extra: Buffer): Buffer {
  const at = 2 + 2 + jpeg.readUInt16BE(4)
  return Buffer.concat([jpeg.subarray(0, at), extra, jpeg.subarray(at)])
}
const appSegment = (len: number) => { const s = Buffer.alloc(2 + len); s[0] = 0xff; s[1] = 0xe1; s.writeUInt16BE(len, 2); return s }

describe('GIF: the frame can outgrow the logical screen', () => {
  it('refuses incomplete traversal and excessive frame counts', () => {
    const gif = gifWithFrame(1, 1)
    expect(parseImageHeaderSize(gif.subarray(0, -1))).toBeNull()
    expect(parseImageHeaderSize(Buffer.concat([gif.subarray(0, 13), ...Array(4097).fill(gif.subarray(13, -1)), Buffer.from([0x3b])]))).toBeNull()
    const blocks = Buffer.alloc(200002, 1); blocks[blocks.length - 1] = 0
    expect(parseImageHeaderSize(Buffer.concat([gif.subarray(0, 13), Buffer.from([0x21, 0xfe]), blocks, Buffer.from([0x3b])]))).toBeNull()
  })
  it('reports the 16000x16000 frame of a GIF whose screen says 1x1 (a 29-byte file)', () => {
    const gif = gifWithFrame(16000, 16000)
    expect(gif.length).toBeLessThan(40)
    expect(parseImageHeaderSize(gif)).toEqual({ width: 16000, height: 16000 })
  })

  it('counts the frame offset, takes the max over frames, and keeps the screen size when it is larger', () => {
    expect(parseImageHeaderSize(gifWithFrame(100, 50, 7000, 3))).toEqual({ width: 7100, height: 53 })
    const two = Buffer.concat([gifWithFrame(10, 10).subarray(0, -1), gifWithFrame(9000, 9000).subarray(13)])
    expect(parseImageHeaderSize(two)).toEqual({ width: 9000, height: 9000 })
    const screen = Buffer.from(gifWithFrame(10, 10)); screen.writeUInt16LE(640, 6); screen.writeUInt16LE(480, 8)
    expect(parseImageHeaderSize(screen)).toEqual({ width: 640, height: 480 })
  })

  it('still reads real GIFs, animated or not, and one with a global colour table', async () => {
    const gif = await solid(31, 17).gif().toBuffer()
    expect(parseImageHeaderSize(gif)).toEqual({ width: 31, height: 17 })
    const frames = await sharp(Buffer.alloc(20 * 60 * 3, 128), { raw: { width: 20, height: 60, channels: 3 } }).gif().toBuffer()
    expect(parseImageHeaderSize(frames)).toEqual({ width: 20, height: 60 })
  })

  it('refuses an oversized GIF frame before decoding', async () => {
    const path = join(dir, 'frame-bomb.gif')
    writeFileSync(path, gifWithFrame(16000, 16000))
    const error = await assertImagePixelsWithinLimit(path).then(() => null, (e) => e)
    expect(error?.code).toBe('IMAGE_TOO_LARGE')
  })
})

describe('AVIF/HEIC: the largest ispe wins', () => {
  it('refuses an ISO scan that exceeds the hit budget', () => {
    expect(parseImageHeaderSize(Buffer.concat([ftyp('avif'), ispe(1, 1), Buffer.from('ispe'.repeat(4096))]))).toBeNull()
  })
  it('reads a small ispe placed before a huge one as the huge one', () => {
    for (const brand of ['avif', 'heic']) {
      const file = Buffer.concat([ftyp(brand), box('meta', Buffer.concat([Buffer.alloc(4), ispe(512, 512), ispe(20000, 20000)]))])
      expect(parseImageHeaderSize(file)).toEqual({ width: 20000, height: 20000 })
    }
  })

  it('reads a tiled HEIC as its full size, not a tile', () => {
    const file = Buffer.concat([ftyp('heic'), box('meta', Buffer.concat([Buffer.alloc(4), ispe(512, 512), ispe(512, 512), ispe(4032, 3024)]))])
    expect(parseImageHeaderSize(file)).toEqual({ width: 4032, height: 3024 })
  })

  it('ignores an ispe-looking string that is not a box', () => {
    const file = Buffer.concat([ftyp('avif'), Buffer.from('xispe\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0'), box('meta', Buffer.concat([Buffer.alloc(4), ispe(64, 64)]))])
    expect(parseImageHeaderSize(file)?.width).toBeLessThanOrEqual(64)
  })
})

describe('JPEG: tolerate what libjpeg tolerates', () => {
  it('finds a SOF behind junk bytes between segments', async () => {
    const jpeg = patchJpegSof(await solid(10, 10).jpeg().toBuffer(), 16000, 16000)
    const junk = insertBeforeSof(jpeg, Buffer.from('this is not a marker'))
    expect(parseImageHeaderSize(junk)).toEqual({ width: 16000, height: 16000 })
    expect(parseImageHeaderSize(insertBeforeSof(jpeg, Buffer.alloc(7)))).toEqual({ width: 16000, height: 16000 })
  })

  it('returns null (kind still jpeg) when there is no SOF in reach', async () => {
    const jpeg = patchJpegSof(await solid(10, 10).jpeg().toBuffer(), 100, 100)
    const far = Buffer.concat([jpeg.subarray(0, 2), ...Array.from({ length: 10 }, () => appSegment(60000)), jpeg.subarray(2)])
    const path = join(dir, 'far-sof.jpg')
    writeFileSync(path, far)
    expect(far.length).toBeGreaterThan(512 * 1024)
    const read = await readImageHeader(path)
    expect(read).toEqual({ kind: 'jpeg', size: null })
  })
})

/** A baseline SOF0 segment (marker included) for a 1-component image. */
const sof0 = (w: number, h: number) => {
  const b = Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, 0, 0, 0, 0, 0x01, 0x01, 0x11, 0x00])
  b.writeUInt16BE(h, 5); b.writeUInt16BE(w, 7)
  return b
}
/** FF 00 whose "length" field (15) jumps over the real SOF (13 bytes + the 2 length bytes) to a 1x1 decoy SOF. */
const stuffedZeroDecoy = (w: number, h: number) =>
  Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x00, 0x0f]), sof0(w, h), sof0(1, 1)])

describe('JPEG: markers libjpeg skips', () => {
  it('recognises a JPEG that starts FF D8 00 (SOI alone is enough for libjpeg) and measures it', () => {
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0x00]), sof0(30000, 30000)])
    expect(detectImageHeaderKind(jpeg)).toBe('jpeg')
    expect(parseImageHeaderSize(jpeg)).toEqual({ width: 30000, height: 30000 })
  })

  it('does not read a length for FF 00: the real SOF behind it is not skipped for a 1x1 decoy', () => {
    const file = stuffedZeroDecoy(30000, 30000)
    expect(detectImageHeaderKind(file)).toBe('jpeg')
    expect(parseImageHeaderSize(file)).toEqual({ width: 30000, height: 30000 })
  })

  it('also handles FF 00 right after SOI and stacked fill bytes before it', () => {
    const file = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xff, 0xff, 0x00, 0x00, 0x0f]), sof0(30000, 20000), sof0(1, 1)])
    expect(parseImageHeaderSize(file)).toEqual({ width: 30000, height: 20000 })
  })

  it('still treats TEM and RSTn as length-less and returns null when the buffer ends in fill bytes', () => {
    const file = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0x01, 0xff, 0xd0, 0xff, 0x00]), sof0(300, 200)])
    expect(parseImageHeaderSize(file)).toEqual({ width: 300, height: 200 })
    expect(parseImageHeaderSize(Buffer.from([0xff, 0xd8, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]))).toBeNull()
  })
})

describe('detectImageHeaderKind', () => {
  it('names every supported signature and nothing for text', async () => {
    expect(detectImageHeaderKind(await solid(8, 8).png().toBuffer())).toBe('png')
    expect(detectImageHeaderKind(await solid(8, 8).jpeg().toBuffer())).toBe('jpeg')
    expect(detectImageHeaderKind(await solid(8, 8).gif().toBuffer())).toBe('gif')
    expect(detectImageHeaderKind(await solid(8, 8).webp().toBuffer())).toBe('webp')
    expect(detectImageHeaderKind(ftyp('avif'))).toBe('isobmff')
    expect(detectImageHeaderKind(Buffer.from('BM\0\0'))).toBe('bmp')
    expect(detectImageHeaderKind(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull()
  })
})

describe('assertImagePixelsWithinLimit', () => {
  it('passes a normal image and refuses over the cap with IMAGE_TOO_LARGE', async () => {
    const ok = join(dir, 'ok.png')
    writeFileSync(ok, await solid(800, 600).png().toBuffer())
    expect(await readImageHeaderSize(ok)).toEqual({ width: 800, height: 600 })
    expect(await assertImagePixelsWithinLimit(ok)).toEqual({ width: 800, height: 600 })

    const big = join(dir, 'big.gif') // a GIF header is enough: logical screen 10000 x 5000 = 50 MP
    const gif = Buffer.alloc(13); gif.write('GIF89a', 0, 'latin1'); gif.writeUInt16LE(10000, 6); gif.writeUInt16LE(5000, 8)
    writeFileSync(big, gif)
    expect(10000 * 5000).toBeGreaterThan(IMAGE_PREVIEW_MAX_PIXELS)
    const error = await assertImagePixelsWithinLimit(big).then(() => null, (e) => e)
    expect(isImageTooLargeError(error)).toBe(true)
    expect(error.code).toBe('IMAGE_TOO_LARGE')
    expect(error.message).not.toContain(dir)
  })

  it('fails closed on an unreadable header unless allowUnknown is set', async () => {
    const text = join(dir, 'notes.txt')
    writeFileSync(text, 'hello')
    await expect(assertImagePixelsWithinLimit(text)).rejects.toThrow('Not a valid image')
    expect(await assertImagePixelsWithinLimit(text, { allowUnknown: true })).toBeNull()
    const svg = join(dir, 'pic.svg')
    writeFileSync(svg, '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>')
    expect(await assertImagePixelsWithinLimit(svg, { allowUnknown: true })).toBeNull() // unrecognised signature: let the processor have it
  })

  it('allowUnknown does NOT let through a file with a known signature and an unreadable size', async () => {
    for (const [name, bytes] of [
      ['trunc.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0])],
      ['trunc.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00])],
      ['zero.gif', Buffer.from('GIF89a\0\0\0\0\0\0\0')],
    ] as const) {
      const path = join(dir, name)
      writeFileSync(path, bytes)
      await expect(assertImagePixelsWithinLimit(path, { allowUnknown: true })).rejects.toThrow('Not a valid image')
    }
  })
})
