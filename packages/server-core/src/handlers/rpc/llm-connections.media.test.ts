import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import * as config from '@craft-agent/shared/config'
import * as media from '@craft-agent/shared/media'
import type { LlmConnection } from '@craft-agent/shared/config'
import type { HandlerFn, RequestContext, RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { parseMediaApi, registerLlmConnectionsHandlers } from './llm-connections'

// #31: SET_MEDIA / DISCOVER_MEDIA validate `mediaApi` (schema, unknown keys, and path overrides that
// would receive the API key) instead of storing whatever the client sends. #42: SAVE never carries media
// settings (only SET_MEDIA changes them); SET_MEDIA drops the session tool caches; SET_DEFAULT_MEDIA
// validates the slug.

const CONN = {
  slug: 'venice', name: 'Venice', providerType: 'pi_compat', authType: 'api_key', baseUrl: 'https://api.venice.ai/api/v1', createdAt: 1,
} as unknown as LlmConnection
const ctx: RequestContext = { clientId: 'client-1', workspaceId: 'ws-1', webContentsId: 1 }

const spies: Array<{ mockRestore(): void }> = []
let updates: Array<[string, Partial<LlmConnection>]>
let added: LlmConnection[]
let pushed: string[]
let invalidations: number

function harness() {
  const handlers = new Map<string, HandlerFn>()
  const server: RpcServer = {
    handle(channel, handler) { handlers.set(channel, handler) },
    push(channel) { pushed.push(channel) },
    async invokeClient() { return undefined },
    hasClientCapability() { return false },
    findClientsWithCapability() { return [] },
  }
  const quiet = { info() {}, warn() {}, error() {}, debug() {} }
  const sessionManager = { refreshConnectionRuntime: async () => {}, reinitializeAuth: async () => {} }
  registerLlmConnectionsHandlers(server, { sessionManager, oauthFlowStore: {}, platform: { logger: quiet } } as unknown as HandlerDeps)
  return (channel: string, ...args: unknown[]) => handlers.get(channel)!(ctx, ...args) as Promise<{ success: boolean; error?: string }>
}

beforeEach(() => {
  updates = []
  added = []
  pushed = []
  invalidations = 0
  spies.push(spyOn(media, 'invalidateMediaToolCaches').mockImplementation(() => { invalidations++ }))
  spies.push(spyOn(config, 'getLlmConnection').mockImplementation(slug => (slug === CONN.slug ? CONN : null)))
  spies.push(spyOn(config, 'updateLlmConnection').mockImplementation((slug, patch) => { updates.push([slug, patch]); return true }))
  spies.push(spyOn(config, 'addLlmConnection').mockImplementation(c => { added.push(c); return true }))
})

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
})

describe('parseMediaApi', () => {
  const base = 'https://api.venice.ai/api/v1'

  it('accepts valid settings and same-origin or relative overrides', () => {
    expect(parseMediaApi(undefined, base)).toEqual({})
    expect(parseMediaApi({ style: 'venice' }, base)).toEqual({ mediaApi: { style: 'venice' } })
    expect(parseMediaApi({ style: 'openai', paths: { imageEdit: '/image/edit-image', videoCreate: 'https://api.venice.ai/v2/video' } }, base).error).toBeUndefined()
    expect(parseMediaApi({ style: 'openai', paths: { imageGeneration: 'http://localhost:8080/gen' } }, 'http://localhost:8080/v1').error).toBeUndefined()
  })

  it('rejects unknown styles, unknown keys and non-string paths', () => {
    expect(parseMediaApi({ style: 'foo' }, base).error).toContain('mediaApi.style')
    expect(parseMediaApi({}, base).error).toContain('mediaApi.style')
    expect(parseMediaApi({ style: 'venice', extra: 1 }, base).error).toContain('Invalid media API settings')
    expect(parseMediaApi({ style: 'venice', paths: { other: '/x' } }, base).error).toContain('Invalid media API settings')
    expect(parseMediaApi({ style: 'venice', paths: { imageEdit: 42 } }, base).error).toContain('mediaApi.paths.imageEdit')
    expect(parseMediaApi('venice', base).error).toContain('Invalid media API settings')
  })

  it('rejects overrides that could send the key elsewhere', () => {
    for (const path of ['https://evil.example/gen', 'http://api.venice.ai/api/v1/gen', '//evil.example/gen', '/gen\\x', '/u@evil/gen', 'https://api.venice.ai:444/gen']) {
      expect([path, parseMediaApi({ style: 'venice', paths: { imageGeneration: path } }, base).error]).toEqual([path, expect.stringContaining('media API path for imageGeneration')])
    }
  })
})

describe('RPC handlers', () => {
  it('SET_MEDIA rejects an invalid mediaApi and stores nothing', async () => {
    const call = harness()
    expect(await call(RPC_CHANNELS.llmConnections.SET_MEDIA, 'venice', { mediaApi: { style: 'foo' } }))
      .toEqual({ success: false, error: expect.stringContaining('mediaApi.style') })
    expect(await call(RPC_CHANNELS.llmConnections.SET_MEDIA, 'venice', { mediaApi: { style: 'venice', paths: { imageGeneration: 'https://evil.example/x' } } }))
      .toEqual({ success: false, error: expect.stringContaining('media API path') })
    expect(await call(RPC_CHANNELS.llmConnections.SET_MEDIA, 'venice', null)).toEqual({ success: false, error: 'Invalid media settings' })
    expect(updates).toEqual([])
  })

  it('SET_MEDIA stores the parsed settings when valid', async () => {
    const call = harness()
    expect(await call(RPC_CHANNELS.llmConnections.SET_MEDIA, 'venice', {
      mediaModels: [{ id: 'flux', role: 'image' }], mediaApi: { style: 'venice', paths: { imageEdit: '/image/edit-image' } },
    })).toEqual({ success: true })
    expect(updates).toEqual([['venice', { mediaModels: [{ id: 'flux', role: 'image' }], mediaApi: { style: 'venice', paths: { imageEdit: '/image/edit-image' } } }]])
    // Clearing still works.
    expect(await call(RPC_CHANNELS.llmConnections.SET_MEDIA, 'venice', { mediaModels: [] })).toEqual({ success: true })
    expect(updates[1]).toEqual(['venice', { mediaModels: undefined, mediaApi: undefined }])
  })

  it('SAVE ignores mediaModels and mediaApi: a stale client cannot clobber them (#42 L3)', async () => {
    spies.push(spyOn(config, 'getDefaultLlmConnection').mockReturnValue('other'))
    const call = harness()
    const stale = { ...CONN, name: 'Renamed', mediaModels: [{ id: 'old-model', role: 'image' }], mediaApi: { style: 'openai' } } as unknown as LlmConnection
    expect(await call(RPC_CHANNELS.llmConnections.SAVE, stale)).toEqual({ success: true })
    expect(updates).toHaveLength(1)
    expect(updates[0]![1]).toMatchObject({ name: 'Renamed' })
    expect('mediaModels' in updates[0]![1]).toBe(false)
    expect('mediaApi' in updates[0]![1]).toBe(false)
    // An invalid mediaApi is not stored either (nothing to validate: it is dropped).
    expect(await call(RPC_CHANNELS.llmConnections.SAVE, { ...CONN, mediaApi: { style: 'foo' } })).toEqual({ success: true })
    expect('mediaApi' in updates[1]![1]).toBe(false)
  })

  it('SAVE of a new connection stores no media settings', async () => {
    const call = harness()
    expect(await call(RPC_CHANNELS.llmConnections.SAVE, {
      ...CONN, slug: 'new-conn', mediaModels: [{ id: 'm', role: 'image' }], mediaApi: { style: 'venice' },
    })).toEqual({ success: true })
    expect(added).toHaveLength(1)
    expect('mediaModels' in added[0]!).toBe(false)
    expect('mediaApi' in added[0]!).toBe(false)
  })

  it('SET_MEDIA drops the session tool caches and announces the change; a failed one does neither', async () => {
    const call = harness()
    expect(await call(RPC_CHANNELS.llmConnections.SET_MEDIA, 'venice', { mediaModels: [{ id: 'flux', role: 'image' }] })).toEqual({ success: true })
    expect(invalidations).toBe(1)
    expect(pushed).toContain(RPC_CHANNELS.llmConnections.CHANGED)
    pushed.length = 0
    expect(await call(RPC_CHANNELS.llmConnections.SET_MEDIA, 'venice', { mediaApi: { style: 'foo' } })).toMatchObject({ success: false })
    expect(await call(RPC_CHANNELS.llmConnections.SET_MEDIA, 'missing', { mediaModels: [] })).toEqual({ success: false, error: 'Connection not found' })
    expect(invalidations).toBe(1)
    expect(pushed).toEqual([])
  })

  describe('SET_DEFAULT_MEDIA (#42 L5)', () => {
    const withMedia = { ...CONN, mediaModels: [{ id: 'flux', role: 'image' }] } as unknown as LlmConnection
    let saved: Array<Record<string, unknown>>
    beforeEach(() => {
      saved = []
      spies.push(spyOn(config, 'loadStoredConfig').mockReturnValue({ llmConnections: [withMedia, { ...CONN, slug: 'plain', name: 'Plain' } as LlmConnection] } as never))
      spies.push(spyOn(config, 'saveConfig').mockImplementation(c => { saved.push(c as never) }))
    })

    it('stores a connection that has media models and announces the change', async () => {
      const call = harness()
      expect(await call(RPC_CHANNELS.llmConnections.SET_DEFAULT_MEDIA, 'venice')).toEqual({ success: true })
      expect(saved[0]).toMatchObject({ defaultMediaConnection: 'venice' })
      expect(pushed).toEqual([RPC_CHANNELS.llmConnections.CHANGED])
    })

    it('null clears the default', async () => {
      const call = harness()
      expect(await call(RPC_CHANNELS.llmConnections.SET_DEFAULT_MEDIA, null)).toEqual({ success: true })
      expect(saved[0]!.defaultMediaConnection).toBeUndefined()
    })

    it('refuses an unknown slug and a connection without media models, storing nothing', async () => {
      const call = harness()
      expect(await call(RPC_CHANNELS.llmConnections.SET_DEFAULT_MEDIA, 'nope')).toEqual({ success: false, error: 'Connection not found' })
      expect(await call(RPC_CHANNELS.llmConnections.SET_DEFAULT_MEDIA, 'plain')).toEqual({ success: false, error: 'Plain has no media models set up.' })
      expect(saved).toEqual([])
      expect(pushed).toEqual([])
    })
  })

  it('DISCOVER_MEDIA rejects an invalid mediaApi before using the key', async () => {
    const call = harness()
    expect(await call(RPC_CHANNELS.llmConnections.DISCOVER_MEDIA, 'venice', { style: 'foo' }))
      .toEqual({ success: false, error: expect.stringContaining('mediaApi.style') })
  })
})
