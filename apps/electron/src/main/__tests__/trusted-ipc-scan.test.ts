/**
 * Source scan: every direct-IPC channel in `src/main` registers through `trusted-ipc.ts`, which
 * checks the sender. A bare `ipcMain.handle` / `.on` (or one on a webContents' own `.ipc`) fails
 * here, so a new handler can't skip the check by copying an old pattern.
 *
 * Besides `ipcMain.handle` / `.on`, the scan also flags the ways around them: an `ipcMain as x`
 * import or `= ipcMain` alias, a webContents' `.ipc` (property access or destructuring), a
 * wrapper-style `ipc.handle|on|once(` in a file that has no `TrustedIpc` to call it on, any
 * `ipc.once(`, and a listener on the raw `'ipc-message'` / `'ipc-message-sync'` events.
 *
 * Only these files touch `ipcMain`:
 * - `trusted-ipc.ts` registers every channel behind the sender check.
 * - `renderer-transport/manager.ts` registers the transport's channels and runs the same check
 *   itself in each handler (asserted below).
 * - `index.ts` and `renderer-transport/index.ts` only hand the object on to those two.
 */

import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const MAIN = join(import.meta.dir, '..')

const REGISTERS = /\bipcMain\s*\.\s*(handle|handleOnce|on|once|addListener|prependListener|prependOnceListener)\s*\(/
const WEBCONTENTS_IPC = /\.ipc\s*\.\s*(handle|handleOnce|on|once)\s*\(/
const MENTIONS = /\bipcMain\b/
/** Ways to rename `ipcMain` so the patterns above don't see it. Checked on import lines too. */
const ALIASES = /\bipcMain\s+as\s+\w+|=\s*(?:\w+\.)?ipcMain\b/
/** `webContents.ipc` taken as a property or destructured, then used under another name. */
const WEBCONTENTS_IPC_ACCESS = /\.ipc\b(?!\s*\.\s*(?:handle|handleOnce|on|once)\s*\()|\{[^}]*\bipc\b[^}]*\}\s*=/
/** A call shaped like the wrapper's. Fine only where a `TrustedIpc` is in scope. */
const WRAPPER_CALL = /(?<![.\w])ipc\s*\.\s*(handle|on|once)\s*\(/
const RAW_IPC_EVENTS = /['"`]ipc-message(?:-sync)?['"`]/

/** Code only: comments and import lines mention `ipcMain` freely. */
function codeLines(text: string): Array<{ n: number; line: string }> {
  return text.split('\n')
    .map((line, i) => ({ n: i + 1, line }))
    .filter(({ line }) => {
      const t = line.trimStart()
      return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*') && !/^import\b/.test(t)
    })
}

/** Lines that register an IPC channel (or name `ipcMain`) in `text`. */
export function ipcUses(text: string): { registers: number[]; mentions: number[] } {
  const lines = codeLines(text)
  return {
    registers: lines.filter(({ line }) => REGISTERS.test(line) || WEBCONTENTS_IPC.test(line)).map(({ n }) => n),
    mentions: lines.filter(({ line }) => MENTIONS.test(line)).map(({ n }) => n),
  }
}

/** Lines that get around the wrapper without a plain `ipcMain.handle(`. */
export function ipcBypasses(text: string): number[] {
  const hasTrustedIpc = /TrustedIpc\b/.test(text) // the type, or createTrustedIpc()
  const lines = text.split('\n').map((line, i) => ({ n: i + 1, line }))
    .filter(({ line }) => { const t = line.trimStart(); return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*') })
  return lines.filter(({ line }) =>
    ALIASES.test(line) ||
    (!/^\s*import\b/.test(line) && (WEBCONTENTS_IPC_ACCESS.test(line) || RAW_IPC_EVENTS.test(line))) ||
    /(?<![.\w])ipc\s*\.\s*once\s*\(/.test(line) ||
    (!hasTrustedIpc && WRAPPER_CALL.test(line)),
  ).map(({ n }) => n)
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : sourceFiles(path)
    return /\.tsx?$/.test(name) ? [path] : []
  })
}

/** Only the three fixed link-grant channels may use the stricter main-window helper. */
function transportHandlerHasGuard(handler: string): boolean {
  if (/^\s*RENDERER_RPC\.LINK_GRANTS_(?:LIST|REVOKE|CLEAR)\s*,/.test(handler)) {
    return /this\.runLinkGrants\(event,\s*hostId,/.test(handler)
  }
  return /this\.(handleInit|hostFor|runOAuth)\(/.test(handler)
}

/** Registers channels itself, so it must run the sender check in every handler. */
const REGISTERS_OWN_CHANNELS = ['trusted-ipc.ts', 'renderer-transport/manager.ts']
/** Mentions `ipcMain` to pass it on, never to register. */
const PASSES_IPC_MAIN_ON = ['index.ts', 'renderer-transport/index.ts']

const files = sourceFiles(MAIN).map(path => ({ name: relative(MAIN, path), text: readFileSync(path, 'utf8') }))

describe('ipcMain use in src/main', () => {
  it('the scan finds the files that use ipcMain (it is not vacuous)', () => {
    const users = files.filter(({ text }) => ipcUses(text).mentions.length > 0).map(({ name }) => name).sort()
    expect(users).toEqual([...REGISTERS_OWN_CHANNELS, ...PASSES_IPC_MAIN_ON].sort())
  })

  it('no file outside the allowed ones names ipcMain or registers on a webContents.ipc', () => {
    const allowed = new Set([...REGISTERS_OWN_CHANNELS, ...PASSES_IPC_MAIN_ON])
    const offenders = files.flatMap(({ name, text }) => {
      const uses = ipcUses(text)
      if (allowed.has(name)) return []
      return [...uses.mentions, ...uses.registers].map(n => `${name}:${n}`)
    })
    expect(offenders).toEqual([])
  })

  it('nothing goes around the wrapper: no alias of ipcMain, webContents.ipc access, ipc.once or raw ipc-message listener', () => {
    const offenders = files.flatMap(({ name, text }) => ipcBypasses(text).map(n => `${name}:${n}`))
    expect(offenders).toEqual([])
  })

  it('index.ts files hand ipcMain on but never register a channel on it', () => {
    for (const name of PASSES_IPC_MAIN_ON) {
      const file = files.find(f => f.name === name)!
      expect({ name, registers: ipcUses(file.text).registers }).toEqual({ name, registers: [] })
    }
  })

  it('app:relaunch requires a main-window sender', () => {
    const { text } = files.find(({ name }) => name === 'index.ts')!
    expect(text.match(/ipc\.handle\(\s*'app:relaunch'\s*,\s*'main-window'\s*,/g)).toHaveLength(1)
  })

  it('trusted-ipc.ts registers only inside the sender check', () => {
    const text = files.find(f => f.name === 'trusted-ipc.ts')!.text
    const registrations = text.split(/\bdeps\.ipcMain\.(?:handle|on)\(/).slice(1)
    expect(registrations).toHaveLength(2)
    for (const body of registrations) {
      expect(body.indexOf('check(policy, event, args)')).toBeGreaterThan(-1)
      expect(body.indexOf('check(policy, event, args)')).toBeLessThan(body.indexOf('listener(event'))
    }
  })

  it('every renderer-transport handler runs the sender check before it does anything', () => {
    const text = files.find(f => f.name === 'renderer-transport/manager.ts')!.text
    const registrations = text.split(/\bipcMain\.(?:handle|on)\(/).slice(1)
    expect(registrations.length).toBeGreaterThanOrEqual(8)
    for (const body of registrations) {
      const handler = body.slice(0, body.indexOf('\n\n') === -1 ? undefined : body.indexOf('\n\n'))
      expect(transportHandlerHasGuard(handler)).toBe(true)
    }
    // ...and the common sender paths end in validateRendererSender.
    expect(text.match(/validateRendererSender\(/g)!.length).toBeGreaterThanOrEqual(2)
    const helper = text.split('private async runLinkGrants<T>')[1]?.split('private hostFor(')[0] ?? ''
    expect(helper).toMatch(/const host = this\.hostFor\(event, hostId\)/)
    expect(helper).toMatch(/if \(host === 'untrusted'\) return UNTRUSTED/)
    expect(helper).toMatch(/if \(!host\) return NO_HOST/)
    expect(helper).toMatch(/if \(!this\.deps\.isLinkGrantWebContents\?\.\(event\.sender\.id\)\) return UNTRUSTED/)
    expect(helper.indexOf('this.hostFor(event, hostId)')).toBeLessThan(helper.indexOf('value: run()'))
    expect(helper.indexOf("if (host === 'untrusted')")).toBeLessThan(helper.indexOf('value: run()'))
    expect(helper.indexOf('if (!host)')).toBeLessThan(helper.indexOf('value: run()'))
    expect(helper.indexOf('isLinkGrantWebContents')).toBeLessThan(helper.indexOf('value: run()'))
    expect(helper.indexOf('value: run()')).toBeGreaterThan(-1)
  })
})

describe('the scan itself', () => {
  it('allows the dedicated link helper only on the three fixed channels', () => {
    for (const channel of ['LIST', 'REVOKE', 'CLEAR']) {
      expect(transportHandlerHasGuard(`RENDERER_RPC.LINK_GRANTS_${channel}, (event, hostId) => this.runLinkGrants(event, hostId, () => value)`)).toBe(true)
      expect(transportHandlerHasGuard(`RENDERER_RPC.LINK_GRANTS_${channel}, () => value`)).toBe(false)
    }
    expect(transportHandlerHasGuard('RENDERER_RPC.UNRELATED, (event, hostId) => this.runLinkGrants(event, hostId, () => value)')).toBe(false)
  })
  it('flags bare registrations in any spelling', () => {
    for (const code of [
      `ipcMain.handle('x:y', () => 1)`,
      `  ipcMain.on('x:y', () => {})`,
      `ipcMain . once('x:y', fn)`,
      `electron.ipcMain.handle('x:y', fn)`,
      `win.webContents.ipc.handle('x:y', fn)`,
    ]) {
      expect(ipcUses(code).registers).toEqual([1])
    }
  })

  it('ignores comments and imports, and notices passing ipcMain on', () => {
    expect(ipcUses(`// ipcMain.handle('x', f)\n * ipcMain.on('x', f)\nimport { ipcMain } from 'electron'`)).toEqual({ registers: [], mentions: [] })
    expect(ipcUses(`registerThing(ipcMain, deps)`)).toEqual({ registers: [], mentions: [1] })
  })

  it('flags the ways around the wrapper', () => {
    for (const code of [
      `import { ipcMain as ipc2 } from 'electron'`,
      `const bus = ipcMain`,
      `const bus = electron.ipcMain`,
      `const wcIpc = win.webContents.ipc`,
      `const { ipc } = win.webContents`,
      `win.webContents.on('ipc-message', fn)`,
      `wc.on("ipc-message-sync", fn)`,
      `ipc.once('x:y', 'main-window', fn)`,
    ]) {
      expect(ipcBypasses(`class Thing { go() {} }\n${code}`)).toEqual([2])
    }
    // A wrapper-style call is only fine where a TrustedIpc is in scope
    expect(ipcBypasses(`ipc.handle('x:y', 'main-window', fn)`)).toEqual([1])
    expect(ipcBypasses(`import type { TrustedIpc } from './trusted-ipc'\nipc.handle('x:y', 'main-window', fn)\nipc.on('x', 'main-window', fn)`)).toEqual([])
  })

  it('does not flag the wrapper itself, comments or plain ipcMain imports', () => {
    expect(ipcBypasses(`import { app, ipcMain } from 'electron'\n// const x = ipcMain\n * ipc-message`)).toEqual([])
    expect(ipcBypasses(`import type { TrustedIpc } from './trusted-ipc'\nipc.handle('a', 'main-window', f)`)).toEqual([])
  })
})
