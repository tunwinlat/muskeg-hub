import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DELEGATION_RECOVERY_DIRECTORY, DELEGATION_RECOVERY_FENCE } from '@craft-agent/shared/config/paths'

const preflight = fileURLToPath(new URL('../check-recovery-profile.ts', import.meta.url))

test('Electron runs the profile preflight before loading startup modules in either mode', () => {
  const entry = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
  expect(entry.split('\n').find(line => line.startsWith('import '))).toBe("import './check-recovery-profile'")
})

test.each([
  { mode: 'embedded', artifact: DELEGATION_RECOVERY_FENCE },
  { mode: 'thin', artifact: DELEGATION_RECOVERY_FENCE },
  { mode: 'thin', artifact: DELEGATION_RECOVERY_DIRECTORY },
])('Electron $mode rejects a profile with $artifact before writes', ({ mode, artifact }) => {
  const profile = mkdtempSync(join(tmpdir(), 'desktop-recovery-profile-'))
  try {
    if (artifact === DELEGATION_RECOVERY_DIRECTORY) mkdirSync(join(profile, artifact))
    else writeFileSync(join(profile, artifact), 'synthetic startup fence')

    const result = Bun.spawnSync([process.execPath, preflight], {
      env: {
        ...process.env,
        CRAFT_CONFIG_DIR: '',
        MUSKEG_CONFIG_DIR: profile,
        CRAFT_SERVER_URL: mode === 'thin' ? 'ws://127.0.0.1:1' : '',
        VITE_DEV_SERVER_URL: 'http://127.0.0.1:1',
      },
    })
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain('Protected delegation recovery profile requires an operator')
    expect(readdirSync(profile)).toEqual([artifact])
    if (artifact === DELEGATION_RECOVERY_FENCE) {
      expect(readFileSync(join(profile, artifact), 'utf8')).toBe('synthetic startup fence')
    }
  } finally {
    rmSync(profile, { recursive: true, force: true })
  }
})

 test('shell environment setup stays free of profile-dependent logging before preflight', () => {
  const shell = readFileSync(new URL('../shell-env.ts', import.meta.url), 'utf8')
  expect(shell).not.toContain("from './logger'")
  expect(shell).toContain("import { readShellEnvironment } from './shell-env-command'")
  expect(shell.indexOf('loadShellEnv()\nconst warning')).toBeGreaterThan(0)
})
