import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import {
  mergeServerConfigForSave,
  toPublicServerConfig,
  tokenHintFor,
  type ServerConfig,
} from '@craft-agent/shared/config'
import {
  CREATE_WORKSPACE_RPC_CHANNEL,
  IMPORT_RESOURCES_RPC_CHANNEL,
  MAX_TOKEN_LENGTH,
  MAX_URL_LENGTH,
  REMOTE_OPS_IPC,
  copyServerToken,
  createRemoteWorkspace,
  createSenderCheck,
  importResourceToWorkspace,
  registerRemoteServerOps,
  validateCreateRemoteWorkspaceParams,
  validateRemoteUrl,
  type RemoteServerOpsDeps,
  type RemoteWorkspaceLike,
} from '../remote-server-ops'
import {
  FakeWebContents,
  eventFrom,
  isTestAppUrl,
} from '../../renderer-transport/__tests__/fakes'
import { MAIN_WINDOW_ID as TRUSTED_MAIN_WINDOW_ID, trustedIpcHarness } from '../../__tests__/trusted-ipc-fakes'

const TOKEN = 'remote-token-0123456789'
const LOCAL_TOKEN = '11111111-2222-3333-4444-555555555555'

const MAIN_WINDOW_ID = TRUSTED_MAIN_WINDOW_ID
const BUNDLE = { version: 1, exportedAt: 1, resources: { skills: [] } }

interface Harness {
  deps: RemoteServerOpsDeps
  connects: Array<{ url: string; token: string }>
  invokes: Array<{ channel: string; args: unknown[] }>
  destroyed: number
  clipboard: string[]
  workspaces: RemoteWorkspaceLike[]
  failConnect?: string
  trustedEvent(): ReturnType<typeof eventFrom>
}

function harness(overrides: { workspaces?: RemoteWorkspaceLike[]; localToken?: string | null } = {}): Harness {
  const h: Harness = {
    connects: [],
    invokes: [],
    destroyed: 0,
    clipboard: [],
    workspaces: overrides.workspaces ?? [
      { id: 'ws-local' },
      { id: 'ws-remote', remoteServer: { url: 'wss://remote.example.ts.net:9100', token: 'stored-token', remoteWorkspaceId: 'remote-1' } },
    ],
    trustedEvent: () => eventFrom(new FakeWebContents(MAIN_WINDOW_ID)),
    deps: undefined as unknown as RemoteServerOpsDeps,
  }
  h.deps = {
    connectToRemote: async (url, token) => {
      h.connects.push({ url, token })
      if (h.failConnect) return { client: null, error: h.failConnect }
      return {
        client: {
          invoke: async (channel, ...args) => {
            h.invokes.push({ channel, args })
            return { id: 'new-id', name: String(args[0]) }
          },
          destroy: () => { h.destroyed++ },
        },
        error: null,
      }
    },
    getWorkspaces: () => h.workspaces,
    getLocalServerToken: () => (overrides.localToken === undefined ? LOCAL_TOKEN : overrides.localToken),
    writeClipboardText: (text) => { h.clipboard.push(text) },
    checkSender: createSenderCheck((id) => id === MAIN_WINDOW_ID, isTestAppUrl),
  }
  return h
}

const validCreate = { url: 'wss://remote.example.ts.net:9100', token: TOKEN, name: 'Team' }

describe('createRemoteWorkspace: failure paths', () => {
  const badUrls: Array<[string, string]> = [
    ['http with credentials', 'http://user:pw@remote.example.ts.net:9100'],
    ['https with a fragment', 'https://remote.example.ts.net/#frag'],
    ['file', 'file:///etc/passwd'],
    ['javascript', 'javascript:alert(1)'],
    ['data', 'data:text/plain,hi'],
    ['ftp', 'ftp://remote.example.ts.net'],
    ['not a URL', 'not a url'],
    ['no scheme', 'remote.example.ts.net:9100'],
    ['credentials in userinfo', 'wss://user:pw@remote.example.ts.net'],
    ['username only', 'ws://user@remote.example.ts.net'],
    ['fragment', 'wss://remote.example.ts.net:9100/#frag'],
    ['empty fragment', 'wss://remote.example.ts.net:9100/#'],
    ['empty', ''],
    ['too long', 'wss://remote.example.ts.net/' + 'a'.repeat(MAX_URL_LENGTH)],
  ]
  for (const [label, url] of badUrls) {
    it(`refuses url: ${label}`, async () => {
      const h = harness()
      await expect(createRemoteWorkspace(h.deps, h.trustedEvent(), { ...validCreate, url })).rejects.toThrow()
      expect(h.connects).toEqual([])
      expect(h.invokes).toEqual([])
    })
  }

  it('refuses a non-string url', async () => {
    const h = harness()
    await expect(createRemoteWorkspace(h.deps, h.trustedEvent(), { ...validCreate, url: { toString: () => 'wss://x' } })).rejects.toThrow('url must be a string')
    expect(h.connects).toEqual([])
  })

  for (const [label, token] of [['empty', ''], ['oversize', 'x'.repeat(MAX_TOKEN_LENGTH + 1)], ['number', 42], ['undefined', undefined], ['object', {}]] as const) {
    it(`refuses token: ${label}`, async () => {
      const h = harness()
      await expect(createRemoteWorkspace(h.deps, h.trustedEvent(), { ...validCreate, token })).rejects.toThrow()
      expect(h.connects).toEqual([])
    })
  }

  for (const [label, name] of [['empty', ''], ['blank', '   '], ['oversize', 'n'.repeat(201)], ['number', 1]] as const) {
    it(`refuses name: ${label}`, async () => {
      const h = harness()
      await expect(createRemoteWorkspace(h.deps, h.trustedEvent(), { ...validCreate, name })).rejects.toThrow()
      expect(h.connects).toEqual([])
    })
  }

  it('refuses unknown extra fields (no channel, no args smuggled in)', async () => {
    const h = harness()
    for (const extra of [{ channel: 'sessions:delete' }, { args: ['x'] }, { workspaceId: 'w' }, { __proto__: { x: 1 }, channel: 'x' }]) {
      await expect(createRemoteWorkspace(h.deps, h.trustedEvent(), { ...validCreate, ...extra })).rejects.toThrow('Unexpected field')
    }
    expect(h.connects).toEqual([])
  })

  it('refuses a params value that is not a plain object', async () => {
    const h = harness()
    for (const params of [null, undefined, 'wss://x', 5, [], [validCreate], new Map()]) {
      await expect(createRemoteWorkspace(h.deps, h.trustedEvent(), params)).rejects.toThrow('params must be an object')
    }
    expect(h.connects).toEqual([])
  })

  it('surfaces a connection failure and invokes nothing', async () => {
    const h = harness()
    h.failConnect = 'ECONNREFUSED'
    await expect(createRemoteWorkspace(h.deps, h.trustedEvent(), validCreate)).rejects.toThrow('ECONNREFUSED')
    expect(h.invokes).toEqual([])
  })

  it('destroys the client when the call fails', async () => {
    const h = harness()
    const connect = h.deps.connectToRemote
    h.deps.connectToRemote = async (url, token) => {
      const r = await connect(url, token)
      r.client!.invoke = async () => { throw new Error('server said no') }
      return r
    }
    await expect(createRemoteWorkspace(h.deps, h.trustedEvent(), validCreate)).rejects.toThrow('server said no')
    expect(h.destroyed).toBe(1)
  })
})

describe('createRemoteWorkspace: happy path', () => {
  it('connects with the given url/token and invokes only the fixed create channel with the name', async () => {
    const h = harness()
    const result = await createRemoteWorkspace(h.deps, h.trustedEvent(), validCreate)
    expect(result).toEqual({ id: 'new-id', name: 'Team' })
    expect(h.connects).toEqual([{ url: `${validCreate.url}/`, token: TOKEN }])
    expect(h.invokes).toEqual([{ channel: RPC_CHANNELS.server.CREATE_WORKSPACE, args: ['Team'] }])
    expect(CREATE_WORKSPACE_RPC_CHANNEL).toBe('server:createWorkspace')
    expect(h.destroyed).toBe(1)
  })

  it('accepts ws:// (loopback and LAN) as well as wss://', () => {
    for (const url of ['ws://127.0.0.1:9100', 'ws://192.168.1.10:9100', 'wss://example.ts.net']) {
      expect(validateCreateRemoteWorkspaceParams({ ...validCreate, url }).url).toBe(`${url}/`)
    }
  })
})

describe('validateRemoteUrl: canonical form', () => {
  it('returns the canonical href that is actually connected to', async () => {
    expect(validateRemoteUrl('wss://example.ts.net')).toBe('wss://example.ts.net/')
    expect(validateRemoteUrl('WSS://Example.TS.net:443/path?x=1')).toBe('wss://example.ts.net/path?x=1')
    expect(validateRemoteUrl('ws://127.0.0.1:9100')).toBe('ws://127.0.0.1:9100/')
    const h = harness()
    await createRemoteWorkspace(h.deps, h.trustedEvent(), { ...validCreate, url: 'wss://REMOTE.example.ts.net:9100' })
    expect(h.connects[0]?.url).toBe('wss://remote.example.ts.net:9100/')
  })

  it('normalizes http: to ws: and https: to wss:, keeping host, port, path and query', () => {
    expect(validateRemoteUrl('https://example.ts.net')).toBe('wss://example.ts.net/')
    expect(validateRemoteUrl('HTTPS://Example.TS.net:9100/path?x=1')).toBe('wss://example.ts.net:9100/path?x=1')
    expect(validateRemoteUrl('http://127.0.0.1:9100')).toBe('ws://127.0.0.1:9100/')
    expect(validateRemoteUrl('http://example.ts.net:443')).toBe('ws://example.ts.net:443/')
    expect(validateRemoteUrl('https://example.ts.net:80')).toBe('wss://example.ts.net:80/')
  })

  it('connects to the normalized ws(s) form of an http(s) url', async () => {
    const h = harness()
    await createRemoteWorkspace(h.deps, h.trustedEvent(), { ...validCreate, url: 'https://REMOTE.example.ts.net' })
    expect(h.connects[0]?.url).toBe('wss://remote.example.ts.net/')
  })

  it('still refuses every other scheme', () => {
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'ftp://example.ts.net', 'data:text/plain,hi', 'ssh://example.ts.net', 'blob:https://example.ts.net/x']) {
      expect(() => validateRemoteUrl(url)).toThrow('ws:// or wss://')
    }
  })
})

describe('importResourceToWorkspace: failure paths', () => {
  it('refuses an unknown workspace id', async () => {
    const h = harness()
    await expect(importResourceToWorkspace(h.deps, h.trustedEvent(), 'nope', BUNDLE, 'skip')).rejects.toThrow('Unknown workspace')
    expect(h.connects).toEqual([])
  })

  it('refuses a local workspace', async () => {
    const h = harness()
    await expect(importResourceToWorkspace(h.deps, h.trustedEvent(), 'ws-local', BUNDLE, 'skip')).rejects.toThrow('not a remote workspace')
    expect(h.connects).toEqual([])
  })

  it('does not resolve a workspace by display name, only by exact id', async () => {
    const h = harness({ workspaces: [{ id: 'ws-remote', remoteServer: { url: 'wss://a.example.ts.net', token: 't', remoteWorkspaceId: 'r' } }] })
    await expect(importResourceToWorkspace(h.deps, h.trustedEvent(), 'WS-REMOTE', BUNDLE, 'skip')).rejects.toThrow('Unknown workspace')
  })

  it('refuses a stored remote with an empty token', async () => {
    const h = harness({ workspaces: [{ id: 'w', remoteServer: { url: 'wss://a.example.ts.net', token: '', remoteWorkspaceId: 'r' } }] })
    await expect(importResourceToWorkspace(h.deps, h.trustedEvent(), 'w', BUNDLE, 'skip')).rejects.toThrow('not a remote workspace')
  })

  it('refuses a stored url with a bad scheme (hand-edited config)', async () => {
    const h = harness({ workspaces: [{ id: 'w', remoteServer: { url: 'ftp://a.example.ts.net', token: 't', remoteWorkspaceId: 'r' } }] })
    await expect(importResourceToWorkspace(h.deps, h.trustedEvent(), 'w', BUNDLE, 'skip')).rejects.toThrow('ws:// or wss://')
    expect(h.connects).toEqual([])
  })

  it('refuses renderer-supplied url/token/channel: extra arguments are rejected, not used', async () => {
    const h = harness()
    await expect(
      importResourceToWorkspace(h.deps, h.trustedEvent(), 'ws-remote', BUNDLE, 'skip', 'wss://evil.example.ts.net', 'evil-token', 'sessions:delete'),
    ).rejects.toThrow('Unexpected extra arguments')
    expect(h.connects).toEqual([])
  })

  it('does not read url/token off the bundle or the mode either', async () => {
    const h = harness()
    await importResourceToWorkspace(h.deps, h.trustedEvent(), 'ws-remote', { ...BUNDLE, url: 'wss://evil.example.ts.net', token: 'evil' }, 'skip')
    expect(h.connects).toEqual([{ url: 'wss://remote.example.ts.net:9100/', token: 'stored-token' }])
  })

  for (const [label, id] of [['empty', ''], ['number', 5], ['oversize', 'x'.repeat(300)], ['object', {}]] as const) {
    it(`refuses targetWorkspaceId: ${label}`, async () => {
      const h = harness()
      await expect(importResourceToWorkspace(h.deps, h.trustedEvent(), id, BUNDLE, 'skip')).rejects.toThrow()
      expect(h.connects).toEqual([])
    })
  }

  for (const [label, bundle] of [
    ['null', null],
    ['string', 'bundle'],
    ['array', []],
    ['wrong version', { version: 2, resources: {} }],
    ['no resources', { version: 1 }],
  ] as const) {
    it(`refuses bundle: ${label}`, async () => {
      const h = harness()
      await expect(importResourceToWorkspace(h.deps, h.trustedEvent(), 'ws-remote', bundle, 'skip')).rejects.toThrow()
      expect(h.connects).toEqual([])
    })
  }

  it('refuses an unserializable bundle (circular)', async () => {
    const h = harness()
    const bundle: Record<string, unknown> = { version: 1, resources: {} }
    bundle.self = bundle
    await expect(importResourceToWorkspace(h.deps, h.trustedEvent(), 'ws-remote', bundle, 'skip')).rejects.toThrow('not serializable')
  })

  for (const mode of ['merge', '', 1, null, undefined]) {
    it(`refuses mode: ${String(mode)}`, async () => {
      const h = harness()
      await expect(importResourceToWorkspace(h.deps, h.trustedEvent(), 'ws-remote', BUNDLE, mode)).rejects.toThrow('mode must be')
      expect(h.connects).toEqual([])
    })
  }
})

describe('importResourceToWorkspace: happy path', () => {
  it('uses the stored url, token and remote workspace id with the fixed import channel', async () => {
    const h = harness()
    await importResourceToWorkspace(h.deps, h.trustedEvent(), 'ws-remote', BUNDLE, 'overwrite')
    expect(h.connects).toEqual([{ url: 'wss://remote.example.ts.net:9100/', token: 'stored-token' }])
    expect(h.invokes).toEqual([{ channel: RPC_CHANNELS.resources.IMPORT, args: ['remote-1', BUNDLE, 'overwrite'] }])
    expect(IMPORT_RESOURCES_RPC_CHANNEL).toBe('resources:import')
    expect(h.destroyed).toBe(1)
  })
})

describe('copyServerToken', () => {
  it('writes the running token to the clipboard from main', () => {
    const h = harness()
    expect(copyServerToken(h.deps, h.trustedEvent())).toBe(true)
    expect(h.clipboard).toEqual([LOCAL_TOKEN])
  })

  it('returns false and writes nothing when there is no token', () => {
    for (const localToken of [null, '']) {
      const h = harness({ localToken })
      expect(copyServerToken(h.deps, h.trustedEvent())).toBe(false)
      expect(h.clipboard).toEqual([])
    }
  })
})

describe('sender validation on every operation', () => {
  function untrustedEvents(): Array<[string, ReturnType<typeof eventFrom>]> {
    const other = new FakeWebContents(99) // not an app window (e.g. Crafty or a foreign webContents)
    const destroyed = new FakeWebContents(MAIN_WINDOW_ID)
    destroyed.destroyedFlag = true
    const navigatedAway = new FakeWebContents(MAIN_WINDOW_ID)
    ;(navigatedAway.mainFrame as { url?: string }).url = 'https://evil.example.com/'
    const pagesIframe = new FakeWebContents(MAIN_WINDOW_ID)
    return [
      ['not an app window', eventFrom(other)],
      ['destroyed sender', eventFrom(destroyed)],
      ['window navigated to a foreign page', eventFrom(navigatedAway)],
      ['sub-frame (e.g. a Pages iframe)', eventFrom(pagesIframe, { subFrame: true })],
      ['no sender frame', eventFrom(new FakeWebContents(MAIN_WINDOW_ID), { noFrame: true })],
      ['no sender at all', {} as never],
    ]
  }

  for (const [label, event] of untrustedEvents()) {
    it(`createRemoteWorkspace refuses: ${label}`, async () => {
      const h = harness()
      await expect(createRemoteWorkspace(h.deps, event, validCreate)).rejects.toThrow('Untrusted sender')
      expect(h.connects).toEqual([])
    })
    it(`importResourceToWorkspace refuses: ${label}`, async () => {
      const h = harness()
      await expect(importResourceToWorkspace(h.deps, event, 'ws-remote', BUNDLE, 'skip')).rejects.toThrow('Untrusted sender')
      expect(h.connects).toEqual([])
    })
    it(`copyServerToken refuses: ${label}`, () => {
      const h = harness()
      expect(() => copyServerToken(h.deps, event)).toThrow('Untrusted sender')
      expect(h.clipboard).toEqual([])
    })
  }

  it('the registered IPC handlers apply the same check', async () => {
    const h = harness()
    const { ipc: trusted, fake: ipc } = trustedIpcHarness()
    registerRemoteServerOps(trusted, h.deps)
    expect([...ipc.handlers.keys()].sort()).toEqual([
      REMOTE_OPS_IPC.COPY_SERVER_TOKEN,
      REMOTE_OPS_IPC.CREATE_REMOTE_WORKSPACE,
      REMOTE_OPS_IPC.IMPORT_RESOURCE_TO_WORKSPACE,
    ].sort())

    const evil = eventFrom(new FakeWebContents(99))
    // The wrapper refuses first; the operations' own check (above) is a second line of defence
    expect(() => ipc.invoke(REMOTE_OPS_IPC.CREATE_REMOTE_WORKSPACE, evil, validCreate)).toThrow('Untrusted IPC sender')
    expect(() => ipc.invoke(REMOTE_OPS_IPC.IMPORT_RESOURCE_TO_WORKSPACE, evil, 'ws-remote', BUNDLE, 'skip')).toThrow('Untrusted IPC sender')
    expect(() => ipc.invoke(REMOTE_OPS_IPC.COPY_SERVER_TOKEN, evil)).toThrow('Untrusted IPC sender')
    expect(h.connects).toEqual([])
    expect(h.clipboard).toEqual([])

    const ok = h.trustedEvent()
    expect(await ipc.invoke(REMOTE_OPS_IPC.CREATE_REMOTE_WORKSPACE, ok, validCreate)).toEqual({ id: 'new-id', name: 'Team' })
    await (ipc.invoke(REMOTE_OPS_IPC.IMPORT_RESOURCE_TO_WORKSPACE, ok, 'ws-remote', BUNDLE, 'skip', 'extra') as Promise<unknown>).then(
      () => { throw new Error('should have rejected') },
      (err: Error) => expect(err.message).toContain('Unexpected extra arguments'),
    )
    expect(ipc.invoke(REMOTE_OPS_IPC.COPY_SERVER_TOKEN, ok)).toBe(true)
  })
})

describe('server:invokeOnServer is gone', () => {
  const electronSrc = resolve(import.meta.dir, '../../..')
  const read = (rel: string) => readFileSync(join(electronSrc, rel), 'utf8')

  it('is not registered by main and not exposed by the preload', () => {
    expect(read('main/index.ts')).not.toContain('invokeOnServer')
    expect(read('preload/bootstrap.ts')).not.toContain('invokeOnServer')
    expect(read('shared/types.ts')).not.toContain('invokeOnServer')
  })

  it('is not a shared RPC channel either', () => {
    const channels = JSON.stringify(RPC_CHANNELS)
    expect(channels).not.toContain('invokeOnServer')
  })
})

describe('the server token never reaches the renderer', () => {
  const config: ServerConfig = { enabled: true, port: 9100, tlsCertPath: '/path/to/cert.pem', tlsKeyPath: '/path/to/key.pem', token: LOCAL_TOKEN }

  it('toPublicServerConfig drops the token and reports hasToken', () => {
    const pub = toPublicServerConfig(config)
    expect(JSON.stringify(pub)).not.toContain(LOCAL_TOKEN)
    expect('token' in pub).toBe(false)
    expect(pub).toEqual({ enabled: true, port: 9100, tlsCertPath: '/path/to/cert.pem', tlsKeyPath: '/path/to/key.pem', hasToken: true })
    expect(toPublicServerConfig({ enabled: false, port: 9100 }).hasToken).toBe(false)
  })

  it('a hint reveals only the last 4 characters, and nothing for a short token', () => {
    expect(tokenHintFor(LOCAL_TOKEN)).toBe('5555')
    expect(tokenHintFor('short-token')).toBeUndefined()
    expect(tokenHintFor('')).toBeUndefined()
    expect(tokenHintFor(undefined)).toBeUndefined()
  })

  it('the getServerStatus / getServerConfig handlers in main build their results without the token', () => {
    const src = readFileSync(join(import.meta.dir, '../../index.ts'), 'utf8')
    const status = src.slice(src.indexOf('RPC_CHANNELS.settings.GET_SERVER_STATUS'))
    const returned = status.slice(status.indexOf('return {'), status.indexOf('needsRestart,'))
    expect(returned).not.toMatch(/\btoken:/)
    expect(returned).toContain('hasToken')
    expect(src).toContain('toPublicServerConfig(getConfig())')
  })

  it('saving always keeps the stored token; a renderer-supplied one is ignored', () => {
    expect(mergeServerConfigForSave({ enabled: true, port: 9200 }, config).token).toBe(LOCAL_TOKEN)
    expect(mergeServerConfigForSave({ enabled: true, port: 9200, token: '' }, config).token).toBe(LOCAL_TOKEN)
    expect(mergeServerConfigForSave({ enabled: true, port: 9200, token: 'new-explicit-token' }, config).token).toBe(LOCAL_TOKEN)
    // No stored token: the renderer's one is still not adopted (storage generates one on enable)
    expect(mergeServerConfigForSave({ enabled: true, port: 9200, token: 'attacker-chosen' }, { enabled: false, port: 9100 }).token).toBeUndefined()
    expect(mergeServerConfigForSave({ enabled: true, port: 9200 }, { enabled: false, port: 9100 }).token).toBeUndefined()
  })

  it('a save only persists known fields (no hasToken or stray keys from the renderer)', () => {
    const incoming = { enabled: true, port: 9200, hasToken: true, evil: 'x' } as unknown as ServerConfig
    expect(mergeServerConfigForSave(incoming, config)).toEqual({ enabled: true, port: 9200, token: LOCAL_TOKEN })
  })
})
