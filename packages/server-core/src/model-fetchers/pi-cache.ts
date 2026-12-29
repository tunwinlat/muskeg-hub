import { createHash, createHmac, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { SecureStorageBackend } from '@craft-agent/shared/credentials'
import { CONFIG_DIR } from '@craft-agent/shared/config/paths'
import type { LlmConnection, ModelDefinition, ModelFetcherCredentials } from '@craft-agent/shared/config'

// A separate encrypted file per connection keeps cache writes away from credentials.enc.
// The scope includes creation time so a deleted/recreated slug cannot adopt the old cache.
function identity(connection: LlmConnection, credentials: ModelFetcherCredentials, key: string): string {
  return createHmac('sha256', Buffer.from(key, 'hex')).update(JSON.stringify({
    createdAt: connection.createdAt, providerType: connection.providerType,
    authType: connection.authType, piAuthProvider: connection.piAuthProvider,
    baseUrl: connection.baseUrl, customEndpoint: connection.customEndpoint,
    credentials,
  })).digest('hex')
}

function storage(slug: string): SecureStorageBackend {
  const name = createHash('sha256').update(slug).digest('hex')
  return new SecureStorageBackend({ file: join(CONFIG_DIR, `credentials.enc.model-cache-${name}`) })
}

export async function loadPiCache(connection: LlmConnection, credentials: ModelFetcherCredentials): Promise<ModelDefinition[] | undefined> {
  try {
    const saved = await storage(connection.slug).get({ type: 'llm_api_key', connectionSlug: connection.slug })
    if (!saved) return undefined
    const value = JSON.parse(saved.value)
    if (typeof value.key !== 'string' || !/^[0-9a-f]{64}$/.test(value.key) ||
        value.identity !== identity(connection, credentials, value.key) ||
        !Array.isArray(value.models) || value.models.length === 0 || value.models.length > 10_000 ||
        !value.models.every((model: unknown) => {
          if (!model || typeof model !== 'object') return false
          const m = model as ModelDefinition
          if (typeof m.id !== 'string' || !m.id || typeof m.name !== 'string' ||
              typeof m.shortName !== 'string' || typeof m.description !== 'string' || m.provider !== 'pi' ||
              !Number.isSafeInteger(m.contextWindow) || m.contextWindow <= 0) return false
          return !m.piRuntime || (m.piRuntime.api === 'anthropic-messages' &&
            Number.isSafeInteger(m.piRuntime.maxTokens) && m.piRuntime.maxTokens > 0 &&
            typeof m.piRuntime.supportsImages === 'boolean')
        })) return undefined
    return value.models
  } catch { return undefined }
}

export async function savePiCache(connection: LlmConnection, credentials: ModelFetcherCredentials, models: ModelDefinition[]): Promise<void> {
  const key = randomBytes(32).toString('hex')
  await storage(connection.slug).set({ type: 'llm_api_key', connectionSlug: connection.slug }, {
    value: JSON.stringify({ key, identity: identity(connection, credentials, key), models }),
  })
}
