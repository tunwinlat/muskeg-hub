import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const chromium = process.env.PRIVACY_CHROMIUM
test.skipIf(!chromium)('limited provider warning and acknowledgment work at narrow and wide sizes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'privacy-provider-browser-'))
  try {
    const page = join(directory, 'index.html')
    for (const [fixture, receipt] of [['privacy-provider-browser', 'PRIVACY_PROVIDER_BROWSER_PASSED'], ['privacy-attachment-browser', 'PRIVACY_ATTACHMENT_BROWSER_PASSED'], ['windows-direct-trust-browser', 'WINDOWS_DIRECT_TRUST_BROWSER_PASSED'], ['windows-direct-chat-browser', 'WINDOWS_DIRECT_CHAT_BROWSER_PASSED'], ['windows-direct-consent-browser', 'WINDOWS_DIRECT_CONSENT_BROWSER_PASSED']]) {
      const build = await Bun.build({ entrypoints: [join(import.meta.dir, `fixtures/${fixture}.tsx`)], outdir: directory, target: 'browser',
        define: { 'process.env.NODE_ENV': '"development"' }, plugins: [{ name: 'pdf-worker', setup(build) {
          build.onResolve({ filter: /pdf[.]worker[.]min[.]mjs[?]url$/ }, args => ({ path: args.path, namespace: 'pdf-worker' }))
          build.onLoad({ filter: /.*/, namespace: 'pdf-worker' }, () => ({ contents: 'export default ""', loader: 'js' }))
        } }] })
      expect(build.success, build.logs.join('\n')).toBe(true)
      await Bun.write(page, `<!doctype html><div id="root"></div><pre id="result"></pre><script type="module" src="./${fixture}.js"></script>`)
      for (const size of ['390,844', '1280,900']) {
        const browser = Bun.spawnSync({ cmd: [chromium!, '--headless', '--no-sandbox', '--disable-gpu', '--allow-file-access-from-files', `--window-size=${size}`, `--user-data-dir=${join(directory, `${fixture}-${size}`)}`, '--virtual-time-budget=1500', '--dump-dom', pathToFileURL(page).href], timeout: 15000 })
        expect(browser.exitCode, browser.stderr.toString()).toBe(0)
        expect(browser.stdout.toString()).toMatch(new RegExp(`<pre id="result"[^>]*>${receipt}</pre>`))
      }
    }
  } finally { await rm(directory, { recursive: true, force: true }) }
}, 60000)
