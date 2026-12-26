import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const chromium = process.env.CHAT_TRANSCRIPT_CHROMIUM ?? Bun.which('chromium') ?? Bun.which('google-chrome')

test.skipIf(!chromium)('restored chat follows transcript authority changes in Chromium', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'chat-transcript-browser-'))
  try {
    const build = await Bun.build({
      entrypoints: [join(import.meta.dir, 'fixtures/chat-transcript-browser.tsx')],
      outdir: directory,
      target: 'browser',
      define: { 'process.env.NODE_ENV': '"development"' },
    })
    expect(build.success, build.logs.join('\n')).toBe(true)
    const page = join(directory, 'index.html')
    await Bun.write(page, '<!doctype html><div id="root"></div><pre id="result"></pre><script type="module" src="./chat-transcript-browser.js"></script>')
    // GitHub's Linux VM restricts Chromium's sandbox. This process loads only the local fixture.
    const sandboxArgs = process.platform === 'linux' && process.env.GITHUB_ACTIONS === 'true' ? ['--no-sandbox'] : []
    const browser = Bun.spawnSync({
      cmd: [chromium!, ...sandboxArgs, '--headless', '--disable-gpu', '--no-first-run', '--allow-file-access-from-files',
        `--user-data-dir=${join(directory, 'profile')}`, '--virtual-time-budget=2000', '--dump-dom', pathToFileURL(page).href],
      timeout: 12_000,
    })
    expect(browser.exitCode, browser.stderr.toString()).toBe(0)
    expect(browser.stdout.toString()).toContain('<pre id="result">CHAT_TRANSCRIPT_BROWSER_PASSED</pre>')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 20_000)
