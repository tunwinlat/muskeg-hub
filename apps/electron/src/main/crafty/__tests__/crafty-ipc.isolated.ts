/**
 * Which windows may call each `crafty:*` channel. Isolated: replaces the Crafty controller (it
 * drives native macOS APIs) and the persisted-setting writer for this file only.
 */

import { describe, expect, it, mock } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const persisted: boolean[] = []

mock.module('../controller', () => ({
  // Any method returns a marker; the window checks are the only logic under test
  CraftyController: class {
    constructor(_deps: unknown) {
      return new Proxy(this, {
        get: (target, prop) => {
          if (prop === 'isCraftyWebContents') return (id: number) => id === 8
          if (prop in target) return (target as never)[prop]
          return () => 'handled'
        },
      })
    }
  },
}))

const actualConfig = await import('@craft-agent/shared/config')
mock.module('@craft-agent/shared/config', () => ({
  ...actualConfig,
  setPersistedCraftyEnabled: (enabled: boolean) => { persisted.push(enabled) },
}))

const { initCrafty } = await import('../index')
const { FakeWebContents, eventFrom } = await import('../../renderer-transport/__tests__/fakes')
const { CRAFTY_WINDOW_ID, MAIN_WINDOW_ID, trustedIpcHarness } = await import('../../__tests__/trusted-ipc-fakes')

const harness = trustedIpcHarness()
initCrafty({} as never, harness.ipc)

const main = () => eventFrom(new FakeWebContents(MAIN_WINDOW_ID))
const crafty = () => eventFrom(new FakeWebContents(CRAFTY_WINDOW_ID))

type Outcome = 'allowed' | 'refused'
/** Whether the sender check let the call through (a later argument error still counts as allowed). */
async function outcome(channel: string, event: ReturnType<typeof main>, ...args: unknown[]): Promise<Outcome> {
  try {
    await harness.fake.invoke(channel, event, ...args)
    return 'allowed'
  } catch (err) {
    return (err as Error).message === 'Untrusted IPC sender' ? 'refused' : 'allowed'
  }
}

/** Settings live in the main windows. */
const MAIN_ONLY: Array<[string, unknown[]]> = [
  ['crafty:setEnabled', [true]],
  ['crafty:openPermissionSettings', ['accessibility']],
  ['crafty:setFollow', ['off']],
  ['crafty:setDoubleTap', ['command']],
  ['crafty:setOpenWith', ['pie']],
]
/** Called from a main window and from the Crafty window. */
const BOTH: Array<[string, unknown[]]> = [
  ['crafty:getStatus', []],
  ['crafty:requestAccessibility', []],
  ['crafty:setTarget', [null]],
]

describe('crafty IPC: who may call', () => {
  const registered = [...harness.fake.handlers.keys()].sort()
  const named = new Set([...MAIN_ONLY, ...BOTH].map(([channel]) => channel))
  const craftyOnly = registered.filter(channel => !named.has(channel))

  it('crafty-only channels are everything else (the scan is not vacuous)', () => {
    expect(craftyOnly.length).toBeGreaterThanOrEqual(15)
    expect(craftyOnly).toContain('crafty:insert')
    expect(craftyOnly).toContain('crafty:transform')
  })

  it('registers exactly the channels the preload exposes', () => {
    const preload = readFileSync(join(import.meta.dir, '../../../preload/bootstrap.ts'), 'utf8')
    const exposed = [...new Set([...preload.matchAll(/ipcRenderer\.invoke\('(crafty:[A-Za-z]+)'/g)].map(m => m[1]!))].sort()
    expect(registered).toEqual(exposed)
  })

  for (const [channel, args] of MAIN_ONLY) {
    it(`${channel}: main windows only`, async () => {
      expect(await outcome(channel, main(), ...args)).toBe('allowed')
      expect(await outcome(channel, crafty(), ...args)).toBe('refused')
    })
  }

  for (const [channel, args] of BOTH) {
    it(`${channel}: a main window or the Crafty window`, async () => {
      expect(await outcome(channel, main(), ...args)).toBe('allowed')
      expect(await outcome(channel, crafty(), ...args)).toBe('allowed')
    })
  }

  it('every crafty-only channel: the Crafty window passes, a main window does not', async () => {
    for (const channel of craftyOnly) {
      expect(await outcome(channel, crafty())).toBe('allowed')
      expect(await outcome(channel, main())).toBe('refused')
    }
  })

  it('every channel refuses a sub-frame, a foreign webContents and a page that is not the app', async () => {
    const navigatedAway = new FakeWebContents(MAIN_WINDOW_ID)
    ;(navigatedAway.mainFrame as { url: string }).url = 'https://evil.example/'
    const bad = [
      eventFrom(new FakeWebContents(MAIN_WINDOW_ID), { subFrame: true }),
      eventFrom(new FakeWebContents(CRAFTY_WINDOW_ID), { subFrame: true }),
      eventFrom(new FakeWebContents(99)),
      eventFrom(navigatedAway),
    ]
    persisted.length = 0
    for (const channel of registered) {
      for (const event of bad) expect(await outcome(channel, event, true)).toBe('refused')
    }
    expect(persisted).toEqual([])
  })
})
