import { describe, expect, it } from 'bun:test'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { registerWorkspaceGuiHandlers, sanitizeDiscoveredWorkspaces, testSavedRemoteConnection } from '../workspace'
import { MAX_TOKEN_LENGTH } from '../remote-validation'

type Handler = (ctx: unknown, ...args: unknown[]) => Promise<{ ok: boolean; error?: string }>

function register(): Handler {
  const handlers = new Map<string, Handler>()
  const server = { handle: (channel: string, fn: Handler) => { handlers.set(channel, fn) } }
  registerWorkspaceGuiHandlers(server as never, { windowManager: undefined } as never)
  return handlers.get(RPC_CHANNELS.remote.TEST_CONNECTION)!
}

describe('remote discovery responses', () => {
  it('tests saved credentials only for an exact workspace ID', async () => {
    const calls: unknown[][] = []
    const list = () => [{ id: 'saved', remoteServer: { url: 'wss://example.test', token: 'synthetic-secret' } }]
    const test = async (...args: string[]) => { calls.push(args); return { ok: true } }
    expect(await testSavedRemoteConnection('saved', list, test)).toEqual({ ok: true })
    expect(calls).toEqual([['wss://example.test', 'synthetic-secret']])
    expect(await testSavedRemoteConnection('saved', list, test, 'replacement')).toEqual({ ok: true })
    expect(calls[1]).toEqual(['wss://example.test', 'replacement'])
    expect(await testSavedRemoteConnection('SAVED', list, test)).toEqual({ ok: false, error: 'Remote workspace not found' })
    expect(await testSavedRemoteConnection({ id: 'saved', url: 'wss://other.test' }, list, test)).toEqual({ ok: false, error: 'Invalid workspace ID' })
    expect(calls).toHaveLength(2)
  })
  it('keeps only the fields needed by the picker, including for older servers', () => {
    expect(sanitizeDiscoveredWorkspaces([{ id: 'one', name: 'One', remoteServer: { token: 'synthetic-secret' }, rootPath: '/private' }]))
      .toEqual([{ id: 'one', name: 'One' }])
  })
  it('rejects malformed discovery responses', () => {
    for (const response of [null, {}, [null], [{ id: '', name: 'Name' }], [{ id: 'id', name: 1 }]]) {
      expect(() => sanitizeDiscoveredWorkspaces(response)).toThrow()
    }
  })
})

describe('remote:testConnection: argument validation', () => {
  // None of these may open a connection: a bad argument returns a failed test straight away.
  const cases: Array<[string, unknown, unknown, string]> = [
    ['ftp scheme', 'ftp://remote.example.ts.net', 'tok', 'ws:// or wss://'],
    ['file scheme', 'file:///etc/passwd', 'tok', 'ws:// or wss://'],
    ['javascript scheme', 'javascript:alert(1)', 'tok', 'ws:// or wss://'],
    ['http URL credentials', 'http://user:pw@remote.example.ts.net', 'tok', 'credentials'],
    ['https fragment', 'https://remote.example.ts.net/#x', 'tok', 'fragment'],
    ['URL credentials', 'wss://user:pw@remote.example.ts.net', 'tok', 'credentials'],
    ['username only', 'ws://user@remote.example.ts.net', 'tok', 'credentials'],
    ['fragment', 'wss://remote.example.ts.net/#x', 'tok', 'fragment'],
    ['not a URL', 'not a url', 'tok', 'not a valid URL'],
    ['non-string url', { toString: () => 'wss://x' }, 'tok', 'url must be a string'],
    ['empty token', 'wss://remote.example.ts.net', '', 'token is required'],
    ['non-string token', 'wss://remote.example.ts.net', 42, 'token must be a string'],
    ['oversized token', 'wss://remote.example.ts.net', 'a'.repeat(MAX_TOKEN_LENGTH + 1), 'token is too long'],
  ]
  for (const [label, url, token, message] of cases) {
    it(`refuses ${label}`, async () => {
      const result = await register()(null, url, token)
      expect(result.ok).toBe(false)
      expect(result.error).toContain(message)
    })
  }
})
