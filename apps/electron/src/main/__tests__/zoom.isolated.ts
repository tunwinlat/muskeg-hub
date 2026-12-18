import { beforeEach, describe, expect, it, mock } from 'bun:test'

// Isolated: replaces the electron and @craft-agent/shared/config modules for this file only.
const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
let stored: number | undefined
let focused: ReturnType<typeof fakeWindow> | null = null

function fakeWindow() {
  const contents = { setZoomFactor: mock((_factor: number) => {}), isDestroyed: () => false }
  return { webContents: contents }
}

mock.module('electron', () => ({
  BrowserWindow: { getFocusedWindow: () => focused },
}))
mock.module('@craft-agent/shared/config', () => ({
  getPersistedDefaultZoomLevel: () => stored,
  setPersistedDefaultZoomLevel: (level: number) => { stored = level },
}))

const { registerDefaultZoomIpc, resetZoomOfFocusedWindow } = await import('../zoom')
const { FakeWebContents, eventFrom } = await import('../renderer-transport/__tests__/fakes')
const { CRAFTY_WINDOW_ID, MAIN_WINDOW_ID, trustedIpcHarness } = await import('./trusted-ipc-fakes')

const mainEvent = () => eventFrom(new FakeWebContents(MAIN_WINDOW_ID))

describe('default zoom', () => {
  const windows = [fakeWindow(), fakeWindow()]

  beforeEach(() => {
    handlers.clear()
    stored = undefined
    focused = null
    for (const w of windows) w.webContents.setZoomFactor.mockClear()
    const harness = trustedIpcHarness()
    registerDefaultZoomIpc(harness.ipc, () => windows as never)
    for (const [channel, handler] of harness.fake.handlers) handlers.set(channel, handler)
  })

  it('reads 100% when nothing is stored, and snaps a stored odd value', async () => {
    expect(await handlers.get('zoom:getDefault')!(mainEvent())).toBe(100)
    stored = 118
    expect(await handlers.get('zoom:getDefault')!(mainEvent())).toBe(125)
  })

  it('stores the snapped level and zooms every app window', async () => {
    expect(await handlers.get('zoom:setDefault')!(mainEvent(), 112)).toBe(110)
    expect(stored).toBe(110)
    for (const w of windows) expect(w.webContents.setZoomFactor).toHaveBeenCalledWith(1.1)
  })

  it('refuses a sub-frame, the Crafty window and a foreign webContents', () => {
    const callers = [
      eventFrom(new FakeWebContents(MAIN_WINDOW_ID), { subFrame: true }),
      eventFrom(new FakeWebContents(CRAFTY_WINDOW_ID)),
      eventFrom(new FakeWebContents(99)),
    ]
    for (const event of callers) {
      expect(() => handlers.get('zoom:setDefault')!(event, 150)).toThrow('Untrusted IPC sender')
      expect(() => handlers.get('zoom:getDefault')!(event)).toThrow('Untrusted IPC sender')
    }
    expect(stored).toBeUndefined()
    for (const w of windows) expect(w.webContents.setZoomFactor).not.toHaveBeenCalled()
  })

  it('Reset Zoom returns the focused window to the default, not 100%', () => {
    stored = 125
    focused = windows[0]!
    resetZoomOfFocusedWindow()
    expect(windows[0]!.webContents.setZoomFactor).toHaveBeenCalledWith(1.25)
    expect(windows[1]!.webContents.setZoomFactor).not.toHaveBeenCalled()
  })
})
