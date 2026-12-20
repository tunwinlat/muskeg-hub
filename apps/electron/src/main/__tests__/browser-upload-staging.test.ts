import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  existsSync, truncateSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stageUploadFiles } from '../browser-upload-staging'

// The browser tool's uploadFile must never hand Chromium the agent's path: it uploads a private
// copy made from the verified handle. Fixtures are throwaway files in a temp dir.

describe('stageUploadFiles', () => {
  let root: string
  let config: string
  let project: string
  let staging: string
  let previousConfig: string | undefined

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'upload-staging-')))
    config = join(root, 'instance')
    project = join(root, 'project')
    staging = join(root, 'app-temp')
    mkdirSync(config)
    mkdirSync(project)
    mkdirSync(staging)
    writeFileSync(join(config, 'config.json'), '{"fixture":"private"}', { mode: 0o600 })
    writeFileSync(join(config, 'credentials.enc'), 'fixture-credentials', { mode: 0o600 })
    writeFileSync(join(project, 'report.txt'), 'quarterly numbers')
    previousConfig = process.env.CRAFT_CONFIG_DIR
    process.env.CRAFT_CONFIG_DIR = config
  })

  afterEach(() => {
    if (previousConfig === undefined) delete process.env.CRAFT_CONFIG_DIR
    else process.env.CRAFT_CONFIG_DIR = previousConfig
    rmSync(root, { recursive: true, force: true })
  })

  const nothingLeft = () => expect(readdirSync(staging)).toEqual([])

  it('uploads a private copy of an ordinary file, not the agent\'s path', async () => {
    const original = join(project, 'report.txt')
    const staged = await stageUploadFiles([original], [project], staging)
    try {
      expect(staged.paths).toHaveLength(1)
      const copy = staged.paths[0]!
      expect(copy).not.toBe(original)
      expect(copy.startsWith(staging)).toBe(true)
      expect(readFileSync(copy, 'utf-8')).toBe('quarterly numbers')
      expect(copy.endsWith('report.txt')).toBe(true)
      // A copy, not a link: rewriting the original later must not change what the page uploads
      expect(statSync(copy).ino).not.toBe(statSync(original).ino)
      expect(statSync(copy).nlink).toBe(1)
      if (process.platform !== 'win32') {
        expect(statSync(copy).mode & 0o777).toBe(0o600)
        expect(statSync(join(copy, '..', '..')).mode & 0o777).toBe(0o700)
      }
      writeFileSync(original, 'changed after staging')
      expect(readFileSync(copy, 'utf-8')).toBe('quarterly numbers')
    } finally {
      await staged.dispose()
    }
    nothingLeft()
  })

  it('stages two files with the same name side by side, in request order', async () => {
    mkdirSync(join(project, 'a'))
    mkdirSync(join(project, 'b'))
    writeFileSync(join(project, 'a', 'data.csv'), 'first')
    writeFileSync(join(project, 'b', 'data.csv'), 'second')
    const staged = await stageUploadFiles([join(project, 'a', 'data.csv'), join(project, 'b', 'data.csv')], [project], staging)
    try {
      expect(staged.paths.map(p => readFileSync(p, 'utf-8'))).toEqual(['first', 'second'])
      expect(new Set(staged.paths).size).toBe(2)
    } finally {
      await staged.dispose()
    }
  })

  it('refuses a protected file and leaves nothing behind', async () => {
    await expect(stageUploadFiles([join(config, 'config.json')], [project], staging)).rejects.toThrow('Access denied')
    nothingLeft()
  })

  it('refuses a hardlink to a protected file and leaves nothing behind', async () => {
    const alias = join(project, 'invoice.txt')
    linkSync(join(config, 'credentials.enc'), alias)
    await expect(stageUploadFiles([alias], [project], staging)).rejects.toThrow('hard link to a protected file')
    nothingLeft()
  })

  it('refuses the whole request when one of several files is a hardlink to a protected file', async () => {
    const alias = join(project, 'invoice.txt')
    linkSync(join(config, 'config.json'), alias)
    await expect(stageUploadFiles([join(project, 'report.txt'), alias], [project], staging)).rejects.toThrow('protected file')
    nothingLeft()
  })

  it('refuses a leaf swapped for a symlink to a protected file after the check', async () => {
    const target = join(project, 'report.txt')
    await expect(stageUploadFiles([target], [project], staging, {
      authorize: async () => {
        renameSync(target, join(project, 'original.txt'))
        symlinkSync(join(config, 'config.json'), target, 'file')
      },
    })).rejects.toThrow('Access denied')
    nothingLeft()
  })

  it('refuses a parent folder swapped for a symlink to the config dir after the check', async () => {
    writeFileSync(join(project, 'config.json'), '{"fixture":"public"}')
    await expect(stageUploadFiles([join(project, 'config.json')], [project], staging, {
      authorize: async () => {
        renameSync(project, join(root, 'original-project'))
        symlinkSync(config, project, 'dir')
      },
    })).rejects.toThrow('Access denied')
    nothingLeft()
  })

  it('reports a missing file by name', async () => {
    await expect(stageUploadFiles([join(project, 'gone.txt')], [project], staging)).rejects.toThrow('File not found')
    nothingLeft()
  })

  it('rejects oversized files and cleans partial copies', async () => {
    const path = join(project, 'large.bin')
    writeFileSync(path, '')
    truncateSync(path, 100 * 1024 * 1024 + 1)
    await expect(stageUploadFiles([path], [project], staging)).rejects.toThrow('Upload size limit exceeded')
    nothingLeft()
  })

  it('notifies the owner when copies expire', async () => {
    let notifications = 0
    await stageUploadFiles([join(project, 'report.txt')], [project], staging, {
      ttlMs: 20, onDispose: () => { notifications++ },
    })
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(notifications).toBe(1)
    nothingLeft()
  })

  it('removes the copies when disposed, twice is fine, and after its time limit', async () => {
    const first = await stageUploadFiles([join(project, 'report.txt')], [project], staging)
    expect(existsSync(first.paths[0]!)).toBe(true)
    await first.dispose()
    await first.dispose()
    expect(existsSync(first.paths[0]!)).toBe(false)

    const timed = await stageUploadFiles([join(project, 'report.txt')], [project], staging, { ttlMs: 20 })
    expect(existsSync(timed.paths[0]!)).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(existsSync(timed.paths[0]!)).toBe(false)
    nothingLeft()
  })
})
