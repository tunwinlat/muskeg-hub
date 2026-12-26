import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readShellEnvironment } from '../shell-env-command'

test.skipIf(process.platform === 'win32')('runs a login shell whose executable path contains spaces', () => {
  const dir = mkdtempSync(join(tmpdir(), 'shell env '))
  try {
    const shell = join(dir, 'test shell')
    symlinkSync('/bin/sh', shell)
    const output = readShellEnvironment(shell, { PATH: '/usr/bin:/bin', SHELL_ENV_TEST: 'present' })
    expect(output).toContain('__ENV_START__')
    expect(output).toContain('SHELL_ENV_TEST=present')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
