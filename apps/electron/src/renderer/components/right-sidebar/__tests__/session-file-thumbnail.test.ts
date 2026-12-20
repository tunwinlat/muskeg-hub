/**
 * #176: session-file thumbnails come from the guarded `sessions:readFilePreview` RPC (session id +
 * folder-relative path) in desktop and web alike, never from a `thumbnail://` URL or an absolute path.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { clearFileLoaderCaches } from '../../../lib/file-loaders'
import { canThumbnailSessionFile, loadSessionFileThumbnail, THUMBNAIL_EXTENSIONS } from '../session-file-thumbnail'

const file = (name: string, relativePath?: string, type: 'file' | 'directory' = 'file') =>
  ({ name, type, relativePath, path: `/workspace/sessions/s1/${relativePath ?? name}` })

describe('session-file thumbnails', () => {
  const g = globalThis as unknown as { window?: unknown }
  let calls: unknown[][]
  let other: string[]

  beforeEach(() => {
    calls = []
    other = []
    const refuse = (name: string) => async () => { other.push(name); throw new Error(`${name} must not be used`) }
    g.window = {
      electronAPI: {
        readSessionFilePreview: async (...args: unknown[]) => {
          calls.push(args)
          return 'data:image/png;base64,AAAA'
        },
        readFilePreviewDataUrl: refuse('readFilePreviewDataUrl'),
        readFileDataUrl: refuse('readFileDataUrl'),
        readImagePreview: refuse('readImagePreview'),
      },
    }
    clearFileLoaderCaches()
  })
  afterEach(() => {
    delete g.window
  })

  it('calls readSessionFilePreview(sessionId, relativePath, 64)', async () => {
    const url = await loadSessionFileThumbnail('s1', file('shot.png', 'out/shot.png'))
    expect(url).toBe('data:image/png;base64,AAAA')
    expect(calls).toEqual([['s1', 'out/shot.png', 64]])
    expect(other).toEqual([])
  })

  it('never passes the absolute path or a thumbnail:// URL', async () => {
    await loadSessionFileThumbnail('s1', file('a.JPG', 'a.JPG'))
    for (const arg of calls.flat()) {
      expect(String(arg)).not.toContain('thumbnail:')
      expect(String(arg)).not.toContain('/workspace/sessions')
    }
  })

  it('skips files without relativePath (older server): icon only, no request', async () => {
    expect(canThumbnailSessionFile('s1', file('shot.png'))).toBe(false)
    await expect(loadSessionFileThumbnail('s1', file('shot.png'))).rejects.toThrow()
    expect(calls).toEqual([])
    expect(other).toEqual([])
  })

  it('skips directories, non-image types and a missing session id', () => {
    expect(canThumbnailSessionFile('s1', file('pics.png', 'pics.png', 'directory'))).toBe(false)
    for (const name of ['doc.pdf', 'logo.svg', 'design.psd', 'scan.tiff', 'photo.heic', 'notes.md']) {
      expect(canThumbnailSessionFile('s1', file(name, name))).toBe(false)
    }
    expect(canThumbnailSessionFile(undefined, file('a.png', 'a.png'))).toBe(false)
    expect(canThumbnailSessionFile('', file('a.png', 'a.png'))).toBe(false)
  })

  it('previews the web image set in every runtime', () => {
    expect([...THUMBNAIL_EXTENSIONS].sort()).toEqual(['bmp', 'gif', 'ico', 'jpeg', 'jpg', 'png', 'webp'])
    for (const ext of THUMBNAIL_EXTENSIONS) expect(canThumbnailSessionFile('s1', file(`a.${ext.toUpperCase()}`, `a.${ext}`))).toBe(true)
  })

  it('a refusal (PRIVATE_LOCKED) rejects so the sidebar shows the icon', async () => {
    ;(g.window as { electronAPI: Record<string, unknown> }).electronAPI.readSessionFilePreview = async () => {
      throw Object.assign(new Error('PRIVATE_LOCKED: This session is private.'), { code: 'PRIVATE_LOCKED' })
    }
    await expect(loadSessionFileThumbnail('s1', file('a.png', 'a.png'))).rejects.toThrow('PRIVATE_LOCKED')
  })

  it('SessionFilesSection no longer builds thumbnail:// URLs or reads previews by absolute path', () => {
    const dir = join(import.meta.dir, '..')
    for (const name of ['SessionFilesSection.tsx', 'session-file-thumbnail.ts']) {
      const source = readFileSync(join(dir, name), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '')
      expect(source).not.toContain('thumbnail://')
      expect(source).not.toContain('getThumbnailUrl')
      expect(source).not.toContain('readFilePreviewDataUrl')
      expect(source).not.toContain('loadFilePreviewDataUrl')
    }
  })
})
