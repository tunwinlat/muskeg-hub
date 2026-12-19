import { describe, expect, it } from 'bun:test'
import { FakeWebContents, eventFrom, isTestAppUrl } from '../renderer-transport/__tests__/fakes'
import { createToolbarSenderPolicy, TOOLBAR_FALLBACK_URL_PREFIX, type ToolbarViewLike } from '../browser-toolbar-sender'
import { UNTRUSTED_IPC_SENDER, createTrustedIpc } from '../trusted-ipc'
import { FakeIpcMain, silentLog } from '../renderer-transport/__tests__/fakes'

const TOOLBAR_URL = 'file:///path/to/dist/renderer/browser-toolbar.html?instanceId=pane-a'

function setup() {
  const toolbars = new Map<string, FakeWebContents & { toolbarDestroyed?: boolean }>([
    ['pane-a', new FakeWebContents(101)],
    ['pane-b', new FakeWebContents(102)],
  ])
  for (const wc of toolbars.values()) (wc.mainFrame as { url: string }).url = TOOLBAR_URL
  const views = (): ToolbarViewLike[] => [...toolbars].map(([instanceId, wc]) => ({
    instanceId,
    webContentsId: wc.id,
    isDestroyed: () => wc.destroyedFlag,
  }))
  const fake = new FakeIpcMain()
  const log = silentLog()
  const ipc = createTrustedIpc({
    ipcMain: fake,
    isMainWindowWebContents: () => false,
    isCraftyWebContents: () => false,
    isAppUrl: isTestAppUrl,
    log,
  })
  let destroyed: string[] = []
  ipc.handle('browser-toolbar:destroy', createToolbarSenderPolicy(views), (_event, instanceId: string) => { destroyed.push(instanceId) })
  return {
    toolbars,
    log,
    destroyed: () => destroyed,
    call: (event: ReturnType<typeof eventFrom>, ...args: unknown[]) => fake.invoke('browser-toolbar:destroy', event, ...args),
  }
}

describe('browser toolbar IPC sender', () => {
  it('accepts a pane\'s own toolbar page, about that pane', () => {
    const s = setup()
    s.call(eventFrom(s.toolbars.get('pane-a')!), 'pane-a')
    expect(s.destroyed()).toEqual(['pane-a'])
  })

  it('accepts the inline fallback page the toolbar view shows when its page fails to load', () => {
    const s = setup()
    const wc = s.toolbars.get('pane-a')!
    ;(wc.mainFrame as { url: string }).url = `${TOOLBAR_FALLBACK_URL_PREFIX}%3Chtml%3E`
    s.call(eventFrom(wc), 'pane-a')
    expect(s.destroyed()).toEqual(['pane-a'])
  })

  it('refuses another pane\'s toolbar naming this instance', () => {
    const s = setup()
    expect(() => s.call(eventFrom(s.toolbars.get('pane-b')!), 'pane-a')).toThrow(UNTRUSTED_IPC_SENDER)
    expect(s.destroyed()).toEqual([])
    expect(s.log.warnings[0]).toContain('another instance')
  })

  it('refuses a webContents that is not a toolbar (the page view, the overlay, a main window)', () => {
    const s = setup()
    const page = new FakeWebContents(201)
    ;(page.mainFrame as { url: string }).url = TOOLBAR_URL
    expect(() => s.call(eventFrom(page), 'pane-a')).toThrow(UNTRUSTED_IPC_SENDER)
    expect(s.destroyed()).toEqual([])
  })

  it('refuses a frame inside the toolbar page', () => {
    const s = setup()
    expect(() => s.call(eventFrom(s.toolbars.get('pane-a')!, { subFrame: true }), 'pane-a')).toThrow(UNTRUSTED_IPC_SENDER)
    expect(s.destroyed()).toEqual([])
  })

  it('refuses a toolbar view that has been navigated to another site', () => {
    const s = setup()
    const wc = s.toolbars.get('pane-a')!
    ;(wc.mainFrame as { url: string }).url = 'https://evil.example/'
    expect(() => s.call(eventFrom(wc), 'pane-a')).toThrow(UNTRUSTED_IPC_SENDER)
    expect(s.destroyed()).toEqual([])
  })

  it('refuses a destroyed toolbar, an unknown instance and a missing or non-string instance id', () => {
    const s = setup()
    const gone = s.toolbars.get('pane-b')!
    gone.destroyedFlag = true
    expect(() => s.call(eventFrom(gone), 'pane-b')).toThrow(UNTRUSTED_IPC_SENDER)
    const own = eventFrom(s.toolbars.get('pane-a')!)
    for (const arg of ['no-such-pane', undefined, null, 7, { id: 'pane-a' }, ['pane-a']]) {
      expect(() => s.call(own, arg)).toThrow(UNTRUSTED_IPC_SENDER)
    }
    expect(() => s.call(own)).toThrow(UNTRUSTED_IPC_SENDER)
    expect(s.destroyed()).toEqual([])
  })
})
