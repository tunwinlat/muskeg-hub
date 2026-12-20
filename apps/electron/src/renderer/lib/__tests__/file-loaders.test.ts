import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  clearFileLoaderCaches,
  fileDataUrlLoader,
  isPreviewableRaster,
  loadSessionFilePreview,
  SESSION_FILE_PREVIEW_SIZE,
  loadImagePreview,
  isImageTooLargeError,
  loadInlineImage,
  rethrowReportingPrivateLock,
  setPrivateLockedFileHandler,
} from '../file-loaders'

const locked = () => Object.assign(new Error('PRIVATE_LOCKED: This session is private.'), { code: 'PRIVATE_LOCKED' })

describe('file-loaders', () => {
  const g = globalThis as unknown as { window?: unknown }
  let calls: string[]
  let reported: number
  let failWith: Error | null
  let previewFailWith: Error | null

  beforeEach(() => {
    calls = []
    reported = 0
    failWith = null
    previewFailWith = null
    g.window = {
      electronAPI: {
        readImagePreview: async (path: string, size: number) => {
          calls.push(`inline:${size}:${path}`)
          if (previewFailWith) throw previewFailWith
          if (failWith) throw failWith
          return { dataUrl: `data:inline:${path}`, mime: 'image/jpeg', width: 720, height: 360, sourceWidth: 2880, sourceHeight: 1440 }
        },
        readFileDataUrl: async (path: string) => {
          calls.push(`full:${path}`)
          if (failWith) throw failWith
          return `data:full:${path}`
        },
        readSessionFilePreview: async (sessionId: string, relativePath: string, size: number) => {
          calls.push(`session:${size}:${sessionId}:${relativePath}`)
          if (failWith) throw failWith
          return `data:session:${size}:${sessionId}:${relativePath}`
        },
      },
    }
    setPrivateLockedFileHandler(() => { reported++ })
    clearFileLoaderCaches()
  })
  afterEach(() => {
    setPrivateLockedFileHandler(null)
    delete g.window
  })

  it('caches full-size reads and session-file previews, keeping sessions and sizes apart', async () => {
    expect(await fileDataUrlLoader.load('/s/a.png')).toBe('data:full:/s/a.png')
    await fileDataUrlLoader.load('/s/a.png')
    expect(await loadSessionFilePreview('s1', 'a.png')).toBe('data:session:64:s1:a.png')
    expect(await loadSessionFilePreview('s1', 'a.png', 128)).toBe('data:session:128:s1:a.png')
    expect(await loadSessionFilePreview('s2', 'a.png')).toBe('data:session:64:s2:a.png')
    await loadSessionFilePreview('s1', 'a.png', 64)
    expect(calls).toEqual(['full:/s/a.png', 'session:64:s1:a.png', 'session:128:s1:a.png', 'session:64:s2:a.png'])
    expect(SESSION_FILE_PREVIEW_SIZE).toBe(64)
  })

  it('passes session ids and relative paths with separators through unchanged', async () => {
    expect(await loadSessionFilePreview('s:1', 'dir/a:b "c".png', 64)).toBe('data:session:64:s:1:dir/a:b "c".png')
    expect(calls).toEqual(['session:64:s:1:dir/a:b "c".png'])
  })

  it('reports PRIVATE_LOCKED from either loader and keeps the error for the caller', async () => {
    failWith = locked()
    await expect(fileDataUrlLoader.load('/s/a.png')).rejects.toThrow('PRIVATE_LOCKED')
    await expect(loadSessionFilePreview('s1', 'b.png', 64)).rejects.toThrow('PRIVATE_LOCKED')
    expect(reported).toBe(2)
  })

  it('clearFileLoaderCaches drops cached session-file previews and discards ones in flight (#176)', async () => {
    await loadSessionFilePreview('s1', 'a.png')
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const api = (g.window as { electronAPI: Record<string, unknown> }).electronAPI
    const plain = api.readSessionFilePreview as (s: string, p: string, n: number) => Promise<string>
    api.readSessionFilePreview = async (s: string, p: string, n: number) => { await gate; return plain(s, p, n) }
    const pending = loadSessionFilePreview('s1', 'b.png')
    clearFileLoaderCaches() // Private locked while b was on the wire
    release()
    await expect(pending).rejects.toThrow('LOAD_DISCARDED')
    api.readSessionFilePreview = plain
    calls.length = 0
    await loadSessionFilePreview('s1', 'a.png')
    await loadSessionFilePreview('s1', 'b.png')
    expect(calls).toEqual(['session:64:s1:a.png', 'session:64:s1:b.png'])
    expect(reported).toBe(0)
  })

  it('does not report other failures', async () => {
    failWith = new Error('Request timeout: file:readDataUrl (30000ms)')
    await expect(fileDataUrlLoader.load('/s/a.png')).rejects.toThrow('Request timeout')
    expect(reported).toBe(0)
  })

  it('clearFileLoaderCaches forces the next read to go to the server', async () => {
    await fileDataUrlLoader.load('/s/a.png')
    clearFileLoaderCaches()
    await fileDataUrlLoader.load('/s/a.png')
    expect(calls).toEqual(['full:/s/a.png', 'full:/s/a.png'])
  })

  it('rethrowReportingPrivateLock reports a lock refusal and rethrows every error', () => {
    const err = locked()
    expect(() => rethrowReportingPrivateLock(err)).toThrow(err)
    expect(reported).toBe(1)
    const other = new Error('ENOENT')
    expect(() => rethrowReportingPrivateLock(other)).toThrow(other)
    expect(reported).toBe(1)
    // message-only form (contextBridge drops .code)
    expect(() => rethrowReportingPrivateLock(new Error('PRIVATE_LOCKED: x'))).toThrow()
    expect(reported).toBe(2)
  })

  describe('inline images', () => {
    it('isPreviewableRaster: png/jpg/jpeg/webp/bmp/avif only, any case; SVG and GIF stay on the full path', () => {
      for (const ext of ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'avif', 'PNG', 'JpEg']) {
        expect(isPreviewableRaster(`/s/a.${ext}`)).toBe(true)
      }
      for (const name of ['/s/a.svg', '/s/a.gif', '/s/a.pdf', '/s/png', '/s/a.png.txt', '/s/a.heic']) {
        expect(isPreviewableRaster(name)).toBe(false)
      }
    })

    it('reads a raster through the preview channel at 720 px and reports the source ratio', async () => {
      const image = await loadInlineImage('/s/shot.png')
      expect(image).toEqual({ dataUrl: 'data:inline:/s/shot.png', ratio: 2, isPreview: true })
      expect(calls).toEqual(['inline:720:/s/shot.png'])
    })

    it('caches previews (and keeps sizes apart), so a re-mounted block does not hit the server', async () => {
      await loadInlineImage('/s/shot.png')
      await loadInlineImage('/s/shot.png')
      await loadImagePreview('/s/shot.png', 256)
      await loadImagePreview('/s/shot.png', 256)
      expect(calls).toEqual(['inline:720:/s/shot.png', 'inline:256:/s/shot.png'])
    })

    it('keeps SVG and GIF on the full-size path', async () => {
      expect(await loadInlineImage('/s/a.svg')).toEqual({ dataUrl: 'data:full:/s/a.svg', isPreview: false })
      expect(await loadInlineImage('/s/a.gif')).toEqual({ dataUrl: 'data:full:/s/a.gif', isPreview: false })
      expect(calls).toEqual(['full:/s/a.svg', 'full:/s/a.gif'])
    })

    it('falls back to the full-size read when the preview call fails (older server)', async () => {
      previewFailWith = new Error('Unknown channel: file:readImagePreview')
      const image = await loadInlineImage('/s/shot.png')
      expect(image).toEqual({ dataUrl: 'data:full:/s/shot.png', isPreview: false })
      expect(calls).toEqual(['inline:720:/s/shot.png', 'full:/s/shot.png'])
      expect(reported).toBe(0)
    })

    it('falls back when the preview reply is malformed', async () => {
      g.window = {
        electronAPI: {
          readImagePreview: async () => ({ mime: 'image/png' }),
          readFileDataUrl: async (path: string) => `data:full:${path}`,
        },
      }
      expect((await loadInlineImage('/s/shot.png')).isPreview).toBe(false)
    })

    it('does not retry a PRIVATE_LOCKED refusal with a full-size read, and reports it once', async () => {
      previewFailWith = locked()
      await expect(loadInlineImage('/s/shot.png')).rejects.toThrow('PRIVATE_LOCKED')
      expect(calls).toEqual(['inline:720:/s/shot.png'])
      expect(reported).toBe(1)
    })

    for (const error of [Object.assign(new Error('refused'), { code: 'IMAGE_PREVIEW_UNSUPPORTED' }), new Error('IMAGE_PREVIEW_UNSUPPORTED: refused')]) {
      it(`does not fall back after unsupported preview refusal: ${error.message}`, async () => {
        previewFailWith = error
        await expect(loadInlineImage('unsupported.avif')).rejects.toBe(error)
        expect(calls).toEqual(['inline:720:unsupported.avif'])
      })
    }

    it('IMAGE_TOO_LARGE (by code) yields a placeholder result and never reads the full-size image', async () => {
      previewFailWith = Object.assign(new Error('too big'), { code: 'IMAGE_TOO_LARGE' })
      const image = await loadInlineImage('/s/huge.png')
      expect(image).toEqual({ dataUrl: '', isPreview: true, tooLarge: true })
      expect(calls).toEqual(['inline:720:/s/huge.png'])
      expect(reported).toBe(0)
    })

    it('IMAGE_TOO_LARGE (message only, as over the contextBridge) is detected too', async () => {
      previewFailWith = new Error('IMAGE_TOO_LARGE: 12000x9000 exceeds 40 MP')
      expect((await loadInlineImage('/s/huge.jpg')).tooLarge).toBe(true)
      expect(calls).toEqual(['inline:720:/s/huge.jpg'])
    })

    it('isImageTooLargeError matches the code or the message token, nothing else', () => {
      expect(isImageTooLargeError(Object.assign(new Error('x'), { code: 'IMAGE_TOO_LARGE' }))).toBe(true)
      expect(isImageTooLargeError(new Error('IMAGE_TOO_LARGE: x'))).toBe(true)
      expect(isImageTooLargeError(new Error('NOT_IMAGE_TOO_LARGE_AT_ALL'))).toBe(false)
      expect(isImageTooLargeError(new Error('boom'))).toBe(false)
      expect(isImageTooLargeError(null)).toBe(false)
    })

    it('types outside the raster allowlist (SVG, TIFF, ICO) never use the preview channel', async () => {
      for (const name of ['/s/a.svg', '/s/a.tif', '/s/a.tiff', '/s/a.ico']) {
        expect((await loadInlineImage(name)).isPreview).toBe(false)
      }
      expect(calls.every((c) => c.startsWith('full:'))).toBe(true)
    })

    it('rejects when both the preview and the full-size read fail', async () => {
      previewFailWith = new Error('boom')
      failWith = new Error('ENOENT: no such file')
      await expect(loadInlineImage('/s/gone.png')).rejects.toThrow('ENOENT')
    })

    it('clearFileLoaderCaches (Private lock) drops cached previews too', async () => {
      await loadInlineImage('/s/shot.png')
      clearFileLoaderCaches()
      await loadInlineImage('/s/shot.png')
      expect(calls).toEqual(['inline:720:/s/shot.png', 'inline:720:/s/shot.png'])
    })

    it('a preview discarded by a Private lock is not retried as a full-size read', async () => {
      let release!: () => void
      const gate = new Promise<void>(r => { release = r })
      const api = (g.window as { electronAPI: Record<string, unknown> }).electronAPI
      const plain = api.readImagePreview as (p: string, n: number) => Promise<unknown>
      api.readImagePreview = async (p: string, n: number) => { await gate; return plain(p, n) }
      const pending = loadInlineImage('/s/shot.png')
      clearFileLoaderCaches()
      release()
      await expect(pending).rejects.toThrow('LOAD_DISCARDED')
      expect(calls).toEqual(['inline:720:/s/shot.png'])
    })

    it('a lock refusal from the preview loader clears the cached previews', async () => {
      await loadInlineImage('/s/keep.png')
      previewFailWith = locked()
      await expect(loadInlineImage('/s/other.png')).rejects.toThrow('PRIVATE_LOCKED')
      previewFailWith = null
      calls.length = 0
      await loadInlineImage('/s/keep.png')
      expect(calls).toEqual(['inline:720:/s/keep.png'])
    })
  })
})
