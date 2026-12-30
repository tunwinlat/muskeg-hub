import { describe, expect, it, mock } from 'bun:test'
import { FakeWebContents, eventFrom } from '../renderer-transport/__tests__/fakes'
import type { IpcEventLike } from '../renderer-transport/types'
import { UNTRUSTED_IPC_SENDER, type SenderPolicy } from '../trusted-ipc'
import { CRAFTY_WINDOW_ID, MAIN_WINDOW_ID, trustedIpcHarness } from './trusted-ipc-fakes'

const main = () => new FakeWebContents(MAIN_WINDOW_ID)
const crafty = () => new FakeWebContents(CRAFTY_WINDOW_ID)

/** Every way a caller can be wrong, for any policy. */
function refusedSenders(): Array<[string, ReturnType<typeof eventFrom>]> {
  const destroyed = main()
  destroyed.destroyedFlag = true
  const navigatedAway = main()
  ;(navigatedAway.mainFrame as { url: string }).url = 'https://evil.example/'
  return [
    ['a webContents the app did not create as a window', eventFrom(new FakeWebContents(99))],
    ['a frame inside the page', eventFrom(main(), { subFrame: true })],
    ['a frame that is gone', eventFrom(main(), { noFrame: true })],
    ['a destroyed webContents', eventFrom(destroyed)],
    ['a window showing a page that is not the app', eventFrom(navigatedAway)],
    ['no sender at all', {} as never],
  ]
}

describe('trusted IPC: handle', () => {
  for (const policy of ['main-window', 'app-window', 'crafty-window'] as SenderPolicy[]) {
    it(`${policy}: refuses a bad sender without running the handler`, () => {
      const h = trustedIpcHarness()
      const listener = mock(() => 'ran')
      h.ipc.handle('test:channel', policy, listener)
      for (const [, event] of refusedSenders()) {
        expect(() => h.fake.invoke('test:channel', event)).toThrow(UNTRUSTED_IPC_SENDER)
      }
      expect(listener).not.toHaveBeenCalled()
      expect(h.log.warnings).toHaveLength(refusedSenders().length)
      expect(h.log.warnings[0]).toContain('test:channel')
    })
  }

  it('main-window: a main window passes, with its arguments; Crafty does not', async () => {
    const h = trustedIpcHarness()
    h.ipc.handle('test:channel', 'main-window', async (_event, a: number, b: number) => a + b)
    expect(await h.fake.invoke('test:channel', eventFrom(main()), 2, 3)).toBe(5)
    expect(() => h.fake.invoke('test:channel', eventFrom(crafty()), 2, 3)).toThrow(UNTRUSTED_IPC_SENDER)
  })

  it('app:relaunch does not run the relaunch callback for an app iframe', () => {
    const h = trustedIpcHarness()
    const relaunch = mock(() => {})
    h.ipc.handle('app:relaunch', 'main-window', relaunch)
    expect(() => h.fake.invoke('app:relaunch', eventFrom(main(), { subFrame: true }))).toThrow(UNTRUSTED_IPC_SENDER)
    expect(relaunch).not.toHaveBeenCalled()
  })

  it('app-window: a main window and the Crafty window pass', async () => {
    const h = trustedIpcHarness()
    h.ipc.handle('test:channel', 'app-window', () => 'ok')
    expect(await h.fake.invoke('test:channel', eventFrom(main()))).toBe('ok')
    expect(await h.fake.invoke('test:channel', eventFrom(crafty()))).toBe('ok')
  })

  it('crafty-window: only the Crafty window passes; a main window does not', async () => {
    const h = trustedIpcHarness()
    h.ipc.handle('test:channel', 'crafty-window', () => 'ok')
    expect(await h.fake.invoke('test:channel', eventFrom(crafty()))).toBe('ok')
    expect(() => h.fake.invoke('test:channel', eventFrom(main()))).toThrow(UNTRUSTED_IPC_SENDER)
  })

  it('looks windows up per message: a window closed after registration is refused', async () => {
    const h = trustedIpcHarness()
    h.ipc.handle('test:channel', 'main-window', () => 'ok')
    expect(await h.fake.invoke('test:channel', eventFrom(main()))).toBe('ok')
    h.mainWindowIds.delete(MAIN_WINDOW_ID)
    expect(() => h.fake.invoke('test:channel', eventFrom(main()))).toThrow(UNTRUSTED_IPC_SENDER)
  })

  it('an unknown policy name refuses everything', () => {
    const h = trustedIpcHarness()
    h.ipc.handle('test:channel', 'anyone' as unknown as SenderPolicy, () => 'ran')
    expect(() => h.fake.invoke('test:channel', eventFrom(main()))).toThrow(UNTRUSTED_IPC_SENDER)
  })

  it('does not tell the caller why it was refused', () => {
    const h = trustedIpcHarness()
    h.ipc.handle('test:channel', 'main-window', () => 'ran')
    expect(() => h.fake.invoke('test:channel', eventFrom(main(), { subFrame: true }))).toThrow(new Error(UNTRUSTED_IPC_SENDER))
  })
})

describe('trusted IPC: custom policy', () => {
  it('sees the arguments, and a refusal never runs the handler', async () => {
    const h = trustedIpcHarness()
    const listener = mock(() => 'ran')
    h.ipc.handle('test:channel', (_event, { args }) => (args[0] === 'mine' ? { ok: true, webContents: main() } : { ok: false, reason: 'not yours' }), listener)
    expect(await h.fake.invoke('test:channel', eventFrom(main()), 'mine')).toBe('ran')
    expect(() => h.fake.invoke('test:channel', eventFrom(main()), 'theirs')).toThrow(UNTRUSTED_IPC_SENDER)
    expect(listener).toHaveBeenCalledTimes(1)
    expect(h.log.warnings[0]).toContain('not yours')
  })

  it('a policy that throws refuses', () => {
    const h = trustedIpcHarness()
    h.ipc.handle('test:channel', () => { throw new Error('boom') }, () => 'ran')
    expect(() => h.fake.invoke('test:channel', eventFrom(main()))).toThrow(UNTRUSTED_IPC_SENDER)
  })
})

describe('trusted IPC: on', () => {
  it('runs for a trusted sender and drops a bad one without throwing', () => {
    const h = trustedIpcHarness()
    const listener = mock((_event: unknown, _value: string) => {})
    h.ipc.on('test:event', 'main-window', listener)
    h.fake.send('test:event', eventFrom(main()), 'hello')
    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener.mock.calls[0]![1]).toBe('hello')

    for (const [, event] of refusedSenders()) h.fake.send('test:event', event, 'nope')
    h.fake.send('test:event', eventFrom(crafty()), 'nope')
    expect(listener).toHaveBeenCalledTimes(1)
    expect(h.log.warnings.length).toBe(refusedSenders().length + 1)
  })

  it('answers a refused synchronous caller with undefined so sendSync does not hang', () => {
    const h = trustedIpcHarness()
    const listener = mock((_event: unknown) => {})
    h.ipc.on('test:sync', 'main-window', listener)
    const refused = { ...(refusedSenders()[0]![1] as object) } as IpcEventLike
    refused.returnValue = 'unset'
    h.fake.send('test:sync', refused, 'x')
    expect(listener).not.toHaveBeenCalled()
    expect('returnValue' in refused && refused.returnValue === undefined).toBe(true)
    // A trusted sender's returnValue is the listener's to set
    const ok = { ...(eventFrom(main()) as object) } as IpcEventLike
    h.fake.send('test:sync', ok, 'x')
    expect(listener).toHaveBeenCalledTimes(1)
    expect(ok.returnValue).toBeUndefined()
  })
})
