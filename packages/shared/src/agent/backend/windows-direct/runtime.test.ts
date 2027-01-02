import { expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isWindowsDirectCwdCurrent, windowsDirectChildEnvironment } from './runtime.ts'

test('direct Windows child inherits host paths without inheriting Hub or provider secrets', () => {
  expect(windowsDirectChildEnvironment({
    USERPROFILE: 'C:\\Users\\example',
    appdata: 'C:\\Users\\example\\AppData\\Roaming',
    SystemRoot: 'C:\\Windows',
    Path: 'C:\\Windows\\System32;.;relative;C:other;\\\\remote\\tools;D:\\Git\\bin',
    OPENAI_API_KEY: 'synthetic-secret',
    ANTHROPIC_API_KEY: 'synthetic-secret',
    MUSKEG_CONFIG_DIR: 'synthetic-profile',
    CODEX_HOME: 'synthetic-profile',
    NODE_OPTIONS: '--require=synthetic',
    BUN_OPTIONS: '--preload=synthetic',
  })).toEqual({
    USERPROFILE: 'C:\\Users\\example',
    APPDATA: 'C:\\Users\\example\\AppData\\Roaming',
    SYSTEMROOT: 'C:\\Windows',
    PATH: 'C:\\Windows\\System32;D:\\Git\\bin',
  })
})

test('the admitted canonical directory and device/inode refuse mismatch and replacement', () => {
  const root = mkdtempSync(join(tmpdir(), 'direct-cwd-'))
  try {
    const cwd = join(realpathSync(root), 'workspace')
    mkdirSync(cwd)
    const info = statSync(cwd, { bigint: true })
    const identity = `${info.dev}:${info.ino}`
    expect(isWindowsDirectCwdCurrent(cwd, cwd, identity)).toBe(true)
    expect(isWindowsDirectCwdCurrent(cwd, cwd, '0:0')).toBe(false)
    expect(isWindowsDirectCwdCurrent(cwd, cwd + '-other', identity)).toBe(false)
    renameSync(cwd, cwd + '-old')
    mkdirSync(cwd)
    expect(isWindowsDirectCwdCurrent(cwd, cwd, identity)).toBe(false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
