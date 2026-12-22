/**
 * Model Refresh Service
 *
 * Centralized service for fetching and refreshing model lists across all providers.
 * Replaces the scattered fetchAndStore*Models() functions and startCodexModelRefresh().
 *
 * Pi uses live discovery, a credential-scoped encrypted last-known-good cache,
 * then bundled models. Other providers retain their existing fallback paths.
 */

import type { ModelFetcherMap, ModelFetcherCredentials, FetchableProvider } from '@craft-agent/shared/config'
import type { ModelDefinition } from '@craft-agent/shared/config'
import {
  getLlmConnections,
  getLlmConnection,
  updateLlmConnection,
  isCompatProvider,
  getModelsForProviderType,
  registerPiDiscoveredModelResolver,
} from '@craft-agent/shared/config'
import { MODEL_FETCHERS } from './registry'
import { getNativeCodexHost, listNativeCodexModels } from '@craft-agent/shared/agent/codex'
import { getModelById, NATIVE_CODEX_MODEL_ID } from '@craft-agent/shared/config'
import { handlerLog } from './runtime'
import { loadPiCache, savePiCache } from './pi-cache'
import { getLlmCredentialRevision } from '@craft-agent/shared/credentials'

/** Copilot models are server-managed — refresh every 10 minutes to pick up policy changes. */
const COPILOT_REFRESH_INTERVAL_MS = 10 * 60 * 1000

// ============================================================
// Types
// ============================================================

type CredentialResolver = (slug: string) => Promise<ModelFetcherCredentials>
export type ModelRefreshResult = { source: 'live' | 'cached' | 'bundled' | 'preserved' | 'unavailable' }

// ============================================================
// ModelRefreshService
// ============================================================

export class ModelRefreshService {
  private timers = new Map<string, ReturnType<typeof setInterval>>()
  private timerIntervals = new Map<string, number>()
  private inFlight = new Map<string, Promise<ModelRefreshResult>>()
  private piChoices = new Map<string, { scope: string; credentialRevision: number; models: ModelDefinition[]; source: 'cached' | 'bundled' }>()
  private piWrites = new Map<string, Promise<void>>()
  private generations = new Map<string, number>()

  constructor(
    private fetchers: ModelFetcherMap,
    private getCredentials: CredentialResolver,
  ) {}

  private piScope(connection: NonNullable<ReturnType<typeof getLlmConnection>>): string {
    return JSON.stringify([connection.createdAt, connection.providerType, connection.authType,
      connection.piAuthProvider, connection.baseUrl, connection.customEndpoint])
  }

  private reconcileTimer(connection: NonNullable<ReturnType<typeof getLlmConnection>>): void {
    const fetcher = this.fetchers[connection.providerType as FetchableProvider]
    const direct = !connection.baseUrl && !connection.customEndpoint
    const copilot = connection.providerType === 'pi' && connection.piAuthProvider === 'github-copilot' && direct
    const dynamicPi = connection.providerType === 'pi' && connection.authType === 'api_key' && direct &&
      ['openai', 'anthropic'].includes(connection.piAuthProvider ?? '')
    const interval = copilot ? COPILOT_REFRESH_INTERVAL_MS :
      (connection.providerType !== 'pi' || dynamicPi) && fetcher ? fetcher.refreshIntervalMs : 0
    const previous = this.timerIntervals.get(connection.slug)
    if (previous === interval) return
    const timer = this.timers.get(connection.slug)
    if (timer) clearInterval(timer)
    this.timers.delete(connection.slug)
    this.timerIntervals.delete(connection.slug)
    if (interval > 0) this.startTimer(connection.slug, interval)
  }

  getPiModelChoices(slug: string): ModelDefinition[] | undefined {
    const connection = getLlmConnection(slug)
    const entry = this.piChoices.get(slug)
    return connection && connection.providerType === 'pi' && entry?.scope === this.piScope(connection) &&
      entry.credentialRevision >= 0 && entry.credentialRevision === getLlmCredentialRevision(slug)
      ? structuredClone(entry.models) : undefined
  }

  private async refreshPi(slug: string, connection: NonNullable<ReturnType<typeof getLlmConnection>>): Promise<ModelRefreshResult> {
    const generation = this.generations.get(slug) ?? 0
    const credentialRevision = getLlmCredentialRevision(slug)
    if (credentialRevision < 0) return { source: 'preserved' }
    const original = JSON.stringify(connection)
    let credentials: ModelFetcherCredentials
    try { credentials = await this.getCredentials(slug) } catch {
      const bundled = getModelsForProviderType('pi', connection.piAuthProvider)
      if (!bundled.length) return { source: 'unavailable' }
      if ((this.generations.get(slug) ?? 0) !== generation || JSON.stringify(getLlmConnection(slug)) !== original) return { source: 'preserved' }
      this.piChoices.set(slug, { scope: this.piScope(connection), credentialRevision, models: bundled, source: 'bundled' })
      return { source: 'bundled' }
    }
    const cached = await loadPiCache(connection, credentials)
    if (cached) {
      let witness: ModelFetcherCredentials | undefined
      try { witness = await this.getCredentials(slug) } catch { /* cannot establish scope */ }
      if (witness && JSON.stringify(witness) === JSON.stringify(credentials) &&
          (this.generations.get(slug) ?? 0) === generation && getLlmCredentialRevision(slug) === credentialRevision &&
          JSON.stringify(getLlmConnection(slug)) === original) {
        // Make validated offline choices available while the network request is pending.
        const memory = this.piChoices.get(slug)
        if (!memory || memory.source !== 'cached' || memory.scope !== this.piScope(connection) || memory.credentialRevision !== credentialRevision)
          this.piChoices.set(slug, { scope: this.piScope(connection), credentialRevision, models: cached, source: 'cached' })
      }
    }
    let models: ModelDefinition[] | undefined
    let source: ModelRefreshResult['source'] = 'unavailable'
    try {
      const result = await this.fetchers.pi.fetchModels(connection, credentials)
      if (result.models.length) {
        models = result.models
        source = result.source ?? 'live'
      }
    } catch {
      handlerLog.warn(`Model refresh [${slug}]: provider fetch failed`)
    }
    if (source !== 'live') {
      const memory = this.piChoices.get(slug)
      if (memory?.source === 'cached' && memory.scope === this.piScope(connection) && memory.credentialRevision === credentialRevision) { models = memory.models; source = 'cached' }
      else if (cached) { models = cached; source = 'cached' }
    }
    if (!models?.length) {
      models = getModelsForProviderType('pi', connection.piAuthProvider)
      source = models.length ? 'bundled' : 'unavailable'
    }
    let currentCredentials: ModelFetcherCredentials
    try { currentCredentials = await this.getCredentials(slug) } catch { return { source: 'preserved' } }
    if ((this.generations.get(slug) ?? 0) !== generation ||
        getLlmCredentialRevision(slug) !== credentialRevision ||
        JSON.stringify(getLlmConnection(slug)) !== original ||
        JSON.stringify(credentials) !== JSON.stringify(currentCredentials)) return { source: 'preserved' }
    if (!models.length) return { source: 'unavailable' }
    if (source === 'live') {
      const previous = this.piWrites.get(slug) ?? Promise.resolve()
      const write = previous.catch(() => {}).then(async () => {
        if ((this.generations.get(slug) ?? 0) !== generation ||
            getLlmCredentialRevision(slug) !== credentialRevision ||
            JSON.stringify(getLlmConnection(slug)) !== original) return
        await savePiCache(connection, credentials, models!)
      })
      this.piWrites.set(slug, write)
      try { await write } catch { handlerLog.warn(`Model refresh [${slug}]: cache write failed`) }
      finally { if (this.piWrites.get(slug) === write) this.piWrites.delete(slug) }
      let finalCredentials: ModelFetcherCredentials
      try { finalCredentials = await this.getCredentials(slug) } catch { return { source: 'preserved' } }
      if ((this.generations.get(slug) ?? 0) !== generation || JSON.stringify(getLlmConnection(slug)) !== original ||
          getLlmCredentialRevision(slug) !== credentialRevision ||
          JSON.stringify(finalCredentials) !== JSON.stringify(credentials)) return { source: 'preserved' }
    }
    this.piChoices.set(slug, { scope: this.piScope(connection), credentialRevision, models, source: source === 'bundled' ? 'bundled' : 'cached' })
    const userOwned = connection.modelSelectionMode === 'userDefined3Tier' && connection.piAuthProvider !== 'github-copilot'
    if (userOwned) return { source }
    if (source === 'bundled' && connection.authType === 'api_key' &&
        ['anthropic', 'openai'].includes(connection.piAuthProvider ?? '') && !credentials.apiKey && connection.models?.length) return { source }
    updateLlmConnection(slug, { models, ...(!connection.defaultModel ? { defaultModel: models[0]?.id } : {}) })
    return { source }
  }

  /**
   * Fetch models for a connection through the fallback chain.
   * Deduplicates concurrent calls for the same slug — if a refresh is already
   * in progress, callers share the same promise instead of racing.
   */
  async refreshConnection(slug: string): Promise<ModelRefreshResult> {
    const existing = this.inFlight.get(slug)
    if (existing) return existing

    const promise = this._doRefresh(slug).finally(() => {
      if (this.inFlight.get(slug) === promise) this.inFlight.delete(slug)
    })
    this.inFlight.set(slug, promise)
    return promise
  }

  /**
   * Internal: actual refresh logic with fallback chain.
   * Skips compat and native Codex providers (not in fetcher map).
   * Preserves user's defaultModel if still valid.
   * Updates connection.models in storage on success.
   */
  private async _doRefresh(slug: string): Promise<ModelRefreshResult> {
    const connection = getLlmConnection(slug)
    if (!connection) {
      handlerLog.warn(`Model refresh: connection not found: ${slug}`)
      return { source: 'unavailable' }
    }

    if (connection.providerType === 'pi' && !connection.customEndpoint && !connection.baseUrl) return this.refreshPi(slug, connection)
    if (connection.providerType === 'pi' && (connection.customEndpoint || connection.baseUrl)) return { source: 'preserved' }

    // Native Codex: the signed-in runtime reports the account's models.
    if (connection.providerType === 'codex') {
      return this.refreshNativeCodex(slug)
    }

    // Compat models are user-configured.
    if (isCompatProvider(connection.providerType)) {
      return { source: 'preserved' }
    }

    const providerType = connection.providerType as FetchableProvider
    const fetcher = this.fetchers[providerType]
    if (!fetcher) {
      handlerLog.warn(`Model refresh: no fetcher for provider type: ${providerType}`)
      return { source: 'unavailable' }
    }

    let newModels: ModelDefinition[] | null = null
    let serverDefault: string | undefined
    let source: ModelRefreshResult['source'] = 'live'
    let fetchedCredentials: ModelFetcherCredentials | undefined

    // Layer 1: Provider API/SDK
    try {
      const credentials = await this.getCredentials(slug)
      fetchedCredentials = credentials
      handlerLog.info(`Model refresh [${slug}]: fetching (provider=${connection.providerType}, piAuth=${connection.piAuthProvider}, hasOAuthRefresh=${!!credentials.oauthRefreshToken}, hasOAuthAccess=${!!credentials.oauthAccessToken})`)
      const result = await fetcher.fetchModels(connection, credentials)
      newModels = result.models.length ? result.models : null
      source = result.source ?? 'live'
      serverDefault = result.serverDefault
      handlerLog.info(`Model refresh [${slug}]: fetched ${result.models.length} models from provider`)
    } catch (error) {
      handlerLog.warn(`Model refresh [${slug}]: provider fetch failed`)
    }

    // A bundled catalog is a fallback, not a newer provider result.
    if (source === 'bundled' && connection.models?.length) return { source: 'cached' }

    // Layer 2: Persisted connection.models (keep what we have)
    if (!newModels && connection.models && connection.models.length > 0) {
      handlerLog.warn(`Model refresh [${slug}]: keeping ${connection.models.length} stale persisted models (live fetch failed)`)
      return { source: 'cached' } // Nothing to update
    }

    // Layer 3: MODEL_REGISTRY hardcoded fallback
    if (!newModels) {
      const registryModels = getModelsForProviderType(providerType, connection.piAuthProvider)
      if (registryModels.length > 0) {
        newModels = registryModels
        source = 'bundled'
        handlerLog.info(`Model refresh [${slug}]: using ${newModels.length} models from MODEL_REGISTRY`)
      }
    }

    if (!newModels || newModels.length === 0) {
      handlerLog.warn(`Model refresh [${slug}]: no models available from any source`)
      return { source: 'unavailable' }
    }

    // A refresh started for an older connection or credential must not overwrite edits.
    const current = getLlmConnection(slug)
    if (!current || JSON.stringify(current) !== JSON.stringify(connection)) return { source: 'preserved' }
    if (fetchedCredentials) {
      const currentCredentials = await this.getCredentials(slug)
      if (JSON.stringify(currentCredentials) !== JSON.stringify(fetchedCredentials) ||
          JSON.stringify(getLlmConnection(slug)) !== JSON.stringify(connection)) return { source: 'preserved' }
    }

    // Preserve the user's default when it remains available.
    const currentDefault = connection.defaultModel
    const stillValid = currentDefault && newModels.some(m => m.id === currentDefault)
    const newDefault = stillValid
      ? currentDefault
      : serverDefault ?? newModels[0]?.id

    updateLlmConnection(slug, {
      models: newModels,
      ...(newDefault && !stillValid ? { defaultModel: newDefault } : {}),
    })
    return { source }
  }

  private async refreshNativeCodex(slug: string): Promise<ModelRefreshResult> {
    const connection = getLlmConnection(slug)
    const host = getNativeCodexHost()
    if (!connection || !host) return { source: connection?.models?.length ? 'cached' : 'unavailable' }
    let listed
    try {
      listed = await listNativeCodexModels(host)
    } catch (error) {
      handlerLog.warn(`Model refresh [${slug}]: Codex model list failed`)
      return { source: connection.models?.length ? 'cached' : 'unavailable' }
    }
    if (!listed.length) return { source: connection.models?.length ? 'cached' : 'unavailable' }
    if (JSON.stringify(getLlmConnection(slug)) !== JSON.stringify(connection)) return { source: 'preserved' }
    const auto = getModelById(NATIVE_CODEX_MODEL_ID)
    const models: ModelDefinition[] = [...(auto ? [auto] : []), ...listed.map(m => m.definition)]
    const stillValid = !!connection.defaultModel && models.some(m => m.id === connection.defaultModel)
    handlerLog.info(`Model refresh [${slug}]: Codex models: ${models.map(m => m.id).join(', ')}`)
    updateLlmConnection(slug, {
      models,
      ...(!stillValid && { defaultModel: NATIVE_CODEX_MODEL_ID }),
      ...(/read-only/i.test(connection.name) && { name: connection.name.replace(/,?\s*read-only/i, '') }),
    })
    return { source: 'live' }
  }

  /**
   * Start periodic refresh timers for all existing connections.
   * Also runs an immediate non-blocking fetch for each.
   * Call on app startup after IPC handlers are registered.
   */
  startAll(): void {
    const connections = getLlmConnections()

    for (const conn of connections) {
      if (conn.providerType === 'codex') {
        this.refreshConnection(conn.slug).catch(() => {
          handlerLog.warn(`Initial model refresh failed for ${conn.slug}`)
        })
        continue
      }
      if (isCompatProvider(conn.providerType)) continue

      const providerType = conn.providerType as FetchableProvider
      const fetcher = this.fetchers[providerType]
      if (!fetcher) continue

      // Immediate non-blocking fetch
      this.refreshConnection(conn.slug).catch(() => {
        handlerLog.warn(`Initial model refresh failed for ${conn.slug}`)
      })

      this.reconcileTimer(conn)
    }
  }

  /**
   * Stop all refresh timers. Call on app quit.
   */
  stopAll(): void {
    for (const [slug, timer] of this.timers) {
      clearInterval(timer)
      handlerLog.info(`Stopped model refresh timer for ${slug}`)
    }
    this.timers.clear()
    this.timerIntervals.clear()
  }

  /**
   * Trigger an immediate refresh for a specific connection.
   * Also starts a periodic timer if the fetcher supports it.
   * Called when: connection created, auth completed, user clicks refresh.
   */
  async refreshNow(slug: string): Promise<ModelRefreshResult> {
    const result = await this.refreshConnection(slug)

    // Ensure periodic timer is running
    const connection = getLlmConnection(slug)
    if (!connection) return result
    this.reconcileTimer(connection)
    return result
  }

  /**
   * Stop timer for a specific connection (e.g., when deleted).
   */
  stopConnection(slug: string): void {
    this.generations.set(slug, (this.generations.get(slug) ?? 0) + 1)
    this.piChoices.delete(slug)
    this.inFlight.delete(slug)
    const timer = this.timers.get(slug)
    if (timer) {
      clearInterval(timer)
      this.timers.delete(slug)
      this.timerIntervals.delete(slug)
    }
  }

  private startTimer(slug: string, intervalMs: number): void {
    // Don't create duplicate timers
    if (this.timers.has(slug)) return

    const timer = setInterval(async () => {
      try {
        await this.refreshConnection(slug)
      } catch {
        handlerLog.warn(`Periodic model refresh failed for ${slug}`)
      }
    }, intervalMs)

    this.timers.set(slug, timer)
    this.timerIntervals.set(slug, intervalMs)
  }
}

// ============================================================
// Singleton Instance
// ============================================================

let _service: ModelRefreshService | null = null

/**
 * Get the ModelRefreshService singleton.
 * Must be initialized with initModelRefreshService() before use.
 */
export function getModelRefreshService(): ModelRefreshService {
  if (!_service) {
    throw new Error('ModelRefreshService not initialized. Call initModelRefreshService() first.')
  }
  return _service
}

/**
 * Initialize the ModelRefreshService with a credential resolver.
 * Called once during app startup.
 */
export function initModelRefreshService(getCredentials: CredentialResolver): ModelRefreshService {
  _service = new ModelRefreshService(MODEL_FETCHERS, getCredentials)
  registerPiDiscoveredModelResolver(connection => {
    const current = getLlmConnection(connection.slug)
    if (!current || JSON.stringify([current.createdAt, current.providerType, current.authType, current.piAuthProvider, current.baseUrl, current.customEndpoint]) !==
        JSON.stringify([connection.createdAt, connection.providerType, connection.authType, connection.piAuthProvider, connection.baseUrl, connection.customEndpoint])) return undefined
    return _service?.getPiModelChoices(connection.slug)
  })
  return _service
}

export { setFetcherPlatform } from './runtime'
