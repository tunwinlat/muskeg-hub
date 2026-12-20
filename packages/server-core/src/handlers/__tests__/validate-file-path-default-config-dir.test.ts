/**
 * When CRAFT_CONFIG_DIR points at another folder, the default config dir (`~/.craft-agent`) can
 * still hold another instance's server and remote-server tokens. `validateFilePath` (file:read and
 * friends) must refuse it however the path is spelled (#124), and refuse the dated-backup and
 * migration-copy names even when the file is absent. os.homedir() is cached by Bun at startup, so
 * each case runs in a child process started with a seeded tmp HOME. The real home is never touched.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PROBE = join(import.meta.dir, 'fixtures', 'validate-file-path-probe.ts')
const DENIED = 'rejected:Access denied: cannot read sensitive files'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'default-cfg-')))
const home = join(root, 'home')
const defaultDir = join(home, '.craft-agent') // another instance's config dir
const activeDir = join(root, 'active-state') // CRAFT_CONFIG_DIR, outside home
const nestedDir = join(defaultDir, 'profiles', 'work') // CRAFT_CONFIG_DIR inside the default dir
const links = join(home, 'links')

function seed(dir: string) {
  mkdirSync(join(dir, 'workspaces', 'ws1'), { recursive: true })
  mkdirSync(join(dir, 'docs'), { recursive: true })
  mkdirSync(join(dir, 'codex'), { recursive: true })
  writeFileSync(join(dir, 'config.json'), '{"serverConfig":{"token":"fake-token"}}')
  writeFileSync(join(dir, 'config.json.bak-2026-12-17'), '{}')
  writeFileSync(join(dir, 'credentials.enc'), 'MUSKEG1-binary')
  writeFileSync(join(dir, 'codex', 'auth.json'), '{}')
  writeFileSync(join(dir, 'workspaces', 'ws1', 'notes.md'), 'note')
  writeFileSync(join(dir, 'docs', 'sources.md'), 'docs')
}

beforeAll(() => {
  mkdirSync(links, { recursive: true })
  seed(defaultDir)
  seed(activeDir)
  seed(nestedDir)
  mkdirSync(join(nestedDir, 'workspaces', 'ws1', 'sessions', 's1', 'plans'), { recursive: true })
  writeFileSync(join(nestedDir, 'workspaces', 'ws1', 'sessions', 's1', 'plans', 'p.md'), 'plan')
  seed(join(defaultDir, 'profiles', 'other'))
  writeFileSync(join(home, 'readme.txt'), 'ordinary')
  symlinkSync(join(defaultDir, 'config.json'), join(links, 'to-default-config'))
  symlinkSync(defaultDir, join(links, 'to-default-dir'))
})

afterAll(() => rmSync(root, { recursive: true, force: true }))

function probe(env: Record<string, string>, targets: string[]): Record<string, string> {
  const proc = Bun.spawnSync([process.execPath, PROBE, ...targets], {
    cwd: import.meta.dir,
    // Keep the child validator's allowed temp directory aligned with the fixture root.
    env: {
      PATH: process.env.PATH ?? '',
      HOME: home,
      USERPROFILE: home,
      TMPDIR: tmpdir(),
      TMP: tmpdir(),
      TEMP: tmpdir(),
      ...env,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (proc.exitCode !== 0) throw new Error(`probe failed: ${proc.stderr.toString()}`)
  return JSON.parse(proc.stdout.toString().trim().split('\n').pop()!)
}

describe('the default config dir stays protected when CRAFT_CONFIG_DIR points elsewhere', () => {
  it('refuses its config.json, credentials.enc, codex profile and dated backup, by every spelling', () => {
    const targets = [
      join(defaultDir, 'config.json'),
      '~/.craft-agent/config.json',
      join(defaultDir, 'credentials.enc'),
      join(defaultDir, 'codex'),
      join(defaultDir, 'codex', 'auth.json'),
      '~/.craft-agent/codex',
      join(defaultDir, 'config.json.bak-2026-12-17'),
      join(home, 'readme-dir', '..', '.craft-agent', 'config.json'),
      join(links, 'to-default-config'),
      join(links, 'to-default-dir', 'config.json'),
    ]
    const result = probe({ CRAFT_CONFIG_DIR: activeDir }, targets)
    for (const t of targets) expect(result[t]).toBe(DENIED)
  })

  it('refuses absent config.json.* and credentials.enc.* names in the default dir', () => {
    const targets = [
      join(defaultDir, 'config.json.bak-2099-01-01'),
      '~/.craft-agent/config.json.bak-2099-01-01',
      join(defaultDir, 'config.json.tmp'),
      join(defaultDir, 'credentials.enc.corrupt-999'),
      join(defaultDir, 'credentials.enc.legacy-craft-v3.bak'),
      join(defaultDir, 'config.json.d', 'nested'),
    ]
    const result = probe({ CRAFT_CONFIG_DIR: activeDir }, targets)
    for (const t of targets) expect(result[t]).toBe(DENIED)
  })

  it('still refuses the active config dir, including absent dated backups there', () => {
    const targets = [
      join(activeDir, 'config.json'),
      join(activeDir, 'codex', 'auth.json'),
      join(activeDir, 'config.json.bak-2099-01-01'),
      join(activeDir, 'credentials.enc.corrupt-999'),
    ]
    const result = probe({ CRAFT_CONFIG_DIR: activeDir }, targets)
    for (const t of targets) expect(result[t]).toBe(DENIED)
  })

  it('refuses absent names in the default dir when CRAFT_CONFIG_DIR is unset', () => {
    const targets = [join(defaultDir, 'config.json.bak-2099-01-01'), '~/.craft-agent/credentials.enc.corrupt-999', join(defaultDir, 'config.json')]
    const result = probe({}, targets)
    for (const t of targets) expect(result[t]).toBe(DENIED)
  })

  it('keeps workspaces, docs and ordinary files readable, and similarly named files outside a config dir', () => {
    const targets = [
      join(defaultDir, 'workspaces', 'ws1', 'notes.md'),
      join(defaultDir, 'docs', 'sources.md'),
      join(activeDir, 'workspaces', 'ws1', 'notes.md'),
      join(home, 'readme.txt'),
      join(home, 'config.json.bak'), // not inside a config dir
    ]
    const result = probe({ CRAFT_CONFIG_DIR: activeDir }, targets)
    for (const t of targets) expect(result[t]).toBe(`resolved:${t}`)
  })
})

describe('a CRAFT_CONFIG_DIR inside the default config dir', () => {
  const env = { CRAFT_CONFIG_DIR: nestedDir }

  it('keeps the instance own session and plan files readable', () => {
    const targets = [
      join(nestedDir, 'workspaces', 'ws1', 'sessions', 's1', 'plans', 'p.md'),
      join(nestedDir, 'workspaces', 'ws1', 'sessions', 's1', 'plans', 'not-yet-written.md'),
      join(nestedDir, 'workspaces', 'ws1', 'notes.md'),
      join(nestedDir, 'docs', 'sources.md'),
      join(defaultDir, 'workspaces', 'ws1', 'notes.md'),
    ]
    const result = probe(env, targets)
    for (const t of targets) expect(result[t]).toBe(`resolved:${t}`)
  })

  it('still refuses the default dir secrets, a sibling instance and its own secrets', () => {
    const targets = [
      join(defaultDir, 'config.json'),
      '~/.craft-agent/config.json',
      join(defaultDir, 'credentials.enc'),
      join(defaultDir, 'codex', 'auth.json'),
      join(defaultDir, 'config.json.bak-2099-01-01'),
      join(defaultDir, 'config.json~'),
      join(defaultDir, 'profiles', 'other', 'config.json'),
      join(nestedDir, 'config.json'),
      join(nestedDir, 'config.json.bak-2099-01-01'),
    ]
    const result = probe(env, targets)
    for (const t of targets) expect(result[t]).toBe(DENIED)
  })
})


it('reads ordinary files through the verified handle and refuses the default instance under a fresh HOME', () => {
  const target = '~/.craft-agent/config.json'
  const plan = join(nestedDir, 'workspaces', 'ws1', 'sessions', 's1', 'plans', 'p.md')
  const result = probe({ CRAFT_CONFIG_DIR: nestedDir }, ['--read', target, plan])
  expect(result[target]).toBe(DENIED)
  expect(result[plan]).toBe('read:plan')
})
