import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  chmodSync, existsSync, truncateSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync,
  symlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { BROWSER_UPLOAD_STAGING_DIRECTORY } from '@craft-agent/shared/config/paths'
import { STAGED_UPLOAD_COUNT_LIMIT, STAGED_UPLOAD_FILE_LIMIT, STAGED_UPLOAD_TTL_MS, stageUploadFiles, type StageOptions } from '../browser-upload-staging'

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
    staging = join(config, BROWSER_UPLOAD_STAGING_DIRECTORY)
    mkdirSync(config)
    mkdirSync(project)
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

  const stage = (paths: string[], allowedDirs: string[], options: StageOptions = {}) =>
    stageUploadFiles(paths, allowedDirs, { configDir: process.env.CRAFT_CONFIG_DIR, ...options })

  const nothingLeft = () => expect(readdirSync(staging)).toEqual([])

  it('uploads a private copy of an ordinary file, not the agent\'s path', async () => {
    const original = join(project, 'report.txt')
    const staged = await stage([original], [project])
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
    const staged = await stage([join(project, 'a', 'data.csv'), join(project, 'b', 'data.csv')], [project])
    try {
      expect(staged.paths.map(p => readFileSync(p, 'utf-8'))).toEqual(['first', 'second'])
      expect(new Set(staged.paths).size).toBe(2)
    } finally {
      await staged.dispose()
    }
  })

  it('refuses a protected file and leaves nothing behind', async () => {
    await expect(stage([join(config, 'config.json')], [project])).rejects.toThrow('Access denied')
    nothingLeft()
  })

  it('refuses a hardlink to a protected file and leaves nothing behind', async () => {
    const alias = join(project, 'invoice.txt')
    linkSync(join(config, 'credentials.enc'), alias)
    await expect(stage([alias], [project])).rejects.toThrow('hard link to a protected file')
    nothingLeft()
  })

  it('refuses the whole request when one of several files is a hardlink to a protected file', async () => {
    const alias = join(project, 'invoice.txt')
    linkSync(join(config, 'config.json'), alias)
    await expect(stage([join(project, 'report.txt'), alias], [project])).rejects.toThrow('protected file')
    nothingLeft()
  })

  it('refuses a leaf swapped for a symlink to a protected file after the check', async () => {
    const target = join(project, 'report.txt')
    await expect(stage([target], [project], {
      authorize: async () => {
        renameSync(target, join(project, 'original.txt'))
        symlinkSync(join(config, 'config.json'), target, 'file')
      },
    })).rejects.toThrow('Access denied')
    nothingLeft()
  })

  it('refuses a parent folder swapped for a symlink to the config dir after the check', async () => {
    writeFileSync(join(project, 'config.json'), '{"fixture":"public"}')
    await expect(stage([join(project, 'config.json')], [project], {
      authorize: async () => {
        renameSync(project, join(root, 'original-project'))
        symlinkSync(config, project, 'dir')
      },
    })).rejects.toThrow('Access denied')
    nothingLeft()
  })

  it('reports a missing file by name', async () => {
    await expect(stage([join(project, 'gone.txt')], [project])).rejects.toThrow('File not found')
    nothingLeft()
  })

  it('rejects oversized files and cleans partial copies', async () => {
    const path = join(project, 'large.bin')
    writeFileSync(path, '')
    truncateSync(path, STAGED_UPLOAD_FILE_LIMIT + 1)
    await expect(stage([path], [project])).rejects.toThrow('Upload size limit exceeded')
    nothingLeft()
  })

  it('rejects the request total even when every file is within its own limit', async () => {
    const path = join(project, 'large.bin')
    writeFileSync(path, '')
    truncateSync(path, STAGED_UPLOAD_FILE_LIMIT)
    await expect(stage([path, path, path], [project])).rejects.toThrow('Upload size limit exceeded')
    nothingLeft()
  })

  it('refuses excessive file counts before creating staging', async () => {
    const files = Array<string>(STAGED_UPLOAD_COUNT_LIMIT + 1).fill(join(project, 'report.txt'))
    await expect(stage(files, [project])).rejects.toThrow('Too many upload files')
    expect(existsSync(staging)).toBe(false)
  })

  it('accepts a profile alias and passes Chromium the canonical staging path', async () => {
    const alias = join(root, 'profile-alias')
    symlinkSync(config, alias, 'junction')
    process.env.CRAFT_CONFIG_DIR = alias
    const staged = await stage([join(project, 'report.txt')], [project])
    try {
      expect(staged.paths[0]!.startsWith(staging)).toBe(true)
    } finally {
      await staged.dispose()
    }
  })

  it('refuses a staging symlink and preserves its target', async () => {
    symlinkSync(project, staging, 'junction')
    await expect(stage([join(project, 'report.txt')], [project])).rejects.toThrow('staging directory is unsafe')
    expect(readdirSync(project)).toEqual(['report.txt'])
  })

  it.skipIf(process.platform === 'win32')('refuses staging with public permissions', async () => {
    mkdirSync(staging)
    chmodSync(staging, 0o755)
    await expect(stage([join(project, 'report.txt')], [project])).rejects.toThrow('staging directory is unsafe')
    nothingLeft()
  })

  it.skipIf(process.platform === 'win32')('prunes only stale recognized entries from exited processes', async () => {
    const processFixture = Bun.spawn([process.execPath, '-e', ''], { stdout: 'ignore', stderr: 'ignore' })
    await processFixture.exited
    const old = new Date(Date.now() - STAGED_UPLOAD_TTL_MS - 60_000)
    const active = await stage([join(project, 'report.txt')], [project])
    utimesSync(dirname(dirname(active.paths[0]!)), old, old)
    function fixture(name: string, contents: 'regular' | 'unexpected', stale: boolean): string {
      const entry = join(staging, name)
      mkdirSync(entry, { mode: 0o700 })
      const folder = join(entry, contents === 'regular' ? '0' : 'unrecognized')
      mkdirSync(folder, { mode: 0o700 })
      writeFileSync(join(folder, 'copy.txt'), 'fixture', { mode: 0o600 })
      if (stale) utimesSync(entry, old, old)
      return entry
    }
    const prefix = `upload-${processFixture.pid}-11111111-1111-4111-8111-11111111111`
    const stale = fixture(prefix + '0', 'regular', true)
    const fresh = fixture(prefix + '1', 'regular', false)
    const malformed = fixture(prefix + '2', 'unexpected', true)
    const unrelated = fixture('unrelated', 'regular', true)
    const linked = join(staging, prefix + '3')
    symlinkSync(unrelated, linked, 'dir')
    const second = await stage([join(project, 'report.txt')], [project])
    try {
      expect(existsSync(stale)).toBe(false)
      for (const path of [fresh, malformed, unrelated, linked, active.paths[0]!]) {
        expect(existsSync(path)).toBe(true)
      }
    } finally {
      await Promise.all([active.dispose(), second.dispose()])
    }
  })

  it('notifies the owner when copies expire', async () => {
    let notifications = 0
    await stage([join(project, 'report.txt')], [project], {
      ttlMs: 20, onDispose: () => { notifications++ },
    })
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(notifications).toBe(1)
    nothingLeft()
  })

  it('removes the copies when disposed, twice is fine, and after its time limit', async () => {
    const first = await stage([join(project, 'report.txt')], [project])
    expect(existsSync(first.paths[0]!)).toBe(true)
    await Promise.all([first.dispose(), first.dispose()])
    expect(existsSync(first.paths[0]!)).toBe(false)

    const timed = await stage([join(project, 'report.txt')], [project], { ttlMs: 20 })
    expect(existsSync(timed.paths[0]!)).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(existsSync(timed.paths[0]!)).toBe(false)
    nothingLeft()
  })
})
