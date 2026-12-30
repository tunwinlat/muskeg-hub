/**
 * The main and Crafty windows are sandboxed, so `bootstrap-preload.cjs` may `require` only
 * `electron` (plus a few polyfilled built-ins). This builds the real preload the way the
 * build does and checks the output, so a Node-only import (`ws`, `node:crypto`, `http`, ...)
 * sneaking back into the preload's import graph fails here instead of at runtime, where it
 * would leave a window without `window.electronAPI`.
 */

import { describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import { findDisallowedRequires, SANDBOX_ALLOWED_REQUIRES } from '../../../../../scripts/check-preload-sandbox.mjs'

const ROOT = resolve(import.meta.dir, '../../../../..')
const ENTRY = join(ROOT, 'apps/electron/src/preload/bootstrap.ts')

async function bundle(entry: string, platform: 'browser' | 'node'): Promise<string> {
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    platform,
    format: 'cjs',
    external: ['electron'],
    write: false,
    logLevel: 'silent',
  })
  return result.outputFiles[0].text
}

function requiredModules(source: string): string[] {
  return [...new Set([...source.matchAll(/\b(?:__)?require\(\s*"([^"]+)"\s*\)/g)].map(m => m[1]))].sort()
}

describe('bootstrap preload bundle', () => {
  it('requires nothing but electron, built the way the build builds it', async () => {
    const output = await bundle(ENTRY, 'browser')
    expect(requiredModules(output)).toEqual(['electron'])
    expect(findDisallowedRequires(output)).toEqual([])
  })

  it('exposes the typed remote operations and no arbitrary-URL cross-server call (#124)', async () => {
    const output = await bundle(ENTRY, 'browser')
    expect(output).not.toContain('invokeOnServer')
    expect(output).not.toContain('server:invokeOnServer')
    expect(output).toContain('server:createRemoteWorkspace')
    expect(output).toContain('server:importResourceToWorkspace')
    expect(output).toContain('server:copyServerToken')
    expect(output).toContain('linuxSandbox:getStatus')
    expect(output).toContain('linuxSandbox:revokeAlways')
  })

  it('does not pull in the Node-only transport pieces', async () => {
    const output = await bundle(ENTRY, 'browser')
    // Left in main: the WebSocket clients, the router, the loopback listener, the OAuth runners
    expect(output).not.toContain('class WsRpcClient')
    expect(output).not.toContain('class RoutedClient')
    expect(output).not.toContain('createCallbackServer')
    expect(output).not.toContain('shell.openExternal')
    expect(output).not.toContain('CRAFT_SERVER_TOKEN')
  })

  it('exposes electronAPI through the context bridge', async () => {
    const output = await bundle(ENTRY, 'browser')
    expect(output).toContain('exposeInMainWorld("electronAPI"')
  })

  it('uses direct IPC for server settings changes', async () => {
    const output = await bundle(ENTRY, 'browser')
    expect(output).toContain('ipcRenderer.invoke("server:setConfig"')
    expect(output).toContain('ipcRenderer.invoke("server:regenerateToken"')
    expect(output).not.toContain('settings:setServerConfig')
  })

  it('the browser platform refuses a Node built-in anywhere in the import graph', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'preload-bundle-'))
    try {
      const entry = join(dir, 'entry.ts')
      writeFileSync(entry, `import { randomUUID } from 'node:crypto'\nexport const id = randomUUID()\n`)
      await expect(bundle(entry, 'browser')).rejects.toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('the output check flags Node modules, node: specifiers and dynamic requires', () => {
    expect(findDisallowedRequires('require("electron");require("events");require("timers");require("url")')).toEqual([])
    expect(findDisallowedRequires('require("electron");require("node:crypto");require("ws");__require("http")'))
      .toEqual(['http', 'node:crypto', 'ws'])
    expect(findDisallowedRequires('require("node:events")')).toEqual(['node:events'])
    expect(findDisallowedRequires('const m = "x"; require(m)')).toEqual(['<dynamic require>'])
    expect(SANDBOX_ALLOWED_REQUIRES).toContain('electron')
  })

  it('the output check flags dynamic import() and require.resolve, but not mentions in comments', () => {
    expect(findDisallowedRequires('const m = await import("node:fs")')).toEqual(['<dynamic import()>'])
    expect(findDisallowedRequires('import (x)')).toEqual(['<dynamic import()>'])
    expect(findDisallowedRequires('const p = require.resolve("x")')).toEqual(['<require.resolve>'])
    expect(findDisallowedRequires('const p = require . resolve ("x")')).toEqual(['<require.resolve>'])
    expect(findDisallowedRequires('// an inline `import()` of an ESM path\n/**\n * uses import() too\n */\nconst ok = 1')).toEqual([])
    expect(findDisallowedRequires('const a = obj.import(1); const b = reimport(2); const c = 1 // import(x)')).toEqual([])
  })

  it('the old Node-based preload would have failed the check (regression guard)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'preload-bundle-'))
    try {
      const entry = join(dir, 'entry.ts')
      writeFileSync(entry, `import { randomUUID } from 'node:crypto'\nimport { createServer } from 'http'\nexport const x = [randomUUID, createServer]\n`)
      const output = await bundle(entry, 'node')
      expect(findDisallowedRequires(output)).toEqual(expect.arrayContaining(['http']))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('every build path bundles the renderer preload for the browser platform', () => {
  const read = (path: string) => readFileSync(join(ROOT, path), 'utf8')
  const bootstrapLine = (text: string) => text.split('\n').filter(line => line.includes('preload/bootstrap.ts'))

  it('apps/electron/package.json build:preload (also used by build:win) and the Windows script', () => {
    const pkg = JSON.parse(read('apps/electron/package.json')) as { scripts: Record<string, string> }
    expect(pkg.scripts['build:preload']).toContain('--platform=browser')
    expect(pkg.scripts['build:preload']).not.toContain('--platform=node')
    expect(pkg.scripts['build:preload']).toContain('check-preload-sandbox.mjs')
    expect(pkg.scripts['build:win']).toContain('build:preload')

    const win = bootstrapLine(read('scripts/build/win32.ts'))
    expect(win.length).toBe(1)
    expect(win[0]).toContain('--platform=browser')
    expect(read('scripts/build/win32.ts')).toContain('check-preload-sandbox.mjs')
  })

  it('electron:build:preload and the dev watcher', () => {
    const script = read('scripts/electron-build-preload.ts')
    expect(script).toMatch(/bootstrap\.ts[\s\S]{0,200}platform: "browser"/)
    expect(script).toContain('assertSandboxSafePreload')
    const dev = read('scripts/electron-dev.ts')
    expect(dev).toMatch(/preload\/bootstrap\.ts[\s\S]{0,200}platform: "browser"/)
  })
})
