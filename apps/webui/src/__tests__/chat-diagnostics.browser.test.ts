import { expect, test } from 'bun:test'

const browser = '/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser'
const available = await Bun.file(browser).exists() && !!Bun.which('xvfb-run')

test.skipIf(!available)('capture reports actual composer state in WebKit', async () => {
  const build = await Bun.build({ entrypoints: [new URL('./chat-diagnostics.browser-fixture.ts', import.meta.url).pathname], target: 'browser' })
  expect(build.success).toBe(true)
  const script = await build.outputs[0]!.text()
  let report!: (value: { failures: string[], count: number }) => void
  const result = new Promise<{ failures: string[], count: number }>(resolve => { report = resolve })
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    if (new URL(req.url).pathname === '/result' && req.method === 'POST') {
      report(await req.json())
      return new Response('ok')
    }
    return new Response(`<!doctype html><html><body><script>${script}</script></body></html>`, { headers: { 'content-type': 'text/html' } })
  } })
  const child = Bun.spawn(['xvfb-run', '-a', browser, `http://127.0.0.1:${server.port}/`], { stdout: 'ignore', stderr: 'ignore' })
  try {
    const outcome = await Promise.race([result, Bun.sleep(15000).then(() => { throw new Error('WebKit fixture timed out') })])
    expect(outcome.count).toBe(10)
    expect(outcome.failures).toEqual([])
  } finally {
    child.kill()
    server.stop(true)
  }
}, 20000)
