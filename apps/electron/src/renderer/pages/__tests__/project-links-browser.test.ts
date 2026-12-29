import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// Opt in with PROJECT_LINKS_CHROMIUM pointing to a headless Chromium executable.
const chromium = process.env.PROJECT_LINKS_CHROMIUM
const fixtures = {
  'project-links-browser': 'PROJECT_LINKS_BROWSER_PASSED',
  'project-coordination-browser': 'PROJECT_COORDINATION_BROWSER_PASSED',
}
for (const [fixture, expectedReceipt] of Object.entries(fixtures)) {
  test.skipIf(!chromium)(`${fixture} works and resets across project and workspace switches`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'project-links-browser-'))
    try {
      const build = await Bun.build({
        entrypoints: [join(import.meta.dir, `fixtures/${fixture}.tsx`)],
        outdir: directory,
        target: 'browser',
        define: { 'process.env.NODE_ENV': '"development"' },
        plugins: [{
          name: 'vite-pdf-worker-url',
          setup(build) {
            // The button barrel imports the PDF components. The settings harness never mounts them.
            build.onResolve({ filter: /pdf[.]worker[.]min[.]mjs[?]url$/ }, args => ({
              path: args.path, namespace: 'vite-pdf-worker-url',
            }))
            build.onLoad({ filter: /.*/, namespace: 'vite-pdf-worker-url' }, () => ({
              contents: 'export default ""', loader: 'js',
            }))
          },
        }],
      })
      expect(build.success, build.logs.join('\n')).toBe(true)
      const page = join(directory, 'index.html')
      await Bun.write(page, `<!doctype html><div id="root"></div><pre id="result"></pre><script type="module" src="./${fixture}.js"></script>`)
      for (const size of ['390,844', '1280,900']) {
        const browser = Bun.spawnSync({
          cmd: [
            chromium!, '--headless', '--disable-gpu', '--no-first-run', '--allow-file-access-from-files',
            `--window-size=${size}`, `--user-data-dir=${join(directory, size)}`,
            '--virtual-time-budget=1500', '--dump-dom', pathToFileURL(page).href,
          ],
          timeout: 12_000,
        })
        const output = browser.stdout.toString()
        const receipt = output.match(/<pre id="result">([^<]*)<\/pre>/)?.[1]
        expect(browser.exitCode, browser.stderr.toString()).toBe(0)
        expect(receipt).toBe(expectedReceipt)
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }, 30_000)
}
