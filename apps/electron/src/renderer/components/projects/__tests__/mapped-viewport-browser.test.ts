import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const chromium = Bun.which('chromium') ?? Bun.which('google-chrome')

test.skipIf(!chromium)('Map keeps its root visible after late assignments and fits every card', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mapped-viewport-'))
  try {
    const { build } = await import('vite')
    const fixture = join(import.meta.dir, 'fixtures')
    await build({
      configFile: fileURLToPath(new URL('../../../../../../webui/vite.config.ts', import.meta.url)),
      root: fixture,
      cacheDir: join(directory, 'cache'),
      logLevel: 'error',
      // This mounts the viewport without starting the app shell or its services.
      resolve: {
        alias: [
          { find: /^@\/context\/AppShellContext$/, replacement: join(fixture, 'unmounted-app-shell.ts') },
          { find: /^@craft-agent\/ui$/, replacement: fileURLToPath(new URL(
            '../../../../../../../packages/ui/src/components/ui/LoadingIndicator.tsx', import.meta.url,
          )) },
        ],
      },
      build: {
        outDir: directory,
        emptyOutDir: false,
        sourcemap: false,
        minify: false,
        rollupOptions: { input: join(fixture, 'mapped-viewport.html') },
      },
    })
    const sandboxArgs = process.platform === 'linux' && process.env.GITHUB_ACTIONS === 'true' ? ['--no-sandbox'] : []
    const browser = Bun.spawnSync({
      cmd: [chromium!, ...sandboxArgs, '--headless', '--disable-gpu', '--no-first-run',
        '--allow-file-access-from-files', '--force-prefers-reduced-motion',
        `--user-data-dir=${join(directory, 'profile')}`, '--virtual-time-budget=4000',
        '--dump-dom', pathToFileURL(join(directory, 'mapped-viewport.html')).href],
      timeout: 12_000,
    })
    expect(browser.exitCode, browser.stderr.toString()).toBe(0)
    const result = browser.stdout.toString().match(/<pre id="result">([^<]*)<\/pre>/)?.[1]
    expect(result).toBe('MAPPED_VIEWPORT_PASSED')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 60_000)
