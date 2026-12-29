import { expect, it, mock } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

process.env.CRAFT_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'pi-refresh-cache-'))
const connection: any = { slug: 'fixture', name: 'Fixture', providerType: 'pi', authType: 'api_key', piAuthProvider: 'anthropic',
  createdAt: 1, modelSelectionMode: 'userDefined3Tier', models: ['pi/selected'], defaultModel: 'pi/selected' }
const model = { id: 'pi/future', name: 'Future', shortName: 'Future', description: '', provider: 'pi' as const, contextWindow: 1000 }
mock.module('@craft-agent/shared/config', () => ({
  getLlmConnections: () => [connection], getLlmConnection: () => structuredClone(connection), updateLlmConnection: () => true,
  isCompatProvider: () => false, getModelsForProviderType: () => [], getModelById: () => undefined,
  NATIVE_CODEX_MODEL_ID: 'codex/auto', registerPiDiscoveredModelResolver() {},
}))
mock.module('@craft-agent/shared/agent/codex', () => ({ getNativeCodexHost: () => null, listNativeCodexModels: async () => [] }))
mock.module('./registry', () => ({ MODEL_FETCHERS: {} }))
mock.module('./runtime', () => ({ handlerLog: { warn() {}, info() {} }, setFetcherPlatform() {} }))
const { ModelRefreshService } = await import('./index')

it('reloads a live cache after service recreation and an offline fetch', async () => {
  const creds = async () => ({ apiKey: 'fixture' })
  const first = new ModelRefreshService({ pi: { fetchModels: async () => ({ models: [model], source: 'live' }), refreshIntervalMs: 0 }, anthropic: {} } as any, creds)
  expect(await first.refreshConnection('fixture')).toEqual({ source: 'live' })
  const second = new ModelRefreshService({ pi: { fetchModels: async () => { throw Error('offline') }, refreshIntervalMs: 0 }, anthropic: {} } as any, creds)
  expect(await second.refreshConnection('fixture')).toEqual({ source: 'cached' })
  expect(second.getPiModelChoices('fixture')).toEqual([model])
  expect(connection.models).toEqual(['pi/selected'])
})
