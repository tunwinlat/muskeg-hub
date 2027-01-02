import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

test.skipIf(process.platform !== 'linux')('pinned Codex catalog lifecycle with an isolated synthetic profile', async () => {
  const root = mkdtempSync(join(tmpdir(), 'catalog-isolated-'))
  const home = join(root, 'home'), temp = join(root, 'tmp')
  mkdirSync(home); mkdirSync(temp)
  try {
    const child = Bun.spawn([process.execPath, 'test', '--no-env-file', join(import.meta.dir, 'catalog-real-binary.fixture.ts')], {
      cwd: root,
      env: { CODEX_CATALOG_FIXTURE_ISOLATED: '1', HOME: home, CRAFT_CONFIG_DIR: join(root, 'app-config'), XDG_CONFIG_HOME: join(root, 'xdg-config'), XDG_CACHE_HOME: join(root, 'xdg-cache'), XDG_DATA_HOME: join(root, 'xdg-data'), XDG_STATE_HOME: join(root, 'xdg-state'), TMPDIR: temp, PATH: '/usr/bin:/bin' },
      stdout: 'pipe', stderr: 'pipe',
    })
    const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    if (status !== 0) throw new Error(`Catalog fixture failed (${status}):\n${stdout}\n${stderr}`)
    expect(stdout + stderr).toContain('(pass) pinned Codex dispatches private discovery and a current synthetic source call')
  } finally { rmSync(root, { recursive: true, force: true }) }
}, 120_000)
