/**
 * Issue #124: the production renderer CSP must not allow loopback connections. The renderer talks to the
 * local server only through the main-process transport, so `ws://127.0.0.1` / `localhost` in `connect-src`
 * only helps a compromised renderer reach the server directly. The Vite dev server still needs loopback
 * (HMR), which `rendererDevCsp` adds in serve mode only.
 *
 * Production `connect-src` is `'self'` only: no `wss:` (a compromised renderer could open its own WebSocket
 * to a remote server with a leaked token) and no `https:` (no renderer fetch/XHR needs it).
 */
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEV_CONNECT_SRC, applyDevCsp, rendererDevCsp } from '../../../vite-renderer-csp'
import { rendererBuildInput } from '../../../vite-renderer-inputs'

const PROD_PAGES = ['index.html', 'crafty.html', 'browser-toolbar.html', 'browser-empty-state.html']

const LOOPBACK = /(localhost|127\.0\.0\.1|\[::1\]|::1|0\.0\.0\.0)/i

function read(page: string): string {
  return readFileSync(join(import.meta.dir, '..', page), 'utf8')
}

function csp(html: string): string {
  const m = html.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)"/i)
  expect(m).not.toBeNull()
  return m![1]!
}

function directive(policy: string, name: string): string[] {
  const part = policy.split(';').map(p => p.trim()).find(p => p.split(/\s+/)[0] === name)
  return part ? part.split(/\s+/).slice(1) : []
}

describe('production renderer CSP', () => {
  for (const page of PROD_PAGES) {
    describe(page, () => {
      const policy = csp(read(page))

      it('connect-src has no loopback host', () => {
        const sources = directive(policy, 'connect-src')
        expect(sources.length).toBeGreaterThan(0)
        for (const s of sources) expect(s).not.toMatch(LOOPBACK)
      })

      it('connect-src has no plain ws:/http: scheme or wildcard-port source', () => {
        const sources = directive(policy, 'connect-src')
        expect(sources.filter(s => /^(ws|http):/i.test(s))).toEqual([])
        expect(sources.filter(s => s.endsWith(':*'))).toEqual([])
      })

      it('connect-src is exactly \'self\': no wss:/https: scheme or host source', () => {
        // The renderer opens no connections of its own: all RPC goes through the preload bridge to the
        // main process. `wss:` would let a compromised renderer open a WebSocket to any remote server with
        // a leaked workspace token; `https:` would let it send data to any host. Images, fonts and media
        // have their own directives.
        expect(directive(policy, 'connect-src')).toEqual(["'self'"])
        const sources = directive(policy, 'connect-src')
        expect(sources.filter(s => /^(wss?|https?):/i.test(s))).toEqual([])
      })

      it('script-src has no loopback host (React DevTools is dev-only)', () => {
        for (const s of directive(policy, 'script-src')) expect(s).not.toMatch(LOOPBACK)
      })

      it('keeps the baseline: default-src and connect-src allow self', () => {
        expect(directive(policy, 'default-src')).toContain("'self'")
        expect(directive(policy, 'connect-src')).toContain("'self'")
      })
    })
  }
})

describe('no local-file image sources (#176)', () => {
  // A locked window must not be able to show a private session's files: `file:` would load any image on
  // disk at full size (the packaged renderer is itself served from file://), and `thumbnail:` was an
  // unscoped main-process file reader. Session-file thumbnails go through the guarded server RPC instead.
  for (const page of [...PROD_PAGES, 'playground.html']) {
    describe(page, () => {
      const policy = csp(read(page))

      it('img-src allows neither file: nor thumbnail:', () => {
        const img = directive(policy, 'img-src')
        expect(img.length).toBeGreaterThan(0)
        expect(img.filter(s => /^(file|thumbnail):/i.test(s))).toEqual([])
      })

      it('object-src (when present) does not allow file:', () => {
        expect(directive(policy, 'object-src').filter(s => /^file:/i.test(s))).toEqual([])
      })

      it('no directive mentions the thumbnail: scheme', () => {
        expect(policy).not.toMatch(/thumbnail:/i)
      })

      it('the dev transform does not add them back', () => {
        const dev = csp(applyDevCsp(read(page)))
        expect(directive(dev, 'img-src').filter(s => /^(file|thumbnail):/i.test(s))).toEqual([])
        expect(directive(dev, 'object-src').filter(s => /^file:/i.test(s))).toEqual([])
      })
    })
  }

  it('index.html keeps \'self\' in img-src (bundled assets load from the packaged file:// origin)', () => {
    expect(directive(csp(read('index.html')), 'img-src')).toContain("'self'")
  })
})

describe('dev-only loopback CSP (rendererDevCsp)', () => {
  const page = read('index.html')

  it('applyDevCsp adds the dev server sources to connect-src and script-src', () => {
    const dev = csp(applyDevCsp(page))
    const connect = directive(dev, 'connect-src')
    for (const s of DEV_CONNECT_SRC) expect(connect).toContain(s)
    expect(directive(dev, 'script-src')).toContain('http://localhost:8097')
    // original sources are preserved
    for (const s of directive(csp(page), 'connect-src')) expect(connect).toContain(s)
  })

  it('applyDevCsp is idempotent and leaves pages without a CSP alone', () => {
    const once = applyDevCsp(page)
    expect(applyDevCsp(once)).toBe(once)
    expect(applyDevCsp('<html><body>no csp</body></html>')).toBe('<html><body>no csp</body></html>')
  })

  it('the plugin transforms HTML in serve mode only', () => {
    const run = (command: 'serve' | 'build') => {
      const plugin = rendererDevCsp() as any
      plugin.configResolved({ command })
      return plugin.transformIndexHtml(page) as string
    }
    expect(run('build')).toBe(page)
    expect(directive(csp(run('build')), 'connect-src').some(s => LOOPBACK.test(s))).toBe(false)
    expect(directive(csp(run('serve')), 'connect-src').some(s => LOOPBACK.test(s))).toBe(true)
  })

  it('vite.config.ts registers the dev CSP plugin', () => {
    const cfg = readFileSync(join(import.meta.dir, '..', '..', '..', 'vite.config.ts'), 'utf8')
    expect(cfg).toContain('rendererDevCsp()')
  })
})

describe('production build entry points', () => {
  const input = rendererBuildInput('/path/to/app')

  it('builds exactly the pages covered by the production CSP checks', () => {
    const built = Object.values(input).map(p => p.split('/').pop()).sort()
    expect(built).toEqual([...PROD_PAGES].sort())
  })

  it('does not ship playground.html (dev-only page with a loose CSP)', () => {
    expect(Object.keys(input)).not.toContain('playground')
    expect(Object.values(input).some(p => /playground/i.test(p))).toBe(false)
  })

  it('vite.config.ts takes its build input from rendererBuildInput, with no inline playground entry', () => {
    const cfg = readFileSync(join(import.meta.dir, '..', '..', '..', 'vite.config.ts'), 'utf8')
    expect(cfg).toContain('rendererBuildInput(__dirname)')
    expect(cfg).not.toMatch(/playground\.html/)
  })
})
