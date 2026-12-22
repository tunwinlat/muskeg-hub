import { beforeEach, describe, expect, it, mock } from 'bun:test'

let connection: any
let credentials: any
let cache: any
let fetchModels: () => Promise<any>
let saveModels: (_models: any) => Promise<void>
let credentialRevision = 0
const original = () => ({ slug: 'demo', name: 'Demo', providerType: 'pi', authType: 'api_key', piAuthProvider: 'anthropic', createdAt: 1,
  modelSelectionMode: 'userDefined3Tier', models: ['pi/chosen'], defaultModel: 'pi/chosen', tierList: true })
const model = { id: 'pi/new', name: 'New', shortName: 'New', description: '', provider: 'pi' as const, contextWindow: 1000 }
mock.module('@craft-agent/shared/config', () => ({
  getLlmConnections: () => connection ? [connection] : [], getLlmConnection: () => connection && structuredClone(connection),
  updateLlmConnection: (_slug: string, update: any) => { connection = { ...connection, ...update }; return true },
  isCompatProvider: () => false, getModelsForProviderType: () => [model], getModelById: () => undefined,
  NATIVE_CODEX_MODEL_ID: 'codex/auto', registerPiDiscoveredModelResolver() {},
}))
mock.module('@craft-agent/shared/agent/codex', () => ({ getNativeCodexHost: () => null, listNativeCodexModels: async () => [] }))
mock.module('@craft-agent/shared/credentials', () => ({ getLlmCredentialRevision: () => credentialRevision }))
mock.module('./registry', () => ({ MODEL_FETCHERS: {} }))
mock.module('./pi-cache', () => ({ loadPiCache: async () => cache, savePiCache: async (_c: any, _a: any, models: any) => saveModels(models) }))
mock.module('./runtime', () => ({ handlerLog: { warn() {}, info() {} }, setFetcherPlatform() {} }))
const { ModelRefreshService } = await import('./index')

beforeEach(() => { connection = original(); credentials = { apiKey: 'test' }; cache = undefined; credentialRevision = 0; saveModels = async models => { cache = models }; fetchModels = async () => ({ models: [model], source: 'live' }) })
const service = () => new ModelRefreshService({ pi: { fetchModels: () => fetchModels(), refreshIntervalMs: 0 }, anthropic: {} } as any, async () => ({ ...credentials }))

describe('Pi refresh ownership and races', () => {
  it('retains a live in-memory result when saving fails, but never labels bundled results cached', async () => {
    const s = service()
    saveModels = async () => { throw new Error('disk unavailable') }
    expect(await s.refreshConnection('demo')).toEqual({ source: 'live' })
    fetchModels = async () => ({ models: [], source: 'bundled' })
    expect(await s.refreshConnection('demo')).toEqual({ source: 'cached' })
    expect(s.getPiModelChoices('demo')).toEqual([model])
    const fresh = service()
    expect(await fresh.refreshConnection('demo')).toEqual({ source: 'bundled' })
    expect(await fresh.refreshConnection('demo')).toEqual({ source: 'bundled' })
  })
  it('orders writes across deleted and recreated connection generations', async () => {
    let finish!: () => void
    let entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const newer = { ...model, id: 'pi/newer' }
    let count = 0
    saveModels = async models => {
      if (++count === 1) { entered(); await new Promise<void>(resolve => { finish = resolve }) }
      cache = models
    }
    const s = service(); const old = s.refreshConnection('demo')
    await started
    s.stopConnection('demo'); credentialRevision++; credentials.apiKey = 'new'
    fetchModels = async () => ({ models: [newer], source: 'live' })
    const current = s.refreshConnection('demo')
    finish()
    expect(await old).toEqual({ source: 'preserved' })
    expect(await current).toEqual({ source: 'live' })
    expect(cache).toEqual([newer])
  })
  it('exposes refreshed choices while keeping the user-owned list and default', async () => {
    const s = service()
    expect(await s.refreshConnection('demo')).toEqual({ source: 'live' })
    expect(s.getPiModelChoices('demo')).toEqual([model])
    expect(connection.models).toEqual(['pi/chosen'])
    expect(connection.defaultModel).toBe('pi/chosen')
    expect(connection.tierList).toBe(true)
    credentialRevision++
    expect(s.getPiModelChoices('demo')).toBeUndefined()
  })
  it('uses a cached live list on an empty response', async () => {
    cache = [model]; fetchModels = async () => ({ models: [], source: 'live' })
    const s = service()
    expect(await s.refreshConnection('demo')).toEqual({ source: 'cached' })
    expect(s.getPiModelChoices('demo')).toEqual([model])
  })
  it('makes cached choices available while the live request is pending', async () => {
    cache = [model]
    let finish!: (value: any) => void
    let entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    fetchModels = () => { entered(); return new Promise(resolve => { finish = resolve }) }
    const s = service(); const pending = s.refreshConnection('demo')
    await started
    expect(s.getPiModelChoices('demo')).toEqual([model])
    finish({ models: [], source: 'live' })
    expect(await pending).toEqual({ source: 'cached' })
  })
  it('preserves an auto-managed connection default even if it is absent from the live list', async () => {
    connection.modelSelectionMode = 'automaticallySyncedFromProvider'
    const s = service()
    expect(await s.refreshConnection('demo')).toEqual({ source: 'live' })
    expect(connection.defaultModel).toBe('pi/chosen')
    expect(connection.models).toEqual([model])
  })
  it('uses the bundled catalog after a provider error when there is no live cache', async () => {
    fetchModels = async () => { throw new Error('sensitive provider body') }
    const s = service()
    expect(await s.refreshConnection('demo')).toEqual({ source: 'bundled' })
    expect(s.getPiModelChoices('demo')).toEqual([model])
    expect(connection.models).toEqual(['pi/chosen'])
  })
  it('coalesces concurrent refreshes for the same connection', async () => {
    let finish!: (value: any) => void
    let count = 0
    fetchModels = () => { count++; return new Promise(resolve => { finish = resolve }) }
    const s = service(); const a = s.refreshConnection('demo'); const b = s.refreshConnection('demo')
    await Promise.resolve(); await Promise.resolve()
    finish({ models: [model], source: 'live' })
    expect(await Promise.all([a, b])).toEqual([{ source: 'live' }, { source: 'live' }])
    expect(count).toBe(1)
  })
  it('stops periodic discovery when the connection becomes a custom endpoint', async () => {
    const s = service()
    ;(s as any).fetchers.pi.refreshIntervalMs = 1000
    try {
      await s.refreshNow('demo')
      expect((s as any).timers.has('demo')).toBe(true)
      connection.baseUrl = 'https://example.com'
      await s.refreshNow('demo')
      expect((s as any).timers.has('demo')).toBe(false)
    } finally { s.stopAll() }
  })
  it('does not publish results after an endpoint or credential change', async () => {
    let finish!: (value: any) => void
    fetchModels = () => new Promise(resolve => { finish = resolve })
    const s = service(); const pending = s.refreshConnection('demo')
    await Promise.resolve(); await Promise.resolve()
    connection.baseUrl = 'https://example.com'; credentials.apiKey = 'different'
    finish({ models: [model], source: 'live' })
    expect(await pending).toEqual({ source: 'preserved' })
    expect(s.getPiModelChoices('demo')).toBeUndefined()
    expect(cache).toBeUndefined()
  })
  it('invalidates an in-flight refresh when the connection is deleted', async () => {
    let finish!: (value: any) => void
    fetchModels = () => new Promise(resolve => { finish = resolve })
    const s = service(); const pending = s.refreshConnection('demo')
    await Promise.resolve(); await Promise.resolve()
    s.stopConnection('demo'); connection = original()
    finish({ models: [model], source: 'live' })
    expect(await pending).toEqual({ source: 'preserved' })
    expect(cache).toBeUndefined()
  })
  it('does not publish choices when credentials change during a cache write', async () => {
    let finish!: () => void
    let entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    saveModels = async () => { entered(); await new Promise<void>(resolve => { finish = resolve }) }
    const s = service(); const pending = s.refreshConnection('demo')
    await started
    credentialRevision++; credentials.apiKey = 'different'
    finish()
    expect(await pending).toEqual({ source: 'preserved' })
    expect(s.getPiModelChoices('demo')).toBeUndefined()
    expect(connection.models).toEqual(['pi/chosen'])
  })
})
