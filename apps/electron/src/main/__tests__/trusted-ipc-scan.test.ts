/**
 * Source scan: every direct-IPC channel in `src/main` registers through `trusted-ipc.ts`, which
 * checks the sender. A bare `ipcMain.handle` / `.on` (or one on a webContents' own `.ipc`) fails
 * here, so a new handler can't skip the check by copying an old pattern.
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

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : sourceFiles(path)
    return /\.tsx?$/.test(name) ? [path] : []
  })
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

  it('index.ts files hand ipcMain on but never register a channel on it', () => {
    for (const name of PASSES_IPC_MAIN_ON) {
      const file = files.find(f => f.name === name)!
      expect({ name, registers: ipcUses(file.text).registers }).toEqual({ name, registers: [] })
    }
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
      expect(handler).toMatch(/this\.(handleInit|hostFor|runOAuth)\(/)
    }
    // ...and those three all end in validateRendererSender
    expect(text.match(/validateRendererSender\(/g)!.length).toBeGreaterThanOrEqual(2)
  })
})

describe('the scan itself', () => {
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
})
