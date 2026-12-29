import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const fixture = fileURLToPath(new URL('./fixtures/startup-order.ts', import.meta.url))

test.each(['occupied port', 'paused initialization', 'failed initialization'])(
  'server bootstrap handles %s',
  async (scenario) => {
    const profile = mkdtempSync(join(tmpdir(), 'bootstrap-startup-'))
    try {
      const child = Bun.spawn([process.execPath, fixture, scenario], {
        env: { ...process.env, CRAFT_CONFIG_DIR: profile },
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 25_000,
      })
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ])
      expect(exitCode, stdout + stderr).toBe(0)
    } finally {
      rmSync(profile, { recursive: true, force: true })
    }
  },
  30_000,
)
