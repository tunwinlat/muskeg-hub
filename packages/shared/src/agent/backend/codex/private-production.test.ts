import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveCodexRuntime } from './runtime-resolver.ts';

const runtime = process.platform === 'linux' ? resolveCodexRuntime({}) : undefined;
const required = process.env.REQUIRE_BUNDLED_CODEX_UTILITY_TEST === '1';

for (const variant of ['private', 'continuation', 'revoked-continuation'] as const) {
  test.skipIf(!runtime && !required)(`pinned ${variant} qualification runs with an isolated profile`, async () => {
    expect(runtime).toBeDefined();
    const root = mkdtempSync(join(tmpdir(), 'private-pinned-env-'));
    const home = join(root, 'home');
    const temp = join(root, 'tmp');
    mkdirSync(home); mkdirSync(temp);
    try {
      const child = Bun.spawn([process.execPath, 'test', '--no-env-file', join(import.meta.dir, 'private-production.fixture.ts')], {
        cwd: root,
        env: {
          CODEX_PRIVATE_FIXTURE_ISOLATED: '1',
          CODEX_PRIVATE_FIXTURE_VARIANT: variant,
          HOME: home,
          CRAFT_CONFIG_DIR: join(root, 'app-config'),
          XDG_CONFIG_HOME: join(root, 'xdg-config'),
          XDG_CACHE_HOME: join(root, 'xdg-cache'),
          XDG_DATA_HOME: join(root, 'xdg-data'),
          XDG_STATE_HOME: join(root, 'xdg-state'),
          TMPDIR: temp,
          PATH: '/usr/bin:/bin',
        },
        stdout: 'pipe', stderr: 'pipe',
      });
      const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      if (status !== 0) throw new Error(`Pinned private fixture failed (${status}):\n${stdout}\n${stderr}`);
      expect(stdout + stderr).toContain('(pass) pinned app-server discovers and dispatches the private tools');
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 120_000);
}
