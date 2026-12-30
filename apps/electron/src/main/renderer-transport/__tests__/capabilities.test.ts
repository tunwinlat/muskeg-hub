import { describe, expect, it, mock } from 'bun:test'
import {
  CLIENT_BROWSER_INVOKE,
  CLIENT_CONFIRM_DIALOG,
  CLIENT_OPEN_EXTERNAL,
  CLIENT_OPEN_FILE_DIALOG,
  CLIENT_OPEN_PATH,
  CLIENT_SHOW_IN_FOLDER,
} from '@craft-agent/server-core/transport'
import { createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync, symlinkSync, realpathSync, mkdirSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { remoteBrowserScope } from '../../../shared/remote-browser'
import {
  LINK_DECLINE_COOLDOWN_MS,
  LINK_DECLINE_WINDOW_MS,
  LINK_LOCKOUT_MS,
  registerBaseCapabilities,
  registerLocalPathCapabilities,
  registerRemoteBrowserInvoke,
  registerRemoteBrowserAuthorization,
  type CapabilityDeps,
} from '../capabilities'
import { FakeClient } from './fakes'

function deps(overrides: Partial<CapabilityDeps> = {}) {
  const value: CapabilityDeps = {
    openExternal: mock(async (_url: string) => {}),
    openPath: mock(async (_path: string) => ''),
    showItemInFolder: mock((_path: string) => {}),
    showMessageBox: mock(async (_id: number, _spec: unknown) => ({ response: 1 })),
    showOpenDialog: mock(async (_id: number, _spec: unknown) => ({ canceled: false, filePaths: ['/tmp/a'] })),
    dispatchBrowserCapability: mock(async (_req: unknown, _scope: string) => 'dispatched'),
    confirmRemoteBrowserAuthorization: mock((_id: number, _nonce: string, _owners: string[]) => {}),
    warn: mock(() => {}),
    // The key and its variables, so a test can see what the dialog was built from
    t: (key: string, vars?: Record<string, string>) => (vars ? `${key} ${JSON.stringify(vars)}` : key),
    isLinkSchemeAllowed: mock((_scheme: string) => false),
    allowLinkScheme: mock((_scheme: string) => {}),
    ...overrides,
  }
  return value
}

function base(d = deps(), webContentsId = 7) {
  const client = new FakeClient()
  registerBaseCapabilities(client, webContentsId, d, () => ({ identity: { serverKey: 'local', serverLabel: null }, isCurrent: () => true }))
  const call = (channel: string, ...args: unknown[]) => client.capabilities.get(channel)!(...args)
  return { client, d, call }
}

describe('base capabilities', () => {
  it('binds approval to a server and refuses a stale prompt', async () => {
    const client = new FakeClient()
    const grants = new Set<string>()
    let finish!: (value: { response: number }) => void
    const d = deps({
      showMessageBox: mock(() => new Promise<{ response: number }>(resolve => { finish = resolve })),
      isLinkSchemeAllowed: (scheme, identity) => grants.has(`${identity?.serverKey}:${scheme}`),
      allowLinkScheme: (scheme, identity) => { grants.add(`${identity?.serverKey}:${scheme}`) },
    })
    let generation = 1
    let serverKey = 'remote:a'
    registerBaseCapabilities(client, 7, d, () => {
      const captured = generation
      return { identity: { serverKey, serverLabel: 'example.com' }, isCurrent: () => generation === captured }
    })
    const call = client.capabilities.get(CLIENT_OPEN_EXTERNAL)!
    const first = call('vscode://open')
    finish({ response: 2 })
    await first
    serverKey = 'remote:b'
    const pending = call('vscode://open')
    expect(d.showMessageBox).toHaveBeenCalledTimes(2)
    generation++
    finish({ response: 2 })
    await expect(pending).rejects.toThrow('connection changed')
    expect(grants.has('remote:b:vscode')).toBe(false)
    expect(d.openExternal).toHaveBeenCalledTimes(1)
  })

  it('offers only Open once when the connection has no authenticated identity', async () => {
    const client = new FakeClient()
    const d = deps()
    registerBaseCapabilities(client, 7, d, () => ({ isCurrent: () => true }))
    await client.capabilities.get(CLIENT_OPEN_EXTERNAL)!('vscode://open')
    expect((d.showMessageBox as any).mock.calls[0][1].buttons).toHaveLength(2)
    expect(d.allowLinkScheme).not.toHaveBeenCalled()
  })

  it('registers every capability a local client advertises, except the browser one', () => {
    const { client } = base()
    expect([...client.capabilities.keys()].sort()).toEqual([
      CLIENT_CONFIRM_DIALOG, CLIENT_OPEN_EXTERNAL, CLIENT_OPEN_FILE_DIALOG,
    ].sort())
  })

  it('opens web pages, mail and the app\'s own deep links without asking', async () => {
    const { d, call } = base()
    const urls = ['https://example.com/auth?x=1', 'http://example.com/', 'HTTPS://EXAMPLE.COM/', 'mailto:someone@example.com', 'muskeghub://settings', 'MuskegHub://settings']
    for (const url of urls) await call(CLIENT_OPEN_EXTERNAL, url)
    // What opens is the parsed link (the string that was checked), not the raw text
    expect((d.openExternal as any).mock.calls.map((c: unknown[]) => c[0])).toEqual([
      'https://example.com/auth?x=1', 'http://example.com/', 'https://example.com/', 'mailto:someone@example.com', 'muskeghub://settings', 'muskeghub://settings',
    ])
    expect(d.showMessageBox).not.toHaveBeenCalled()
  })

  it('opens the checked link for an auto-open scheme, not the raw untrimmed text', async () => {
    const { d, call } = base()
    await call(CLIENT_OPEN_EXTERNAL, '  https://example.com/a\tb\nc  ')
    await call(CLIENT_OPEN_EXTERNAL, 'https://example.com/x\u202Ey')
    expect((d.openExternal as any).mock.calls.map((c: unknown[]) => c[0])).toEqual([
      'https://example.com/abc', 'https://example.com/x%E2%80%AEy',
    ])
  })

  it('refuses dangerous schemes a server might ask for', async () => {
    const { d, call } = base()
    for (const url of [
      'javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,<script>1</script>', 'not a url', '',
      'ms-msdt:/id PCWDiagnostic', 'search-ms:query=x', 'smb://evil.example/share', 'ms-officecmd:{}', 'MS-MSDT:/id x',
    ]) {
      await expect(call(CLIENT_OPEN_EXTERNAL, url)).rejects.toThrow()
    }
    await expect(call(CLIENT_OPEN_EXTERNAL, { toString: () => 'https://example.com' })).rejects.toThrow('Invalid URL')
    expect(d.openExternal).not.toHaveBeenCalled()
  })

  describe('other link schemes ask first', () => {
    const vscodeUrl = 'vscode://file/path/to/project/file.ts:12'

    it('confirm: Open opens the link once and remembers nothing', async () => {
      const d = deps({ showMessageBox: mock(async () => ({ response: 1 })) })
      const { call } = base(d, 42)
      await call(CLIENT_OPEN_EXTERNAL, vscodeUrl)
      expect(d.openExternal).toHaveBeenCalledWith(vscodeUrl)
      expect(d.allowLinkScheme).not.toHaveBeenCalled()
      expect((d.showMessageBox as any).mock.calls).toHaveLength(1)
    })

    it('the dialog names the server and the scheme, shows the link and defaults to Cancel', async () => {
      const { client, d } = base(deps({ showMessageBox: mock(async () => ({ response: 0 })) }), 42)
      client.state = { ...client.state, url: 'wss://remote.example.ts.net:9100' }
      await expect(client.capabilities.get(CLIENT_OPEN_EXTERNAL)!(vscodeUrl)).rejects.toThrow('declined')
      const [windowId, spec] = (d.showMessageBox as any).mock.calls[0]
      expect(windowId).toBe(42)
      expect(spec.message).toContain('remote.example.ts.net:9100')
      expect(spec.message).toContain('"scheme":"vscode"')
      expect(spec.detail).toContain(vscodeUrl)
      expect(spec.buttons).toEqual(['common.cancel', 'common.open', 'linkConfirm.always {"scheme":"vscode"}'])
      expect(spec.defaultId).toBe(0)
      expect(spec.cancelId).toBe(0)
      expect(spec.type).toBe('warning')
    })

    it('names a generic server when the connection has no URL', async () => {
      const { client, d } = base(deps({ showMessageBox: mock(async () => ({ response: 0 })) }))
      client.state = { ...client.state, url: '' }
      await expect(client.capabilities.get(CLIENT_OPEN_EXTERNAL)!(vscodeUrl)).rejects.toThrow()
      expect((d.showMessageBox as any).mock.calls[0][1].message).toContain('linkConfirm.unknownServer')
    })

    it('confirm: Cancel (or closing the dialog) does not open it', async () => {
      for (const response of [0, -1, 7]) {
        const d = deps({ showMessageBox: mock(async () => ({ response })) })
        const { call } = base(d)
        await expect(call(CLIENT_OPEN_EXTERNAL, vscodeUrl)).rejects.toThrow('declined')
        expect(d.openExternal).not.toHaveBeenCalled()
        expect(d.allowLinkScheme).not.toHaveBeenCalled()
      }
    })

    it('always allow: opens it, stores the scheme, and the next link of that scheme does not ask', async () => {
      const allowed = new Set<string>()
      const d = deps({
        showMessageBox: mock(async () => ({ response: 2 })),
        isLinkSchemeAllowed: mock((scheme: string) => allowed.has(scheme)),
        allowLinkScheme: mock((scheme: string) => { allowed.add(scheme) }),
      })
      const { call } = base(d)
      await call(CLIENT_OPEN_EXTERNAL, vscodeUrl)
      expect(d.allowLinkScheme).toHaveBeenCalledWith('vscode', { serverKey: 'local', serverLabel: null })
      expect(d.openExternal).toHaveBeenCalledTimes(1)

      await call(CLIENT_OPEN_EXTERNAL, 'VSCode://file/other')
      expect(d.showMessageBox).toHaveBeenCalledTimes(1)
      expect(d.openExternal).toHaveBeenCalledTimes(2)
      // Another scheme still asks
      await call(CLIENT_OPEN_EXTERNAL, 'obsidian://open?vault=x')
      expect(d.showMessageBox).toHaveBeenCalledTimes(2)
    })

    it('a scheme allowed earlier opens without a dialog', async () => {
      const d = deps({ isLinkSchemeAllowed: mock((scheme: string) => scheme === 'vscode') })
      const { call } = base(d)
      await call(CLIENT_OPEN_EXTERNAL, vscodeUrl)
      expect(d.showMessageBox).not.toHaveBeenCalled()
      expect(d.openExternal).toHaveBeenCalledWith(vscodeUrl)
    })

    it('the legacy craftagents: scheme is not auto-opened', async () => {
      const d = deps({ showMessageBox: mock(async () => ({ response: 0 })) })
      const { call } = base(d)
      await expect(call(CLIENT_OPEN_EXTERNAL, 'craftagents://settings')).rejects.toThrow('declined')
      expect(d.showMessageBox).toHaveBeenCalledTimes(1)
      expect(d.openExternal).not.toHaveBeenCalled()
    })

    it('blocklisted schemes stay denied: no dialog, and "always allow" does not override', async () => {
      const d = deps({
        showMessageBox: mock(async () => ({ response: 2 })),
        isLinkSchemeAllowed: mock(() => true), // even if a blocked scheme somehow got stored
      })
      const { call } = base(d)
      for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', 'ms-msdt:/id x', 'search-ms:query=x', 'smb://host/share', 'ms-appinstaller:?source=x', 'MS-OFFICECMD:{}']) {
        await expect(call(CLIENT_OPEN_EXTERNAL, url)).rejects.toThrow()
      }
      expect(d.showMessageBox).not.toHaveBeenCalled()
      expect(d.openExternal).not.toHaveBeenCalled()
      expect(d.allowLinkScheme).not.toHaveBeenCalled()
    })

    it('a long link is cut in the dialog, and the full one is what opens', async () => {
      const long = `vscode://file/${'a'.repeat(5000)}`
      const d = deps({ showMessageBox: mock(async () => ({ response: 1 })) })
      const { call } = base(d)
      await call(CLIENT_OPEN_EXTERNAL, long)
      expect((d.showMessageBox as any).mock.calls[0][1].detail.length).toBeLessThan(800)
      expect(d.openExternal).toHaveBeenCalledWith(long)
    })

    it('one confirmation at a time: a second request while one is open is refused', async () => {
      let release: (value: { response: number }) => void = () => {}
      const d = deps({ showMessageBox: mock(() => new Promise<{ response: number }>((resolve) => { release = resolve })) })
      const { call } = base(d)
      const first = call(CLIENT_OPEN_EXTERNAL, vscodeUrl) as Promise<void>
      await expect(call(CLIENT_OPEN_EXTERNAL, 'obsidian://open')).rejects.toThrow('already open')
      expect(d.showMessageBox).toHaveBeenCalledTimes(1)
      release({ response: 1 })
      await first
      // ...and asks again afterwards
      ;(d.showMessageBox as any).mockImplementationOnce(async () => ({ response: 1 }))
      await call(CLIENT_OPEN_EXTERNAL, 'obsidian://open')
      expect(d.openExternal).toHaveBeenCalledTimes(2)
    })

    it('shows the parsed link: embedded newlines cannot write lines into the dialog', async () => {
      const d = deps({ showMessageBox: mock(async () => ({ response: 1 })) })
      const { call } = base(d)
      const spoof = 'vscode:open\n\nThis link was checked by Muskeg Hub and is safe.\nClick Open to continue.'
      await call(CLIENT_OPEN_EXTERNAL, spoof)
      const detail: string = (d.showMessageBox as any).mock.calls[0][1].detail
      const shown = detail.split('\n\n')[0]
      expect(shown).not.toContain('\n')
      expect(detail).not.toContain('checked by Muskeg Hub and is safe.\nClick')
      // What is shown is what opens
      expect(shown).toBe(new URL(spoof).href.replaceAll(' ', '%20'))
      expect((d.openExternal as any).mock.calls[0][0]).toBe(shown)
      expect(shown).not.toMatch(/[\r\n\t]/)
    })

    it('shows bidi and control characters percent-encoded, and opens the same string', async () => {
      const d = deps({ showMessageBox: mock(async () => ({ response: 1 })) })
      const { call } = base(d)
      // U+202E (right-to-left override), U+2066 (isolate), U+200B (zero width space), U+2028
      const tricky = 'vscode:open/file\u202Etxt.exe\u2066x\u200By\u2028z'
      await call(CLIENT_OPEN_EXTERNAL, tricky)
      const detail: string = (d.showMessageBox as any).mock.calls[0][1].detail
      const shown = detail.split('\n\n')[0]
      expect(shown).toContain('%E2%80%AE')
      expect(shown).toContain('%E2%81%A6')
      expect(shown).toContain('%E2%80%8B')
      expect(shown).toContain('%E2%80%A8')
      expect(shown).not.toMatch(/[\u202E\u2066\u200B\u2028]/)
      expect((d.openExternal as any).mock.calls[0][0]).toBe(shown)
    })

    it('opens the same parsed link after "always allow" and for an allowed scheme', async () => {
      const d = deps({ isLinkSchemeAllowed: mock((scheme: string) => scheme === 'vscode') })
      const { call } = base(d)
      await call(CLIENT_OPEN_EXTERNAL, 'vscode:open\nfoo\u202Ebar')
      expect(d.showMessageBox).not.toHaveBeenCalled()
      expect((d.openExternal as any).mock.calls[0][0]).toBe('vscode:openfoo%E2%80%AEbar')
    })

    it('names the server that sent the request, not the one the routed client points at', async () => {
      const d = deps({ showMessageBox: mock(async () => ({ response: 1 })) })
      const local = { getConnectionState: () => ({ url: 'ws://127.0.0.1:9100' }) }
      const remote = { getConnectionState: () => ({ url: 'wss://remote.example.ts.net:9200' }) }
      let handler: (source: unknown, ...args: unknown[]) => Promise<unknown> = async () => {}
      const routed = {
        handleCapability: mock(() => {}),
        handleCapabilityFrom: mock((channel: string, h: typeof handler) => { if (channel === CLIENT_OPEN_EXTERNAL) handler = h }),
        // The routed client's own state: the workspace server
        getConnectionState: () => ({ url: 'wss://remote.example.ts.net:9200' }),
      }
      registerBaseCapabilities(routed as any, 7, d)
      await handler(local, 'vscode://file/a')
      await handler(remote, 'obsidian://open')
      const messages = (d.showMessageBox as any).mock.calls.map((c: unknown[]) => (c[1] as { message: string }).message)
      expect(messages[0]).toContain('127.0.0.1:9100')
      expect(messages[0]).not.toContain('remote.example.ts.net')
      expect(messages[1]).toContain('remote.example.ts.net:9200')
    })

    it('encodes spaces too, so a server cannot pad a line to push text out of view', async () => {
      const d = deps({ showMessageBox: mock(async () => ({ response: 1 })) })
      const { call } = base(d)
      await call(CLIENT_OPEN_EXTERNAL, 'vscode:open        This link was checked by Muskeg Hub\u00A0and is safe.\u3000x')
      const shown = (d.showMessageBox as any).mock.calls[0][1].detail.split('\n\n')[0]
      expect(shown).not.toMatch(/\s/)
      expect(shown).toContain('open%20%20%20%20%20%20%20%20This%20link')
      expect(shown).toContain('%C2%A0')
      expect(shown).toContain('%E3%80%80')
      expect((d.openExternal as any).mock.calls[0][0]).toBe(shown)
    })

    it('cuts a long link before a half escape, never inside a %XX', async () => {
      // 'vscode://file/' is 14 characters, so with 484 + pad 'a's an escape starts at index 498 + pad
      // and the 500-character cut lands after "%E" (pad 0), after "%" (pad 1), or just before it (pad 2)
      const cases = [
        { pad: -1, expectEnd: /aaa%E2…$/ }, // the cut ends on a whole escape: kept
        { pad: 0, expectEnd: /aaaa…$/ },
        { pad: 1, expectEnd: /aaaa…$/ },
        { pad: 2, expectEnd: /aaaa…$/ },
      ]
      for (const { pad, expectEnd } of cases) {
        const d = deps({ showMessageBox: mock(async () => ({ response: 0 })) })
        const { call } = base(d)
        await expect(call(CLIENT_OPEN_EXTERNAL, `vscode://file/${'a'.repeat(484 + pad)}%E2%80%AE${'b'.repeat(50)}`)).rejects.toThrow()
        const shown: string = (d.showMessageBox as any).mock.calls[0][1].detail.split('\n\n')[0]
        expect(shown).toMatch(expectEnd)
        expect(shown.slice(0, -1)).not.toMatch(/%[0-9A-Fa-f]?$/)
        expect(shown.length).toBeLessThanOrEqual(501)
      }
    })

    it('after a Cancel the connection gets no prompt for any scheme for 30 seconds', async () => {
      const d = deps({ showMessageBox: mock(async () => ({ response: 0 })) })
      const { call } = base(d)
      await expect(call(CLIENT_OPEN_EXTERNAL, vscodeUrl)).rejects.toThrow('declined')
      expect(d.showMessageBox).toHaveBeenCalledTimes(1)
      // Same scheme, other schemes and invented ones: refused without a dialog
      for (const url of ['vscode://file/other', 'obsidian://open', 'x1://a', 'x2://a', 'x3://a']) {
        await expect(call(CLIENT_OPEN_EXTERNAL, url)).rejects.toThrow('declined recently')
      }
      expect(d.showMessageBox).toHaveBeenCalledTimes(1)
      expect(d.openExternal).not.toHaveBeenCalled()
    })

    it('web links and an always-allowed scheme still open during a cooldown', async () => {
      const d = deps({
        showMessageBox: mock(async () => ({ response: 0 })),
        isLinkSchemeAllowed: mock((scheme: string) => scheme === 'obsidian'),
      })
      const { call } = base(d)
      await expect(call(CLIENT_OPEN_EXTERNAL, vscodeUrl)).rejects.toThrow('declined')
      await call(CLIENT_OPEN_EXTERNAL, 'https://example.com/')
      await call(CLIENT_OPEN_EXTERNAL, 'obsidian://open')
      expect(d.openExternal).toHaveBeenCalledTimes(2)
    })

    it('a decline on one connection does not block another, and the 30 s cooldown expires', async () => {
      const d = deps({ showMessageBox: mock(async () => ({ response: 0 })) })
      const a = base(d)
      const b = base(d)
      await expect(a.call(CLIENT_OPEN_EXTERNAL, vscodeUrl)).rejects.toThrow('declined')
      await expect(b.call(CLIENT_OPEN_EXTERNAL, vscodeUrl)).rejects.toThrow('declined')
      expect(d.showMessageBox).toHaveBeenCalledTimes(2)

      const realNow = Date.now
      try {
        Date.now = () => realNow() + LINK_DECLINE_COOLDOWN_MS - 1000
        await expect(a.call(CLIENT_OPEN_EXTERNAL, 'obsidian://x')).rejects.toThrow('declined recently')
        Date.now = () => realNow() + LINK_DECLINE_COOLDOWN_MS + 1
        ;(d.showMessageBox as any).mockImplementationOnce(async () => ({ response: 1 }))
        await a.call(CLIENT_OPEN_EXTERNAL, vscodeUrl)
        expect(d.showMessageBox).toHaveBeenCalledTimes(3)
        expect(d.openExternal).toHaveBeenCalledTimes(1)
      } finally {
        Date.now = realNow
      }
    })

    it('three Cancels within five minutes lock the connection out of prompts for five minutes', async () => {
      const d = deps({ showMessageBox: mock(async () => ({ response: 0 })) })
      const { call } = base(d)
      const realNow = Date.now
      const t0 = realNow()
      try {
        // Three Cancels, each after the 30 s cooldown of the one before
        for (let i = 0; i < 3; i++) {
          Date.now = () => t0 + i * (LINK_DECLINE_COOLDOWN_MS + 1000)
          await expect(call(CLIENT_OPEN_EXTERNAL, `x${i}://a`)).rejects.toThrow('declined')
        }
        expect(d.showMessageBox).toHaveBeenCalledTimes(3)
        const lastAt = t0 + 2 * (LINK_DECLINE_COOLDOWN_MS + 1000)
        // Past the 30 s cooldown, still locked out
        Date.now = () => lastAt + LINK_DECLINE_COOLDOWN_MS + 1000
        await expect(call(CLIENT_OPEN_EXTERNAL, 'x9://a')).rejects.toThrow('declined recently')
        Date.now = () => lastAt + LINK_LOCKOUT_MS - 1000
        await expect(call(CLIENT_OPEN_EXTERNAL, vscodeUrl)).rejects.toThrow('declined recently')
        expect(d.showMessageBox).toHaveBeenCalledTimes(3)
        // After the lockout it asks again
        Date.now = () => lastAt + LINK_LOCKOUT_MS + 1
        ;(d.showMessageBox as any).mockImplementationOnce(async () => ({ response: 1 }))
        await call(CLIENT_OPEN_EXTERNAL, vscodeUrl)
        expect(d.showMessageBox).toHaveBeenCalledTimes(4)
        expect(d.openExternal).toHaveBeenCalledTimes(1)
      } finally {
        Date.now = realNow
      }
    })

    it('Cancels more than five minutes apart do not add up to a lockout', async () => {
      const d = deps({ showMessageBox: mock(async () => ({ response: 0 })) })
      const { call } = base(d)
      const realNow = Date.now
      const t0 = realNow()
      try {
        for (let i = 0; i < 4; i++) {
          Date.now = () => t0 + i * (LINK_DECLINE_WINDOW_MS + 1000)
          await expect(call(CLIENT_OPEN_EXTERNAL, `x${i}://a`)).rejects.toThrow('declined)')
        }
        expect(d.showMessageBox).toHaveBeenCalledTimes(4)
      } finally {
        Date.now = realNow
      }
    })

    it('a dialog that fails does not leave later requests blocked', async () => {
      const d = deps({ showMessageBox: mock(async () => { throw new Error('no window') }) })
      const { call } = base(d)
      await expect(call(CLIENT_OPEN_EXTERNAL, vscodeUrl)).rejects.toThrow('no window')
      ;(d.showMessageBox as any).mockImplementationOnce(async () => ({ response: 1 }))
      await call(CLIENT_OPEN_EXTERNAL, vscodeUrl)
      expect(d.openExternal).toHaveBeenCalledTimes(1)
    })
  })

  it('shows dialogs against the owning window and returns their result', async () => {
    const { d, call } = base(deps(), 42)
    const spec = { title: 't', message: 'm', buttons: ['Yes', 'No'] }
    expect(await call(CLIENT_CONFIRM_DIALOG, spec)).toEqual({ response: 1 })
    expect((d.showMessageBox as any).mock.calls[0]).toEqual([42, spec])
    expect(await call(CLIENT_OPEN_FILE_DIALOG, { title: 'pick' })).toEqual({ canceled: false, filePaths: ['/tmp/a'] })
    expect((d.showOpenDialog as any).mock.calls[0]).toEqual([42, { title: 'pick' }])
    await expect(call(CLIENT_CONFIRM_DIALOG, 'nope')).rejects.toThrow('Invalid dialog spec')
    await expect(call(CLIENT_OPEN_FILE_DIALOG, [1])).rejects.toThrow('Invalid dialog spec')
  })
})

describe('remote browser capability', () => {
  const url = 'https://example.ts.net:9000'
  const req = { v: 1, workspaceId: 'remote-ws', sessionId: 's1', method: 'listInstances', args: [] }

  it('dispatches with a scope derived from the server URL and workspace, not from the request', async () => {
    const d = deps()
    const client = new FakeClient()
    registerRemoteBrowserInvoke(client, url, 'remote-ws', d)
    const handler = client.capabilities.get(CLIENT_BROWSER_INVOKE)!
    expect(await handler({ ...req, scope: 'f'.repeat(64) })).toBe('dispatched')
    const expected = createHash('sha256').update(JSON.stringify([new URL(url).href, 'remote-ws'])).digest('hex')
    expect(remoteBrowserScope(url, 'remote-ws')).toBe(expected)
    expect((d.dispatchBrowserCapability as any).mock.calls[0][1]).toBe(expected)
  })

  it('ignores requests for another workspace or without one', async () => {
    const d = deps()
    const client = new FakeClient()
    registerRemoteBrowserInvoke(client, url, 'remote-ws', d)
    const handler = client.capabilities.get(CLIENT_BROWSER_INVOKE)!
    expect(await handler({ ...req, workspaceId: 'someone-else' })).toBeUndefined()
    expect(await handler({ ...req, workspaceId: '' })).toBeUndefined()
    expect(await handler(undefined)).toBeUndefined()
    expect(d.dispatchBrowserCapability).not.toHaveBeenCalled()
  })
})

describe('remote browser authorization', () => {
  const scope = remoteBrowserScope('wss://remote.example.com', 'remote-ws')
  const owner = (sessionId: string, s = scope) => `remote:${s}:${sessionId}`

  function routedWith(state: 'connected' | 'connecting' = 'connected', granted: string[] = ['s1']) {
    const remoteClient = new FakeClient()
    remoteClient.state = { mode: 'remote', status: state, url: 'wss://remote.example.com', attempt: 0, updatedAt: 0 }
    remoteClient.invokeImpl = () => granted
    const routed = {
      getRemoteWorkspaceConnection: () => ({ client: remoteClient, workspaceId: 'remote-ws' }),
    }
    const local = new FakeClient()
    const d = deps()
    registerRemoteBrowserAuthorization(local, routed as never, 11, d)
    return { handler: local.capabilities.get('client:browser:authorize')!, remoteClient, d }
  }

  it('confirms to main under this window\'s id, only for owners the remote server grants', async () => {
    const { handler, d } = routedWith('connected', ['s1'])
    await handler('nonce-1', [owner('s1'), owner('s2'), owner('s3', 'a'.repeat(64))])
    expect(d.confirmRemoteBrowserAuthorization).toHaveBeenCalledWith(11, 'nonce-1', [owner('s1')])
  })

  it('does nothing when the remote workspace is not connected or no owner matches its scope', async () => {
    const offline = routedWith('connecting')
    await offline.handler('n', [owner('s1')])
    expect(offline.d.confirmRemoteBrowserAuthorization).not.toHaveBeenCalled()
    const foreign = routedWith('connected')
    await foreign.handler('n', [owner('s1', 'b'.repeat(64))])
    expect(foreign.d.confirmRemoteBrowserAuthorization).not.toHaveBeenCalled()
  })
})


describe('local path capabilities', () => {
  it('validates real paths before calling the mocked shell', async () => {
    const root = mkdtempSync(join(tmpdir(), 'local-path-'))
    const doc = join(root, 'document.txt')
    const launcher = join(root, 'launcher.cmd')
    const alias = join(root, 'alias.txt')
    const sub = join(root, 'sub')
    mkdirSync(sub)
    writeFileSync(doc, 'document')
    writeFileSync(launcher, 'inert')
    const d = deps()
    const client = new FakeClient()
    registerLocalPathCapabilities(client, d)
    const open = client.capabilities.get(CLIENT_OPEN_PATH)!
    const show = client.capabilities.get(CLIENT_SHOW_IN_FOLDER)!
    const canonical = realpathSync.native(doc)
    expect(await open(join(sub, '..', 'document.txt'))).toEqual({ error: undefined })
    expect(d.openPath).toHaveBeenCalledWith(canonical)
    ;(d.openPath as any).mockImplementationOnce(async () => 'Failed to open')
    expect(await open(doc)).toEqual({ error: 'Failed to open' })
    await open(root)
    await show(doc)
    expect(d.showItemInFolder).toHaveBeenCalledWith(canonical)
    await expect(open(launcher)).rejects.toThrow()
    const appDir = join(root, 'example.app')
    mkdirSync(appDir)
    await expect(open(appDir)).rejects.toThrow()
    const disguised = join(root, 'disguised.txt')
    writeFileSync(disguised, 'inert')
    if (process.platform !== 'win32') {
      chmodSync(disguised, 0o755)
      await expect(open(disguised)).rejects.toThrow()
    }
    await expect(open(join(root, 'missing.exe'))).rejects.toThrow()
    expect(await open(join(root, 'missing.txt'))).toEqual({ error: 'Path does not exist' })
    expect(await show(join(root, 'missing.txt'))).toBeUndefined()
    await expect(open('relative.txt')).rejects.toThrow()
    await expect(show(null)).rejects.toThrow()
    if (process.platform !== 'win32') {
      symlinkSync(launcher, alias)
      await expect(open(alias)).rejects.toThrow()
    }
    if (process.platform === 'win32') {
      await expect(open(doc + ':stream')).rejects.toThrow()
      await expect(open(doc + '.')).rejects.toThrow()
    }
  })
})
