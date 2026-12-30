import { describe, expect, it } from 'bun:test'
import type { WebContents } from 'electron'
import { installAppSessionPermissions } from '../session-permissions'
import { APP_URL, isTestAppUrl } from '../renderer-transport/__tests__/fakes'

const CLIPBOARD_WRITE = 'clipboard-sanitized-write'
const wc = (id: number, url = APP_URL, destroyed = false) =>
  ({ id, getURL: () => url, isDestroyed: () => destroyed }) as WebContents
const appWindow = wc(7)

function install() {
  type Details = { isMainFrame?: boolean; requestingUrl?: string }
  type Check = (contents: WebContents | null, permission: string, origin: string, details?: Details) => boolean
  type Request = (contents: WebContents | null, permission: string, callback: (allow: boolean) => void, details?: Details) => void
  let check: Check = () => { throw new Error('Permission check handler missing') }
  let request: Request = () => { throw new Error('Permission request handler missing') }
  const logged: string[] = []
  installAppSessionPermissions({
    setPermissionCheckHandler: ((handler: Check) => { check = handler }) as never,
    setPermissionRequestHandler: ((handler: Request) => { request = handler }) as never,
  }, {
    ownsWebContents: (id) => id === appWindow.id,
    isAppUrl: isTestAppUrl,
  }, (kind, permission) => logged.push(`${kind}:${permission}`))
  return {
    results(contents: WebContents | null, permission: string, details?: Details) {
      const checked = check(contents, permission, 'file://', details)
      const requested: boolean[] = []
      request(contents, permission, (allow) => requested.push(allow), details)
      return [checked, ...requested]
    },
    logged,
  }
}

describe('default session permissions', () => {
  const topLevelApp = { isMainFrame: true, requestingUrl: APP_URL }

  it('grants clipboard write only to an owned top-level app document in both permission paths', () => {
    const { results } = install()
    expect(results(appWindow, CLIPBOARD_WRITE, topLevelApp)).toEqual([true, true])
    expect(results(appWindow, CLIPBOARD_WRITE, { ...topLevelApp, isMainFrame: false })).toEqual([false, false])
    expect(results(appWindow, CLIPBOARD_WRITE, { isMainFrame: false, requestingUrl: 'about:srcdoc' })).toEqual([false, false])
    expect(results(appWindow, CLIPBOARD_WRITE, { isMainFrame: true, requestingUrl: 'file:///elsewhere/index.html' })).toEqual([false, false])
    expect(results(wc(8), CLIPBOARD_WRITE, topLevelApp)).toEqual([false, false])
    expect(results(wc(7, 'https://example.test/'), CLIPBOARD_WRITE, topLevelApp)).toEqual([false, false])
    expect(results(wc(7, APP_URL, true), CLIPBOARD_WRITE, topLevelApp)).toEqual([false, false])
  })

  it('requires positive frame attribution and does not infer trust from the top-level window', () => {
    const { results, logged } = install()
    expect(results(null, CLIPBOARD_WRITE, topLevelApp)).toEqual([false, false])
    expect(results(appWindow, CLIPBOARD_WRITE, { isMainFrame: true })).toEqual([false, false])
    expect(results(appWindow, CLIPBOARD_WRITE, { requestingUrl: APP_URL })).toEqual([false, false])
    expect(results(appWindow, CLIPBOARD_WRITE)).toEqual([false, false])
    expect(logged).toEqual(Array.from({ length: 4 }).flatMap(() => [
      `check:${CLIPBOARD_WRITE}`, `request:${CLIPBOARD_WRITE}`,
    ]))
  })

  it('preserves fullscreen and denies other web permissions even for the app frame', () => {
    const { results } = install()
    expect(results(null, 'fullscreen')).toEqual([true, true])
    for (const permission of ['clipboard-read', 'clipboard-write', 'deprecated-sync-clipboard-read', 'media', 'geolocation', 'notifications', 'openExternal', 'unknown']) {
      expect(results(appWindow, permission, topLevelApp)).toEqual([false, false])
    }
  })
})
