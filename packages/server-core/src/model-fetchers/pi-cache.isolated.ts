import { expect, it, mock } from 'bun:test'
let saved: { value: string } | undefined
mock.module('@craft-agent/shared/credentials', () => ({ SecureStorageBackend: class {
  async get() { return saved }
  async set(_id: unknown, value: { value: string }) { saved = value }
} }))
const { loadPiCache, savePiCache } = await import('./pi-cache')

it('persists choices only for the same connection scope and credential', async () => {
  const connection = { slug: 'demo', createdAt: 2, providerType: 'pi', authType: 'api_key', piAuthProvider: 'anthropic' } as any
  const models = [{ id: 'pi/a', name: 'A', shortName: 'A', description: '', provider: 'pi', contextWindow: 1000 }] as any
  await savePiCache(connection, { apiKey: 'fixture-secret' }, models)
  expect(saved!.value).not.toContain('fixture-secret')
  expect(await loadPiCache(connection, { apiKey: 'fixture-secret' })).toEqual(models)
  expect(await loadPiCache(connection, { apiKey: 'different' })).toBeUndefined()
  expect(await loadPiCache({ ...connection, baseUrl: 'https://example.com' }, { apiKey: 'fixture-secret' })).toBeUndefined()
  expect(await loadPiCache({ ...connection, createdAt: 3 }, { apiKey: 'fixture-secret' })).toBeUndefined()
})
