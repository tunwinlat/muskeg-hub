/**
 * The browser-pane toolbar view runs with `sandbox: true` (#116), so `browser-toolbar-preload.cjs`
 * may `require` only `electron` (plus a few polyfilled built-ins). This builds the real preload the
 * way the build does and checks the output, so a Node-only import added to it fails here instead
 * of at runtime, where the toolbar would be left without `window.browserToolbar`.
 */

import { describe, expect, it } from 'bun:test'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import { findDisallowedRequires } from '../../../../../scripts/check-preload-sandbox.mjs'

const ROOT = resolve(import.meta.dir, '../../../../..')
const ENTRY = join(ROOT, 'apps/electron/src/preload/browser-toolbar.ts')

async function bundle(): Promise<string> {
  const result = await build({
    entryPoints: [ENTRY],
    bundle: true,
    platform: 'browser',
    format: 'cjs',
    external: ['electron'],
    write: false,
    logLevel: 'silent',
  })
  return result.outputFiles[0].text
}

describe('browser toolbar preload bundle', () => {
  it('requires nothing but electron, built the way the build builds it', async () => {
    const output = await bundle()
    expect([...new Set([...output.matchAll(/\b(?:__)?require\(\s*"([^"]+)"\s*\)/g)].map(m => m[1]))]).toEqual(['electron'])
    expect(findDisallowedRequires(output)).toEqual([])
  })

  it('exposes the toolbar controls through the context bridge', async () => {
    const output = await bundle()
    expect(output).toContain('exposeInMainWorld("browserToolbar"')
    for (const control of ['navigate', 'goBack', 'goForward', 'reload', 'stop', 'hideWindow', 'closeWindowEntirely', 'onStateUpdate']) {
      expect(output).toContain(`${control}:`)
    }
  })
})
