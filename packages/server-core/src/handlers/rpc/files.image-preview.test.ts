/**
 * file:readImagePreview through the real handler: path guards, clamp, errors and caching.
 * (Config-secret refusal is covered with the other read channels in
 * handlers/__tests__/validate-file-path-config-secrets.test.ts; the Private lock in private-guards.test.ts.)
 */
import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { RPC_CHANNELS, type ImagePreviewResult } from '@craft-agent/shared/protocol'
import type { HandlerFn, RpcServer } from '../../transport/types'
import type { HandlerDeps } from '../handler-deps'
import { createHeadlessPlatform } from '../../runtime/platform-headless'
import { registerFilesHandlers, HANDLED_CHANNELS } from './files'

const dir = mkdtempSync(join(tmpdir(), 'image-preview-rpc-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const real = createHeadlessPlatform().imageProcessor
let metadataCalls = 0
/** When set, getMetadata reports this instead of the real answer: a decoder that sees more than the header says. */
let metadataOverride: { width: number; height: number } | null = null
const loggedWarnings: unknown[][] = []
const loggedErrors: unknown[][] = []
const processCalls: Array<{ resize?: { width: number; height: number }; format?: string }> = []
const handlers = new Map<string, HandlerFn>()
const server: RpcServer = {
  handle(channel, handler) { handlers.set(channel, handler) },
  push() {},
  async invokeClient() { return undefined },
  hasClientCapability() { return false },
  findClientsWithCapability() { return [] },
}
const deps = {
  platform: {
    logger: { debug() {}, info() {}, warn: (...a: unknown[]) => { loggedWarnings.push(a) }, error: (...a: unknown[]) => { loggedErrors.push(a) } },
    imageProcessor: {
      metadataIsHeaderOnly: true,
      getMetadata: (b: Buffer) => { metadataCalls++; return metadataOverride ? Promise.resolve(metadataOverride) : real.getMetadata(b) },
      process: (input: Buffer | string, opts?: Parameters<typeof real.process>[1]) => { processCalls.push({ resize: opts?.resize, format: opts?.format }); return real.process(input, opts) },
    },
  },
  sessionManager: { async waitForSessionsLoaded() {}, async waitForInit() {}, getSessions: () => [] },
} as unknown as HandlerDeps
registerFilesHandlers(server, deps)

const ctx = { clientId: 'renderer', workspaceId: undefined, webContentsId: undefined } as never
const call = (...args: unknown[]) => handlers.get(RPC_CHANNELS.file.READ_IMAGE_PREVIEW)!(ctx, ...args) as Promise<ImagePreviewResult>

async function png(name: string, width: number, height: number): Promise<string> {
  const path = join(dir, name)
  const raw = Buffer.alloc(width * height * 3)
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 7919 + (i >> 5)) & 0xff
  writeFileSync(path, await sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer())
  return path
}

describe('file:readImagePreview handler', () => {
  it('generates thumbnails only for safely bounded image bytes', async () => {
    const callThumbnail = handlers.get(RPC_CHANNELS.file.GENERATE_THUMBNAIL)!
    const before = processCalls.length
    expect(await callThumbnail(ctx, Buffer.from('not an image').toString('base64'), 'image/png')).toBeNull()
    expect(processCalls.length).toBe(before)
    const source = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer()
    expect(typeof await callThumbnail(ctx, source.toString('base64'), 'image/png')).toBe('string')
    expect(processCalls.length).toBe(before + 1)
    metadataOverride = { width: 100000, height: 100000 }
    try {
      expect(await callThumbnail(ctx, source.toString('base64'), 'image/png')).toBeNull()
      expect(processCalls.length).toBe(before + 1)
    } finally {
      metadataOverride = null
    }
  })

  it('refuses an oversized PNG header before either image processor method', async () => {
    const bytes = Buffer.alloc(33)
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]).copy(bytes)
    bytes.writeUInt32BE(16000, 16)
    bytes.writeUInt32BE(16000, 20)
    bytes[24] = 8
    bytes[25] = 2
    const before = [processCalls.length, metadataCalls]
    expect(await handlers.get(RPC_CHANNELS.file.GENERATE_THUMBNAIL)!(ctx, bytes.toString('base64'), 'image/png')).toBeNull()
    expect([processCalls.length, metadataCalls]).toEqual(before)
  })

  it('omits file paths and basenames from read failure logs', async () => {
    const missing = join(dir, 'private-basename-missing.txt')
    loggedErrors.length = 0
    for (const channel of [RPC_CHANNELS.file.READ, RPC_CHANNELS.file.READ_DATA_URL, RPC_CHANNELS.file.READ_BINARY, RPC_CHANNELS.file.READ_ATTACHMENT, RPC_CHANNELS.file.READ_USER_ATTACHMENT]) {
      try { await handlers.get(channel)!(ctx, missing) } catch {}
    }
    expect(loggedErrors.length).toBeGreaterThan(0)
    expect(JSON.stringify(loggedErrors)).not.toContain(missing)
    expect(JSON.stringify(loggedErrors)).not.toContain('private-basename-missing')
  })

  it('keeps user attachment content when thumbnail decoding is refused', async () => {
    const path = join(dir, 'fallback.png')
    const bytes = Buffer.from('not an image')
    writeFileSync(path, bytes)
    const before = processCalls.length
    const attachment = await handlers.get(RPC_CHANNELS.file.READ_USER_ATTACHMENT)!(ctx, path) as { base64: string; thumbnailBase64?: string }
    expect(attachment.base64).toBe(bytes.toString('base64'))
    expect(attachment.thumbnailBase64).toBeUndefined()
    expect(processCalls.length).toBe(before)
  })
  it('is registered as a handled channel', () => {
    expect(HANDLED_CHANNELS).toContain(RPC_CHANNELS.file.READ_IMAGE_PREVIEW)
    expect(handlers.has(RPC_CHANNELS.file.READ_IMAGE_PREVIEW)).toBe(true)
  })

  it('defaults to 720 px and reports source dimensions', async () => {
    const path = await png('default.png', 1500, 1000)
    const result = await call(path)
    expect(Math.max(result.width, result.height)).toBe(720)
    expect([result.sourceWidth, result.sourceHeight]).toEqual([1500, 1000])
    expect(result.dataUrl.startsWith(`data:${result.mime};base64,`)).toBe(true)
  })

  it('honours the clamp: a tiny request becomes 64 px, a huge one 1280 px, junk the default', async () => {
    const path = await png('clamp.png', 2000, 2000)
    expect((await call(path, 1)).width).toBe(64)
    expect((await call(path, 10_000_000)).width).toBe(1280)
    expect((await call(path, 'big')).width).toBe(720)
    expect((await call(path, NaN)).width).toBe(720)
    expect((await call(path, 200)).width).toBe(256) // snapped up to the next step
  })

  it('serves a repeat request from the cache without decoding again', async () => {
    const path = await png('cache.png', 1400, 1400)
    const first = await call(path, 500)
    const before = processCalls.length
    expect(await call(path, 500)).toEqual(first)
    expect(processCalls.length).toBe(before)
    await call(path, 501) // snaps to the same 720 step as 500: still one cache entry
    expect(processCalls.length).toBe(before)
    await call(path, 100) // a different step is another entry
    expect(processCalls.length).toBe(before + 1)
  })

  it('refuses an over-cap image (16000x16000) in well under a second, before any decode, with an IMAGE_TOO_LARGE code', async () => {
    // A valid PNG header declaring 256 MP; the body never matters because nothing may decode it
    const path = join(dir, 'bomb.png')
    const ihdr = Buffer.alloc(13)
    ihdr.writeUInt32BE(16000, 0); ihdr.writeUInt32BE(16000, 4); ihdr.writeUInt8(8, 8); ihdr.writeUInt8(2, 9)
    const chunk = (type: string, data: Buffer) => {
      const out = Buffer.alloc(12 + data.length)
      out.writeUInt32BE(data.length, 0); out.write(type, 4, 'latin1'); data.copy(out, 8)
      return out
    }
    writeFileSync(path, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', Buffer.alloc(64)), chunk('IEND', Buffer.alloc(0))]))
    const processBefore = processCalls.length
    const metaBefore = metadataCalls
    loggedWarnings.length = 0
    for (const size of [64, 100, 256, 720, 1000, 1280]) {
      const started = performance.now()
      const error = await call(path, size).then(() => null, (e: unknown) => e as { code?: string; message: string })
      expect(performance.now() - started).toBeLessThan(1000)
      expect(error?.code).toBe('IMAGE_TOO_LARGE')
      expect(error?.message).not.toContain(dir)
    }
    expect(processCalls.length).toBe(processBefore)
    expect(metadataCalls).toBe(metaBefore)
    // The log names the extension, never the path
    expect(loggedWarnings.length).toBeGreaterThan(0)
    expect(JSON.stringify(loggedWarnings)).not.toContain(dir)
    expect(JSON.stringify(loggedWarnings)).toContain('.png')
  })

  it('accepts an image just under the cap and refuses one just over it (by pixel count, not by edge)', async () => {
    const wide = join(dir, 'wide.png') // 20000 x 1500 = 30 MP: long edge is huge, pixel count is fine
    const over = join(dir, 'over.png') // 7000 x 6000 = 42 MP
    for (const [path, w, h] of [[wide, 20000, 1500], [over, 7000, 6000]] as const) {
      const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr.writeUInt8(8, 8); ihdr.writeUInt8(2, 9)
      const head = Buffer.alloc(33)
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).copy(head)
      head.write('IHDR', 12, 'latin1'); ihdr.copy(head, 16)
      writeFileSync(path, head)
    }
    expect((await call(over).then(() => null, (e: { code?: string }) => e))?.code).toBe('IMAGE_TOO_LARGE')
    // Under the cap it proceeds to the decoder, which rejects this header-only stub as invalid: not IMAGE_TOO_LARGE
    const underError = await call(wide).then(() => null, (e: { code?: string; message: string }) => e)
    expect(underError?.code).not.toBe('IMAGE_TOO_LARGE')
  })

  it('still runs the path guards first: an over-cap file outside the allowed directories is access-denied, not IMAGE_TOO_LARGE', async () => {
    await expect(call('/etc/hostname')).rejects.toThrow('Access denied')
  })

  it('refuses a path outside the allowed directories, and a relative path', async () => {
    await expect(call('/etc/hostname')).rejects.toThrow('Failed to read image preview: Access denied')
    await expect(call('relative/pic.png')).rejects.toThrow('Failed to read image preview')
  })

  it('fails cleanly for a file that is not an image, a directory and a missing file', async () => {
    const text = join(dir, 'notes.txt')
    writeFileSync(text, 'hello')
    await expect(call(text)).rejects.toThrow('IMAGE_PREVIEW_UNSUPPORTED: Not a valid image')
    await expect(call(dir)).rejects.toThrow('Failed to read image preview')
    await expect(call(join(dir, 'nope.png'))).rejects.toThrow('Failed to read image preview')
  })
})

// ---------------------------------------------------------------------------------------------
// Header understates the real size (crafted files), through both preview channels
// ---------------------------------------------------------------------------------------------

const callSmall = (...args: unknown[]) => handlers.get(RPC_CHANNELS.file.READ_PREVIEW_DATA_URL)!(ctx, ...args) as Promise<string>
type Failure = { code?: string; message: string }
const failure = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as Failure)

function box(type: string, payload: Buffer): Buffer { const b = Buffer.alloc(8 + payload.length); b.writeUInt32BE(b.length, 0); b.write(type, 4, 'latin1'); payload.copy(b, 8); return b }
function ispe(w: number, h: number): Buffer { const p = Buffer.alloc(12); p.writeUInt32BE(w, 4); p.writeUInt32BE(h, 8); return box('ispe', p) }
function ftyp(brand: string): Buffer { return box('ftyp', Buffer.concat([Buffer.from(brand, 'latin1'), Buffer.alloc(4), Buffer.from(brand, 'latin1')])) }
function patchedJpeg(jpeg: Buffer, w: number, h: number): Buffer {
  const out = Buffer.from(jpeg)
  for (let o = 2; o + 9 < out.length; ) {
    const m = out[o + 1]!
    if (m >= 0xc0 && m <= 0xc2) { out.writeUInt16BE(h, o + 5); out.writeUInt16BE(w, o + 7); return out }
    o += 2 + out.readUInt16BE(o + 2)
  }
  throw new Error('no SOF')
}
const afterFirstSegment = (jpeg: Buffer) => 2 + 2 + jpeg.readUInt16BE(4)

describe('crafted files whose header understates their size', () => {
  const channels = [['file:readImagePreview', call], ['file:readPreviewDataUrl', callSmall]] as const

  function crafted(): Array<[string, Buffer]> {
    const gif = Buffer.concat([
      Buffer.from('GIF89a'), Buffer.from([1, 0, 1, 0, 0, 0, 0]), // 1x1 logical screen, no colour table
      Buffer.from([0x2c, 0, 0, 0, 0]), Buffer.from([0x80, 0x3e, 0x80, 0x3e, 0]), // frame 16000x16000
      Buffer.from([0x02, 0x02, 0x4c, 0x01, 0x00, 0x3b]),
    ])
    return [
      ['gif-frame-bomb.gif', gif],
      ['avif-decoy.avif', Buffer.concat([ftyp('avif'), box('meta', Buffer.concat([Buffer.alloc(4), ispe(512, 512), ispe(20000, 20000)]))])],
      ['heic-decoy.heic', Buffer.concat([ftyp('heic'), box('meta', Buffer.concat([Buffer.alloc(4), ispe(512, 512), ispe(20000, 20000)]))])],
    ]
  }

  it('the crafted GIF fixture is the 29-byte file from the report', () => {
    const gif = crafted()[0]![1]
    expect(gif.length).toBe(29)
  })

  for (const [channel, invoke] of channels) {
    it(`${channel}: refuses a normal AVIF before processing`, async () => {
      const before = [metadataCalls, processCalls.length]
      const path = join(dir, `${channel.replace(':', '-')}-normal.avif`)
      writeFileSync(path, await sharp({ create: { width: 2, height: 2, channels: 3, background: 'white' } }).avif({ effort: 0 }).toBuffer())
      const error = await failure(invoke(path))
      expect(error).not.toBeNull()
      if (channel === 'file:readImagePreview') expect(error?.code).toBe('IMAGE_PREVIEW_UNSUPPORTED')
      expect([metadataCalls, processCalls.length]).toEqual(before)
    })
    it(`${channel}: refuses ICO and TIFF before reaching the processor`, async () => {
      const before = [metadataCalls, processCalls.length]
      for (const [name, bytes] of [
        ['icon.ico', Buffer.from([0, 0, 1, 0, 1, 0, 1, 1, 0, 0, 1, 0, 32, 0, 4, 0, 0, 0, 22, 0, 0, 0, 0, 0, 0, 0])],
        ['header-only.ico', Buffer.concat([Buffer.from([0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 1, 0, 32, 0, 24, 0, 0, 0, 22, 0, 0, 0]), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0x40, 0, 0, 0, 0x40, 0])])],
        ['image.tiff', Buffer.from([0x49, 0x49, 0x2a, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0])],
      ] as const) {
        const path = join(dir, `${channel.replace(':', '-')}-${name}`)
        writeFileSync(path, bytes)
        expect(await failure(invoke(path))).not.toBeNull()
      }
      expect([metadataCalls, processCalls.length]).toEqual(before)
    })
    it(`${channel}: refuses the GIF with a 1x1 screen and a 16000x16000 frame, and the AVIF/HEIC with a small ispe before a huge one, before any decode`, async () => {
      const processBefore = processCalls.length
      const metaBefore = metadataCalls
      for (const [name, bytes] of crafted()) {
        const path = join(dir, `${channel.replace(':', '-')}-${name}`)
        writeFileSync(path, bytes)
        const started = performance.now()
        const error = await failure(invoke(path))
        expect(performance.now() - started).toBeLessThan(1000)
        if (name.endsWith('.gif')) expect(error?.code).toBe('IMAGE_TOO_LARGE')
        else expect(error?.message).toContain('Unsupported image format')
      }
      expect(processCalls.length).toBe(processBefore)
      expect(metadataCalls).toBe(metaBefore)
    })

    it(`${channel}: refuses a JPEG with junk bytes before its (huge) SOF`, async () => {
      const base = patchedJpeg(await sharp({ create: { width: 10, height: 10, channels: 3, background: '#c81e5a' } }).jpeg().toBuffer(), 16000, 16000)
      const at = afterFirstSegment(base)
      const path = join(dir, `${channel.replace(':', '-')}-junk.jpg`)
      writeFileSync(path, Buffer.concat([base.subarray(0, at), Buffer.from('junk between markers'), base.subarray(at)]))
      const processBefore = processCalls.length
      expect((await failure(invoke(path)))?.code).toBe('IMAGE_TOO_LARGE')
      expect(processCalls.length).toBe(processBefore)
    })

    it(`${channel}: refuses a JPEG that starts FF D8 00, and one whose FF 00 length jumps over the real SOF to a 1x1 decoy`, async () => {
      const sof = (w: number, h: number) => { const b = Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, 0, 0, 0, 0, 0x01, 0x01, 0x11, 0x00]); b.writeUInt16BE(h, 5); b.writeUInt16BE(w, 7); return b }
      const files: Array<[string, Buffer]> = [
        ['soi-zero.jpg', Buffer.concat([Buffer.from([0xff, 0xd8, 0x00]), sof(30000, 30000)])],
        ['stuffed-zero.jpg', Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x00, 0x0f]), sof(30000, 30000), sof(1, 1)])],
      ]
      const processBefore = processCalls.length
      for (const [name, bytes] of files) {
        const path = join(dir, `${channel.replace(':', '-')}-${name}`)
        writeFileSync(path, bytes)
        expect((await failure(invoke(path)))?.code).toBe('IMAGE_TOO_LARGE')
      }
      expect(processCalls.length).toBe(processBefore)
    })

    it(`${channel}: refuses (does not pass on) a JPEG whose oversized SOF is more than 512 KB in`, async () => {
      const base = patchedJpeg(await sharp({ create: { width: 10, height: 10, channels: 3, background: '#c81e5a' } }).jpeg().toBuffer(), 16000, 16000)
      const app = Buffer.alloc(2 + 60000); app[0] = 0xff; app[1] = 0xe1; app.writeUInt16BE(60000, 2)
      const far = Buffer.concat([base.subarray(0, 2), ...Array.from({ length: 10 }, () => app), base.subarray(2)])
      expect(far.length).toBeGreaterThan(512 * 1024)
      const path = join(dir, `${channel.replace(':', '-')}-far.jpg`)
      writeFileSync(path, far)
      const processBefore = processCalls.length
      // The cap is checked on the whole file that is decoded, so the far SOF is found and counted
      expect((await failure(invoke(path)))?.code).toBe('IMAGE_TOO_LARGE')
      expect(processCalls.length).toBe(processBefore)
    })

    it(`${channel}: a normal PNG, JPEG, GIF and WebP still preview`, async () => {
      const make = (fmt: 'png' | 'jpeg' | 'gif' | 'webp' | 'avif') => sharp({ create: { width: 300, height: 200, channels: 3, background: '#2a7fff' } })[fmt]().toBuffer()
      for (const fmt of ['png', 'jpeg', 'gif', 'webp'] as const) {
        const path = join(dir, `${channel.replace(':', '-')}-ok.${fmt}`)
        writeFileSync(path, await make(fmt))
        const result = await invoke(path)
        expect(typeof result === 'string' ? result : result.dataUrl).toMatch(/^data:image\//)
      }
    })

    it(`${channel}: refuses when the decoder reports more pixels than the header (post-metadata check), without running process`, async () => {
      const path = join(dir, `${channel.replace(':', '-')}-liar.png`)
      writeFileSync(path, await sharp({ create: { width: 40, height: 40, channels: 3, background: '#000' } }).png().toBuffer())
      metadataOverride = { width: 20000, height: 20000 }
      try {
        const processBefore = processCalls.length
        expect((await failure(invoke(path)))?.code).toBe('IMAGE_TOO_LARGE')
        expect(processCalls.length).toBe(processBefore)
      } finally {
        metadataOverride = null
      }
    })
  }

  it('readPreviewDataUrl refuses SVG at the processor boundary', async () => {
    const path = join(dir, 'vector.svg')
    writeFileSync(path, '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="#f00"/></svg>')
    await expect(callSmall(path)).rejects.toThrow('Not a valid image')
  })
})

describe('preview failures are logged without the path', () => {
  it('logs the error code and extension for a missing file, and never the directory or file name', async () => {
    loggedErrors.length = 0
    const missing = join(dir, 'secret-name-of-private-session.png')
    await expect(call(missing)).rejects.toThrow('Failed to read image preview')
    await expect(callSmall(missing)).rejects.toThrow('Failed to read file preview')
    expect(loggedErrors.length).toBe(2)
    const logged = JSON.stringify(loggedErrors)
    expect(logged).not.toContain(dir)
    expect(logged).not.toContain('secret-name-of-private-session')
    expect(logged).toContain('ENOENT')
    expect(logged).toContain('.png')
  })
})
