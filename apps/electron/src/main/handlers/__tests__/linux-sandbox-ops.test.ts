import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  LINUX_SANDBOX_IPC,
  createLinuxSandboxSenderCheck,
  getLinuxSandboxStatusOp,
  registerLinuxSandboxOps,
  revokeLinuxSandboxAlwaysOp,
  type LinuxSandboxOpsDeps,
} from '../linux-sandbox-ops'
import type { LinuxSandboxStatus } from '../../linux-sandbox'
import { FakeWebContents, eventFrom, isTestAppUrl } from '../../renderer-transport/__tests__/fakes'
import { CRAFTY_WINDOW_ID, trustedIpcHarness } from '../../__tests__/trusted-ipc-fakes'

const MAIN_WINDOW_ID = 7 // same id as the trusted-IPC harness's main window
const STATUS: LinuxSandboxStatus = { applicable: true, sandboxed: false, code: 'always-saved', alwaysSaved: true }

function harness() {
  const calls = { status: 0, revoke: 0 }
  const deps: LinuxSandboxOpsDeps = {
    getStatus: () => { calls.status++; return STATUS },
    revokeAlways: () => { calls.revoke++; return { ok: true, removed: true } },
    checkSender: createLinuxSandboxSenderCheck((id) => id === MAIN_WINDOW_ID, isTestAppUrl),
  }
  return { deps, calls, trusted: () => eventFrom(new FakeWebContents(MAIN_WINDOW_ID)) }
}

describe('linux sandbox IPC', () => {
  it('registers exactly the two fixed channels', () => {
    const { ipc: trusted, fake: ipc } = trustedIpcHarness()
    registerLinuxSandboxOps(trusted, harness().deps)
    expect([...ipc.handlers.keys()].sort()).toEqual(['linuxSandbox:getStatus', 'linuxSandbox:revokeAlways'])
    expect(LINUX_SANDBOX_IPC).toEqual({ GET_STATUS: 'linuxSandbox:getStatus', REVOKE_ALWAYS: 'linuxSandbox:revokeAlways' })
  })

  it('a trusted window gets the status and can revoke', () => {
    const h = harness()
    const { ipc: trusted, fake: ipc } = trustedIpcHarness()
    registerLinuxSandboxOps(trusted, h.deps)
    expect(ipc.invoke(LINUX_SANDBOX_IPC.GET_STATUS, h.trusted())).toEqual(STATUS)
    expect(ipc.invoke(LINUX_SANDBOX_IPC.REVOKE_ALWAYS, h.trusted())).toEqual({ ok: true, removed: true })
    expect(h.calls).toEqual({ status: 1, revoke: 1 })
  })

  const extraArgs: Array<[string, unknown[]]> = [
    ['a path', ['/path/to/anything']],
    ['an object', [{ markerPath: '/path/to/anything' }]],
    ['undefined', [undefined]],
    ['two values', ['a', 'b']],
  ]
  for (const [label, args] of extraArgs) {
    it(`refuses extra arguments (${label}) and does nothing`, () => {
      const h = harness()
      expect(() => getLinuxSandboxStatusOp(h.deps, h.trusted(), ...args)).toThrow('takes no arguments')
      expect(() => revokeLinuxSandboxAlwaysOp(h.deps, h.trusted(), ...args)).toThrow('takes no arguments')
      expect(h.calls).toEqual({ status: 0, revoke: 0 })
    })
  }

  describe('untrusted senders are refused and nothing runs', () => {
    const destroyed = new FakeWebContents(MAIN_WINDOW_ID)
    destroyed.destroyedFlag = true
    const navigatedAway = new FakeWebContents(MAIN_WINDOW_ID)
    ;(navigatedAway.mainFrame as { url?: string }).url = 'https://evil.example.com/'
    const untrusted: Array<[string, ReturnType<typeof eventFrom>]> = [
      ['not an app window', eventFrom(new FakeWebContents(99))],
      ['destroyed sender', eventFrom(destroyed)],
      ['window navigated to a foreign page', eventFrom(navigatedAway)],
      ['sub-frame (e.g. a Pages iframe)', eventFrom(new FakeWebContents(MAIN_WINDOW_ID), { subFrame: true })],
      ['no sender frame', eventFrom(new FakeWebContents(MAIN_WINDOW_ID), { noFrame: true })],
      ['no sender at all', {} as never],
    ]
    for (const [label, event] of untrusted) {
      it(label, () => {
        const h = harness()
        const { ipc: trusted, fake: ipc } = trustedIpcHarness()
        registerLinuxSandboxOps(trusted, h.deps)
        // The TrustedIpc wrapper refuses first (before the operation's own check runs)
        expect(() => ipc.invoke(LINUX_SANDBOX_IPC.GET_STATUS, event)).toThrow('Untrusted IPC sender')
        expect(() => ipc.invoke(LINUX_SANDBOX_IPC.REVOKE_ALWAYS, event)).toThrow('Untrusted IPC sender')
        expect(h.calls).toEqual({ status: 0, revoke: 0 })
      })
    }
  })

  it('the Crafty window is refused: the policy is main-window only', () => {
    const h = harness()
    const { ipc: trusted, fake: ipc } = trustedIpcHarness()
    registerLinuxSandboxOps(trusted, h.deps)
    const crafty = eventFrom(new FakeWebContents(CRAFTY_WINDOW_ID))
    expect(() => ipc.invoke(LINUX_SANDBOX_IPC.GET_STATUS, crafty)).toThrow('Untrusted IPC sender')
    expect(() => ipc.invoke(LINUX_SANDBOX_IPC.REVOKE_ALWAYS, crafty)).toThrow('Untrusted IPC sender')
    expect(h.calls).toEqual({ status: 0, revoke: 0 })
  })

  describe('wiring', () => {
    const electronSrc = resolve(import.meta.dir, '../../..')
    const read = (rel: string) => readFileSync(join(electronSrc, rel), 'utf8')

    it('the preload calls both channels with no arguments', () => {
      const src = read('preload/bootstrap.ts')
      expect(src).toContain("getLinuxSandboxStatus = () => ipcRenderer.invoke('linuxSandbox:getStatus')")
      expect(src).toContain("revokeLinuxSandboxAlways = () => ipcRenderer.invoke('linuxSandbox:revokeAlways')")
    })

    it('the typed API has no way to pass a path or save the choice', () => {
      const src = read('shared/types.ts')
      expect(src).toContain('getLinuxSandboxStatus(): Promise<')
      expect(src).toContain('revokeLinuxSandboxAlways(): Promise<')
      expect(src).not.toMatch(/(set|write|save|allow)LinuxSandbox/i)
    })

    it('main registers the ops with the same main-window sender check', () => {
      const src = read('main/index.ts')
      expect(src).toContain('registerLinuxSandboxOps(ipc,') // the TrustedIpc, not the bare ipcMain
      expect(src).not.toContain('registerLinuxSandboxOps(ipcMain')
      expect(src).toContain('createLinuxSandboxSenderCheck')
    })

    it('the ops module offers no write path: no fs import, no path argument', () => {
      const src = read('main/handlers/linux-sandbox-ops.ts')
      expect(src).not.toMatch(/from ['"](node:)?fs['"]/)
      expect(src).not.toContain('markerPath')
    })
  })
})

describe('registration in main (thin-client mode)', () => {
  const src = readFileSync(join(resolve(import.meta.dir, '../../..'), 'main/index.ts'), 'utf8')

  it('registers the sandbox channels outside every `!isClientOnly` block', () => {
    const registered = src.indexOf('registerLinuxSandboxOps(ipc')
    expect(registered).toBeGreaterThan(-1)
    // The first server-only block opens after the renderer transport; the registration comes before it,
    // so a thin client (CRAFT_SERVER_URL set) still gets the channels
    expect(registered).toBeLessThan(src.indexOf('if (!isClientOnly) {'))
    expect(src.indexOf('registerLinuxSandboxOps(ipc')).toBe(src.lastIndexOf('registerLinuxSandboxOps(ipc'))
  })

  it('does not sit under an indented server-only block', () => {
    const line = src.split('\n').find((l) => l.includes('registerLinuxSandboxOps(ipc'))!
    expect(line.startsWith('      registerLinuxSandboxOps')).toBe(true) // 6 spaces: a bare block in the ready handler
  })
})
