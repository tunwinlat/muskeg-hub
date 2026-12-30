import { describe, expect, it, spyOn } from 'bun:test'
import { createWorkspaceOnRemoteServer, testRemoteWorkspaceConnection, remoteDiscoveryError, normalizeRemoteUrl, testConnectionForForm, sameRemoteDestination } from '../remote-workspace-actions'

describe('testRemoteWorkspaceConnection', () => {
  const valid = 'synthetic token with interior spaces'
  function server(actual: string, failure = 'Invalid token') {
    const calls: string[] = []
    return {
      calls,
      api: { testRemoteConnection: async (_url: string, token: string) => {
        calls.push(token)
        return token === actual ? { ok: true } : { ok: false, error: failure }
      } },
    }
  }

  it('accepts exact tokens, including intentional surrounding whitespace', async () => {
    for (const token of [valid, ` ${valid} `]) {
      const s = server(token)
      expect(await testRemoteWorkspaceConnection(s.api, 'ws://example.test', token)).toEqual({ result: { ok: true }, token })
      expect(s.calls).toEqual([token])
    }
  })

  it('retries only after an invalid token and returns the verified value', async () => {
    const s = server(valid)
    expect(await testRemoteWorkspaceConnection(s.api, 'ws://example.test', ` \r\n${valid}\t`)).toEqual({ result: { ok: true }, token: valid })
    expect(s.calls).toEqual([` \r\n${valid}\t`, valid])
  })

  it('refuses genuinely invalid and empty values without altering interior bytes', async () => {
    for (const value of ['', '   ', ' wrong token ']) {
      const s = server(valid)
      const tested = await testRemoteWorkspaceConnection(s.api, 'ws://example.test', value)
      expect(tested.result.ok).toBe(false)
      expect(s.calls).toEqual(value === ' wrong token ' ? [value, 'wrong token'] : [value])
    }
    const s = server(valid)
    expect((await testRemoteWorkspaceConnection(s.api, 'ws://example.test', ' synthetic  token with interior spaces ')).result.ok).toBe(false)
  })

  it('does not retry URL, network or unsupported-server failures', async () => {
    for (const error of ['url is not a valid URL', 'Connection timeout', 'Channel not found']) {
      const s = server(valid, error)
      expect((await testRemoteWorkspaceConnection(s.api, 'bad-url', ` ${valid} `)).result).toEqual({ ok: false, error })
      expect(s.calls).toEqual([` ${valid} `])
    }
  })

  it('does not log either attempted credential', async () => {
    const logs = [spyOn(console, 'log'), spyOn(console, 'warn'), spyOn(console, 'error')]
    try {
      const s = server(valid)
      await testRemoteWorkspaceConnection(s.api, 'ws://example.test', ` ${valid} `)
      expect(logs.flatMap(log => log.mock.calls).flat().join(' ')).not.toContain(valid)
    } finally {
      logs.forEach(log => log.mockRestore())
    }
  })
})

describe('createWorkspaceOnRemoteServer', () => {
  it('uses the typed createRemoteWorkspace operation with url, token and name', async () => {
    const calls: unknown[] = []
    const api = {
      createRemoteWorkspace: async (p: unknown) => { calls.push(p); return { id: 'remote-1', name: 'Team' } },
    }
    const created = await createWorkspaceOnRemoteServer(api as any, 'wss://example.ts.net:9100', 'tok', 'Team')
    expect(created).toEqual({ id: 'remote-1', name: 'Team' })
    expect(calls).toEqual([{ url: 'wss://example.ts.net:9100', token: 'tok', name: 'Team' }])
  })

  it('never reaches for a generic invokeOnServer, even if one is present', async () => {
    let generic = 0
    const api = {
      invokeOnServer: async () => { generic++; return {} },
      createRemoteWorkspace: async () => ({ id: 'r', name: 'n' }),
    }
    await createWorkspaceOnRemoteServer(api as any, 'ws://192.168.1.100:9100', 't', 'n')
    expect(generic).toBe(0)
  })

  it('propagates main-process rejections (bad URL) so the form can show them', async () => {
    const api = { createRemoteWorkspace: async () => { throw new Error('Invalid server URL') } }
    await expect(createWorkspaceOnRemoteServer(api as any, 'http://x', 't', 'n')).rejects.toThrow('Invalid server URL')
  })

  it('component source no longer references invokeOnServer', async () => {
    const src = await Bun.file(new URL('../AddWorkspaceStep_ConnectRemote.tsx', import.meta.url)).text()
    expect(src).not.toContain('invokeOnServer')
    expect(src).toContain('createWorkspaceOnRemoteServer')
  })
})

describe('remoteDiscoveryError', () => {
  it('adds guidance only to the final explicit refusal in Add Server', async () => {
    const api = { testRemoteConnection: async () => ({ ok: false, error: 'Invalid token' }) }
    const { result } = await testRemoteWorkspaceConnection(api, 'wss://example.test', ' wrong ')
    expect(remoteDiscoveryError(result.error, false, 'guidance')).toBe('Invalid token — guidance')
    expect(remoteDiscoveryError(result.error, true, 'guidance')).toBe('Invalid token')
    for (const error of ['Invalid URL', 'Connection timeout', 'Unauthorized', 'Channel not found']) {
      expect(remoteDiscoveryError(error, false, 'guidance')).toBe(error)
    }
  })
})

describe('normalizeRemoteUrl', () => {
  it('stores pasted HTTP(S) URLs in WebSocket form without changing path or query', () => {
    expect(normalizeRemoteUrl('  https://example.test:9100/path?q=1  ')).toBe('wss://example.test:9100/path?q=1')
    expect(normalizeRemoteUrl('http://example.test')).toBe('ws://example.test')
    expect(normalizeRemoteUrl('wss://example.test')).toBe('wss://example.test')
    expect(normalizeRemoteUrl('file:///tmp/test')).toBe('file:///tmp/test')
  })
})

describe('testConnectionForForm', () => {
  it('tests a saved credential by workspace id only and tests a replacement explicitly', async () => {
    const calls: unknown[] = []
    const api = {
      testSavedRemoteConnection: async (...args: unknown[]) => { calls.push(['saved', ...args]); return { ok: true } },
      testRemoteConnection: async (...args: unknown[]) => { calls.push(['entered', ...args]); return { ok: true } },
    }
    const saved = { id: 'workspace', url: 'wss://example.test', hasToken: true }
    expect(await testConnectionForForm(api as any, saved.url, '', saved)).toEqual({ result: { ok: true }, token: '' })
    expect(await testConnectionForForm(api as any, 'https://example.test', 'new-token', saved)).toEqual({ result: { ok: true }, token: 'new-token' })
    await expect(testConnectionForForm(api as any, 'wss://other.test', '', saved)).rejects.toThrow('Enter a token')
    expect(calls).toEqual([['saved', 'workspace'], ['saved', 'workspace', 'new-token']])
  })
})

describe('saved replacement credential', () => {
  it('retries trimmed token only after explicit auth refusal by saved workspace id', async () => {
    const calls: unknown[] = []
    const api = {
      testSavedRemoteConnection: async (...args: unknown[]) => { calls.push(args); return args[1] === 'replacement' ? { ok: true } : { ok: false, error: 'Invalid token' } },
      testRemoteConnection: async () => { throw new Error('unexpected URL request') },
    }
    const saved = { id: 'workspace', url: 'wss://example.test/path', hasToken: true }
    expect(await testConnectionForForm(api as any, 'https://example.test/path', ' replacement ', saved)).toEqual({ result: { ok: true }, token: 'replacement' })
    expect(calls).toEqual([['workspace', ' replacement '], ['workspace', 'replacement']])
  })

  it('tests a genuinely changed destination by URL and does not retry network errors', async () => {
    const calls: unknown[] = []
    const api = {
      testSavedRemoteConnection: async (...args: unknown[]) => { calls.push(['saved', ...args]); return { ok: false, error: 'Connection timeout' } },
      testRemoteConnection: async (...args: unknown[]) => { calls.push(['url', ...args]); return { ok: true } },
    }
    const saved = { id: 'workspace', url: 'wss://example.test/path', hasToken: true }
    await testConnectionForForm(api as any, saved.url, ' replacement ', saved)
    await testConnectionForForm(api as any, 'https://example.test/other', 'new', saved)
    expect(calls).toEqual([['saved', 'workspace', ' replacement '], ['url', 'wss://example.test/other', 'new']])
  })
})

describe('sameRemoteDestination', () => {
  it('accepts only equivalent complete validated destinations', () => {
    const saved = 'wss://example.test:443/path?key=value'
    for (const equivalent of ['https://EXAMPLE.test/path?key=value', ' wss://example.test/path?key=value ']) {
      expect(sameRemoteDestination(equivalent, saved)).toBe(true)
    }
    for (const changed of ['ws://example.test/path?key=value', 'wss://other.test/path?key=value', 'wss://example.test:444/path?key=value', 'wss://example.test/other?key=value', 'wss://example.test/path?key=other', 'wss://user@example.test/path?key=value', 'wss://example.test/path?key=value#', 'not a url']) {
      expect(sameRemoteDestination(changed, saved)).toBe(false)
    }
  })

  it('uses the saved ID for equivalent URLs and refuses changed destinations without a token', async () => {
    const calls: unknown[] = []
    const api = { testSavedRemoteConnection: async (id: string) => { calls.push(id); return { ok: true } }, testRemoteConnection: async () => { throw new Error('unexpected') } }
    const saved = { id: 'saved-id', url: 'wss://example.test/path', hasToken: true }
    expect((await testConnectionForForm(api as any, 'https://EXAMPLE.test/path', '', saved)).result.ok).toBe(true)
    await expect(testConnectionForForm(api as any, 'https://example.test/other', '', saved)).rejects.toThrow('Enter a token')
    expect(calls).toEqual(['saved-id'])
  })
})
