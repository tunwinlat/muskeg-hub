import { RPC_CHANNELS, type LlmConnectionSetup, type LlmModelRefreshResult } from '@craft-agent/shared/protocol'
import { getLlmConnections, getLlmConnection, addLlmConnection, updateLlmConnection, deleteLlmConnection, getDefaultLlmConnection, setDefaultLlmConnection, touchLlmConnection, isCompatProvider, isAnthropicProvider, getDefaultModelsForConnection, getDefaultModelForConnection, type LlmConnection, type LlmConnectionWithStatus, toBedrockNativeId, deriveBedrockRegionPrefix } from '@craft-agent/shared/config'
import { getCredentialManager } from '@craft-agent/shared/credentials'
import { usesLegacyClaudeOAuthSlot } from '@craft-agent/shared/auth'
import { setSetupDeferred } from '@craft-agent/shared/config/storage'
import {
  resolveSetupTestConnectionHint,
  testBackendConnection,
  validateStoredBackendConnection,
  validateNativeCodexConnection,
} from '@craft-agent/shared/agent/backend'
import { getModelRefreshService } from '@craft-agent/server-core/model-fetchers'
import type { ModelDefinition } from '@craft-agent/shared/config/models'
import { parseTestConnectionError, createBuiltInConnection, validateModelList, piAuthProviderDisplayName, validateSetupTestInput, setupTestRequiresApiKey, resolveCustomEndpointSetup, resolveSetupTestApiKey, maskApiKey, isMaskedApiKey, storeSetupOAuthToken, deleteConnectionCredentials, releaseLegacyClaudeSlot } from '@craft-agent/server-core/domain'
import { getWorkspaceOrThrow, buildBackendHostRuntimeContext } from '@craft-agent/server-core/handlers'
import { pushTyped, type RequestContext, type RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { randomUUID } from 'node:crypto'
import { CLIENT_OPEN_EXTERNAL } from '@craft-agent/server-core/transport'
import { loadStoredConfig, saveConfig, MediaApiSchema } from '@craft-agent/shared/config'
import { discoverMediaModels, invalidateMediaToolCaches, mediaApiFor, mediaPathOverrideError, MEDIA_ROLES, type MediaApiConfig, type MediaModelDefinition } from '@craft-agent/shared/media'
import { NATIVE_CODEX_CONNECTION_SLUG, prepareNativeCodexConnection } from '../../domain/native-codex-connection'
import { nativeSetup, nativeSetupRuntime, supportsRemoteAntigravityLogin, type NativeAccountAction, type NativeProvider, type NativeSetupOptions, type NativeStatus } from '@craft-agent/shared/agent/native'
import { createNativeSetupHandler } from './native-agent-setup'
import { bindLocalNativeWorkspace } from '../../domain/native-workspace-authority'
import { beginNativeAccountMutation, nativeAccountBusy, nativeAccountRevision } from '../../domain/native-account-revision'
import { prepareWindowsDirectRuntime, windowsDirectProviderReport,
  type PreparedWindowsDirectRuntime, type WindowsDirectRuntimeGrant } from '@craft-agent/shared/agent/windows-direct'
import { readWindowsDirectApproval, isWindowsDirectApprovalIdentityCurrent, isWindowsDirectTrustCurrent } from '@craft-agent/shared/agent/windows-direct-trust'
import { getNativeCodexHost, listNativeCodexModels, tryBeginWindowsDirectCodexAccountOperation,
  endWindowsDirectCodexAccountOperation } from '@craft-agent/shared/agent/codex'
import {
  cancelNativeCodexSignIn, getCachedNativeCodexAccountStatus, getNativeCodexAccountStatus, signInNativeCodex, signOutNativeCodex,
  type NativeCodexAccountStatus,
} from '../../services/native-codex-account'

/** Shown when the Native Codex runtime is ready but no ChatGPT account is signed in. */
export const NATIVE_CODEX_SIGNED_OUT_ERROR = 'Not signed in to ChatGPT. Sign in again to use Codex.'

function isNativeHostProvider(provider: unknown): provider is NativeProvider {
  return provider === 'antigravity' || provider === 'muse'
}

/**
 * Native Codex connection status: local readiness first (routing, runtime), then the runtime's own
 * account (ChatGPT sign-in). `fresh` reads the account now instead of from the short-lived cache.
 */
async function nativeCodexConnectionStatus(
  connection: LlmConnection,
  options: { fresh?: boolean } = {},
): Promise<{ success: boolean; error?: string }> {
  const ready = validateNativeCodexConnection(connection)
  if (!ready.success) return { success: false, error: ready.error }
  const status: NativeCodexAccountStatus = options.fresh
    ? await getNativeCodexAccountStatus()
    : await getCachedNativeCodexAccountStatus()
  if (!status.available) return { success: false, error: 'The Codex runtime is not available on this server.' }
  if (!status.signedIn) {
    return { success: false, error: status.error ? `Could not read the ChatGPT sign-in: ${status.error}` : NATIVE_CODEX_SIGNED_OUT_ERROR }
  }
  return { success: true }
}

// Local OAuth state
let copilotOAuthAbort: AbortController | null = null

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.nativeAgent.SETUP,
  RPC_CHANNELS.llmConnections.LIST,
  RPC_CHANNELS.llmConnections.LIST_WITH_STATUS,
  RPC_CHANNELS.llmConnections.GET,
  RPC_CHANNELS.llmConnections.GET_API_KEY,
  RPC_CHANNELS.llmConnections.SAVE,
  RPC_CHANNELS.llmConnections.DELETE,
  RPC_CHANNELS.llmConnections.TEST,
  RPC_CHANNELS.llmConnections.SET_DEFAULT,
  RPC_CHANNELS.llmConnections.SET_WORKSPACE_DEFAULT,
  RPC_CHANNELS.llmConnections.REFRESH_MODELS,
  RPC_CHANNELS.llmConnections.SET_MEDIA,
  RPC_CHANNELS.llmConnections.DISCOVER_MEDIA,
  RPC_CHANNELS.llmConnections.GET_DEFAULT_MEDIA,
  RPC_CHANNELS.llmConnections.SET_DEFAULT_MEDIA,
  RPC_CHANNELS.chatgpt.START_OAUTH,
  RPC_CHANNELS.chatgpt.COMPLETE_OAUTH,
  RPC_CHANNELS.chatgpt.CANCEL_OAUTH,
  RPC_CHANNELS.chatgpt.GET_AUTH_STATUS,
  RPC_CHANNELS.chatgpt.LOGOUT,
  RPC_CHANNELS.copilot.START_OAUTH,
  RPC_CHANNELS.codex.START_OAUTH,
  RPC_CHANNELS.codex.CANCEL_OAUTH,
  RPC_CHANNELS.codex.LOGOUT,
  RPC_CHANNELS.copilot.CANCEL_OAUTH,
  RPC_CHANNELS.copilot.GET_AUTH_STATUS,
  RPC_CHANNELS.copilot.LOGOUT,
  RPC_CHANNELS.settings.SETUP_LLM_CONNECTION,
  RPC_CHANNELS.settings.TEST_LLM_CONNECTION_SETUP,
  RPC_CHANNELS.pi.GET_API_KEY_PROVIDERS,
  RPC_CHANNELS.pi.GET_PROVIDER_BASE_URL,
  RPC_CHANNELS.pi.GET_PROVIDER_MODELS,
] as const


/** `MediaApiSchema` without unknown keys (stored configs keep the lenient schema). */
const StrictMediaApiSchema = MediaApiSchema.extend({ paths: MediaApiSchema.shape.paths.unwrap().strict().optional() }).strict()

/** Select one Windows setup lane; a failed direct preflight must never invoke the isolated lane. */
export async function selectWindowsSetupLane<T>(execution: 'direct' | 'isolated' | undefined,
  isCurrent: () => boolean, directAvailable: () => Promise<boolean>,
  run: (lane: 'direct' | 'isolated') => Promise<T>, unsupported: T): Promise<T> {
  if (!isCurrent()) return unsupported
  if (execution === 'direct' && (!(await directAvailable()) || !isCurrent())) return unsupported
  const result = await run(execution === 'direct' ? 'direct' : 'isolated')
  return isCurrent() ? result : unsupported
}

/**
 * Validate a connection's `mediaApi` (#31): the schema (known style, known keys, string paths),
 * and path overrides, which receive the API key: relative, or an absolute URL on exactly the base
 * URL's origin (no `//`, `\\` or `@`). Returns the parsed value or an error message. Only new
 * settings are checked here; stored configs still load, and `call()` re-checks at request time.
 */
export function parseMediaApi(value: unknown, baseUrl: string | undefined): { mediaApi?: MediaApiConfig; error?: string } {
  if (value === undefined || value === null) return {}
  const parsed = StrictMediaApiSchema.safeParse(value)
  if (!parsed.success) {
    const detail = parsed.error.issues.map(issue => `${['mediaApi', ...issue.path].join('.')}: ${issue.message}`).join('; ')
    return { error: `Invalid media API settings: ${detail}` }
  }
  for (const [key, path] of Object.entries(parsed.data.paths ?? {})) {
    const error = path ? mediaPathOverrideError(key, path, baseUrl) : undefined
    if (error) return { error }
  }
  return { mediaApi: parsed.data }
}

export function registerLlmConnectionsHandlers(server: RpcServer, deps: HandlerDeps): void {
  const { sessionManager } = deps
  const windowsProviderHost = process.platform === 'win32'
  const setupOwner = (clientId: string, workspaceId: string) => JSON.stringify([clientId, workspaceId])
  const localNativeSetupConnection = (ctx: RequestContext, workspaceId: string) =>
    !ctx.authenticatedByCookie && ctx.webContentsId !== null &&
    deps.ownsLocalNativeSetupConnection?.(ctx.webContentsId, ctx.clientId, workspaceId) === true
  const windowsNativeScope = (ctx: RequestContext) => bindLocalNativeWorkspace(ctx, localNativeSetupConnection)
  let windowsCodexLogin: { clientId: string; attachmentId: string; signal: AbortSignal; cancel: AbortController } | undefined
  const nativeSetupForRequest = async (ctx: RequestContext, provider: NativeProvider, action: NativeAccountAction,
    owner: string, options?: NativeSetupOptions, execution?: 'direct' | 'isolated'): Promise<NativeStatus> => {
    if (!windowsProviderHost) {
      if (execution === 'direct') return { state: 'unsupported' }
      return options ? nativeSetup(provider, action, owner, options) : nativeSetup(provider, action, owner)
    }
    const authority = windowsNativeScope(ctx)
    if (!authority) return { state: 'unsupported' }
    if (action === 'login' && nativeAccountBusy(provider)) return { state: 'error' }
    let accountRevision = nativeAccountRevision(provider)
    const currentAuthority = () => authority.isCurrent() && nativeAccountRevision(provider) === accountRevision
    const attachedOwner = JSON.stringify([ctx.clientId, authority.workspaceId, authority.attachmentId, authority.registrationEpoch])
    let approved: ReturnType<typeof readWindowsDirectApproval>
    let approvalIdentity: string | undefined
    return selectWindowsSetupLane<NativeStatus>(execution, currentAuthority,
      async () => {
        const report = await windowsDirectProviderReport(provider)
        approved = readWindowsDirectApproval(provider)
        approvalIdentity = report.availability === 'limited' ? report.providerIdentity : undefined
        return !!approved && !!approvalIdentity && approvalIdentity === `${provider}:${approved.approvalId}` &&
          isWindowsDirectApprovalIdentityCurrent(provider, approvalIdentity) && isWindowsDirectTrustCurrent(provider, approved)
      },
      async lane => {
        const windowsDirect: WindowsDirectRuntimeGrant | undefined = lane === 'direct'
          ? Object.freeze({ ...authority, provider, operation: action === 'status' ? 'status' : 'login', privacy: 'public',
            approvalIdentity, isCurrent: () => currentAuthority() && !!approved &&
              approvalIdentity === `${provider}:${approved.approvalId}` && isWindowsDirectApprovalIdentityCurrent(provider, approvalIdentity) &&
              isWindowsDirectTrustCurrent(provider, approved) })
          : undefined
        const selectedAuthority = windowsDirect
          ? Object.freeze({ ...authority, isCurrent: windowsDirect.isCurrent, windowsDirect }) : Object.freeze({ ...authority, isCurrent: currentAuthority })
        const status = await nativeSetup(provider, action, attachedOwner, options, selectedAuthority,
          action === 'login' ? { onWindowsNativeLoginAccepted: accepted => {
            beginNativeAccountMutation(accepted)
            accountRevision = nativeAccountRevision(accepted)
          } } : undefined)
        return selectedAuthority.isCurrent() ? status : { state: 'unsupported' }
      }, { state: 'unsupported' })
  }
  const authorizedNativeSetupWorkspace = (ctx: RequestContext, workspaceId: string) => {
    // Headless RPC authentication grants workspace access. Host mutation also
    // needs the operator to designate the management workspace.
    const managementWorkspace = process.env.CRAFT_NATIVE_AGENT_MANAGEMENT_WORKSPACE ??
      process.env.MUSKEG_NATIVE_AGENT_MANAGEMENT_WORKSPACE
    return localNativeSetupConnection(ctx, workspaceId) || managementWorkspace === workspaceId
  }
  server.handle(RPC_CHANNELS.nativeAgent.SETUP, createNativeSetupHandler({
    workspaceExists: id => {
      try { return getWorkspaceOrThrow(id).id === id } catch { return false }
    },
    runtime: (provider, action, ctx, owner) => nativeSetupRuntime(provider, action,
      setupOwner(owner.clientId, owner.workspaceId), authorizedNativeSetupWorkspace(ctx, owner.workspaceId)),
    canAccessAccount: (ctx, owner) => !windowsProviderHost ||
      (!!ctx.workspaceAttachment && !ctx.workspaceAttachment.signal.aborted && localNativeSetupConnection(ctx, owner.workspaceId)),
    canLogin: (provider, ctx, owner) => provider === 'antigravity'
      ? localNativeSetupConnection(ctx, owner.workspaceId)
      : authorizedNativeSetupWorkspace(ctx, owner.workspaceId),
    remoteAntigravity: (ctx, owner) => !windowsProviderHost && ctx.tlsOrLoopback === true && !localNativeSetupConnection(ctx, owner.workspaceId) &&
      authorizedNativeSetupWorkspace(ctx, owner.workspaceId) && supportsRemoteAntigravityLogin(),
    setup: (provider, action, owner, options, ctx, execution) =>
      nativeSetupForRequest(ctx, provider, action, setupOwner(owner.clientId, owner.workspaceId), options, execution),
  }))

  // The RPC can ship separately from the discovery service. Older service
  // implementations refresh stored models but cannot confirm a source or list choices.
  const modelRefreshService = (): {
    refreshNow(slug: string): Promise<void | { source: NonNullable<LlmModelRefreshResult['source']> }>
    getPiModelChoices?(slug: string): ModelDefinition[] | undefined
  } => getModelRefreshService()

  // Fire-and-forget model-list refresh after a credential change (setup, re-auth,
  // validation). Re-auth can switch to an account with different model
  // entitlements, so the cached list from the previous account must be replaced
  // (#820). Never throws into the caller — a failed refresh must not fail the
  // credential flow that triggered it.
  const refreshModelsInBackground = (slug: string, context: string) => {
    try {
      getModelRefreshService().refreshNow(slug).catch(err => {
        deps.platform.logger?.warn(`Model refresh after ${context} failed for ${slug}: ${err instanceof Error ? err.message : err}`)
      })
    } catch (err) {
      deps.platform.logger?.warn(`Model refresh service unavailable after ${context} for ${slug}: ${err instanceof Error ? err.message : err}`)
    }
  }

  // Unified handler for LLM connection setup
  server.handle(RPC_CHANNELS.settings.SETUP_LLM_CONNECTION, async (_ctx, setup: LlmConnectionSetup): Promise<{ success: boolean; error?: string }> => {
    try {
      const manager = getCredentialManager()

      // Ensure connection exists in config
      let connection = getLlmConnection(setup.slug)
      let isNewConnection = false
      if (isNativeHostProvider(connection?.providerType)) {
        return { success: false, error: 'Native agent setup is managed by the workspace host.' }
      }
      if (connection?.providerType === 'codex') {
        return { success: false, error: 'Native Codex setup is managed by the host.' }
      }
      if (!connection) {
        // Reauth guard: if updateOnly is set, the connection must already exist.
        // Clean up any orphaned credentials from a preceding OAuth flow.
        if (setup.updateOnly) {
          await manager.deleteLlmCredentials(setup.slug).catch(() => {})
          deps.platform.logger?.warn(`[SETUP_LLM_CONNECTION] updateOnly rejected for missing slug: ${setup.slug}`)
          return { success: false, error: 'Connection not found. Cannot re-authenticate a non-existent connection.' }
        }
        // Create connection with appropriate defaults based on slug
        connection = createBuiltInConnection(setup.slug, setup.baseUrl)
        isNewConnection = true
      }

      const updates: Partial<LlmConnection> = {}
      const hasConfiguredBaseUrl = !!setup.baseUrl?.trim()
      if (setup.baseUrl !== undefined) {
        updates.baseUrl = setup.baseUrl?.trim() || undefined

        // Only mutate providerType for API key connections (not OAuth connections)
        if (isAnthropicProvider(connection.providerType) && connection.authType !== 'oauth') {
          if (hasConfiguredBaseUrl) {
            updates.providerType = 'pi_compat'
            updates.authType = 'api_key_with_endpoint'
            updates.customEndpoint = { api: 'anthropic-messages' }
          } else {
            updates.providerType = 'anthropic'
            updates.authType = 'api_key'
            updates.models = getDefaultModelsForConnection('anthropic')
            updates.defaultModel = getDefaultModelForConnection('anthropic')
          }
        }

        // Pi API key flow: store baseUrl on the connection (Pi SDK doesn't use it yet,
        // but it's persisted for future backend support)

      }

      if (setup.defaultModel !== undefined) {
        updates.defaultModel = setup.defaultModel ?? undefined
      }
      if (setup.models !== undefined) {
        updates.models = setup.models ?? undefined
      }
      if (setup.modelSelectionMode !== undefined) {
        updates.modelSelectionMode = setup.modelSelectionMode
      }
      // Marker of the Best/Balanced/Fast dropdown list. Only an explicit `true` from that flow counts;
      // saving other models without it clears an older marker (updateLlmConnection).
      if (setup.tierList === true && setup.modelSelectionMode === 'userDefined3Tier' && setup.models?.length === 3) {
        updates.tierList = true
      }

      const customEndpoint = hasConfiguredBaseUrl ? setup.customEndpoint : undefined
      const isCustomEndpointCompat = !!customEndpoint
      if (customEndpoint) {
        updates.customEndpoint = customEndpoint
        updates.providerType = 'pi_compat'
        const branch = resolveCustomEndpointSetup({
          baseUrl: setup.baseUrl ?? undefined,
          credential: setup.credential ?? undefined,
          customEndpointApi: customEndpoint.api,
        })
        updates.authType = branch.authType
        if (branch.name !== undefined) updates.name = branch.name
        if (branch.piAuthProvider !== undefined) updates.piAuthProvider = branch.piAuthProvider

        // Brand-name override on first setup only (user-renamed connections aren't clobbered on re-save).
        if (isNewConnection && !updates.name && setup.baseUrl?.toLowerCase().includes('manifest.build')) {
          updates.name = 'Manifest'
        }
      } else if (setup.baseUrl !== undefined) {
        // Base URL was explicitly updated without custom protocol config.
        // Treat this as non-custom mode and clear stale custom endpoint metadata.
        // Only downgrade existing connections — new ones already have the correct
        // providerType from createBuiltInConnection().
        updates.customEndpoint = undefined
        if (connection.providerType === 'pi_compat' && connection.authType !== 'oauth' && !isNewConnection) {
          updates.providerType = 'pi'
          updates.authType = 'api_key'
        }
      }

      // Pi API key flow: set piAuthProvider from setup data (e.g. 'anthropic', 'google', 'openai').
      // Skip when custom endpoint protocol is driving routing.
      if (setup.piAuthProvider && !isCustomEndpointCompat) {
        updates.piAuthProvider = setup.piAuthProvider
        // Update connection name to show the actual provider (e.g. "Muskeg Hub Backend (Google AI Studio)")
        const providerName = piAuthProviderDisplayName(setup.piAuthProvider)
        if (providerName) {
          updates.name = `Muskeg Hub Backend (${providerName})`
        }
        // Only set default models when using standard Pi provider AND user didn't pick explicit models
        if (!hasConfiguredBaseUrl && !setup.models?.length) {
          const providerModels = getDefaultModelsForConnection('pi', setup.piAuthProvider)
          updates.models = providerModels
          // The setup test moves on from the provider's first model when the key can't use it
          // (TestLlmConnectionResult.model); the default it settled on stays when listed.
          const requestedDefault = setup.defaultModel
            ? (setup.defaultModel.startsWith('pi/') ? setup.defaultModel : `pi/${setup.defaultModel}`)
            : undefined
          updates.defaultModel = requestedDefault && providerModels.some(m => (typeof m === 'string' ? m : m.id) === requestedDefault)
            ? requestedDefault
            : getDefaultModelForConnection('pi', setup.piAuthProvider)
          updates.modelSelectionMode ??= 'automaticallySyncedFromProvider'
        }
      }

      // Pi+Bedrock auth method override — set authType for IAM or environment auth.
      // providerType stays 'pi' (Bedrock routes through Pi SDK).
      if (setup.bedrockAuthMethod) {
        updates.authType = setup.bedrockAuthMethod
      }

      // Resolved Anthropic OAuth identity (issue #838). Threaded through SETUP so
      // it persists on both the new-connection path (addLlmConnection) and the
      // re-auth path (updateLlmConnection) via the shared pendingConnection/updates
      // flow below. Fail-soft: only stamp when at least one identity block arrived.
      const oauthIdentity = setup.oauthIdentity
      if (oauthIdentity?.account || oauthIdentity?.organization) {
        // Set only fields that are actually present, so `updates` never carries an
        // explicit `undefined` (matches the guarded-assignment style used above and
        // keeps the update intent clean). Missing sub-fields are simply not touched;
        // on re-auth the storage allowlist then preserves any prior value.
        if (oauthIdentity.account?.uuid) updates.oauthAccountUuid = oauthIdentity.account.uuid
        if (oauthIdentity.account?.emailAddress) updates.oauthAccountEmail = oauthIdentity.account.emailAddress
        if (oauthIdentity.organization?.uuid) updates.oauthOrganizationUuid = oauthIdentity.organization.uuid
        if (oauthIdentity.organization?.name) updates.oauthOrganizationName = oauthIdentity.organization.name
        updates.oauthProfileVerifiedAt = Date.now()
      }

      const effectiveProviderType = updates.providerType ?? connection.providerType
      if (effectiveProviderType === 'pi') {
        const isBedrockPi = (updates.piAuthProvider ?? connection.piAuthProvider) === 'amazon-bedrock'
        // For Pi+Bedrock, normalize bare Anthropic IDs to Bedrock-native before adding pi/ prefix
        // so that resolvePiModel() can find them in the amazon-bedrock registry.
        // Use the configured AWS region to select the correct inference profile prefix (us/eu).
        const regionPrefix = isBedrockPi ? deriveBedrockRegionPrefix(setup.awsRegion) : undefined
        const toPiModelId = (id: string) => {
          const bare = id.startsWith('pi/') ? id.slice(3) : id
          const normalized = isBedrockPi ? toBedrockNativeId(bare, regionPrefix) : bare
          return `pi/${normalized}`
        }
        if (updates.models) {
          updates.models = updates.models.map(m => typeof m === 'string' ? toPiModelId(m) : { ...m, id: toPiModelId(m.id) })
        }
        if (updates.defaultModel) {
          updates.defaultModel = toPiModelId(updates.defaultModel)
        }
      }

      const pendingConnection: LlmConnection = {
        ...connection,
        ...updates,
      }

      if (pendingConnection.providerType === 'pi') {
        const modelIds = (pendingConnection.models ?? []).map(m => typeof m === 'string' ? m : m.id)
        deps.platform.logger?.info('Pi setup pending connection snapshot', {
          slug: pendingConnection.slug,
          piAuthProvider: pendingConnection.piAuthProvider,
          modelSelectionMode: pendingConnection.modelSelectionMode,
          defaultModel: pendingConnection.defaultModel,
          modelCount: modelIds.length,
          modelsFirst5: modelIds.slice(0, 5),
          setupModelCount: setup.models?.length,
          setupDefaultModel: setup.defaultModel,
        })
      }

      if (pendingConnection.providerType === 'pi' && pendingConnection.piAuthProvider && !pendingConnection.modelSelectionMode) {
        const inferredMode = setup.models?.length
          ? 'userDefined3Tier'
          : 'automaticallySyncedFromProvider'
        pendingConnection.modelSelectionMode = inferredMode
        updates.modelSelectionMode = inferredMode
      }

      if (updates.models && updates.models.length > 0) {
        const validation = validateModelList(updates.models, pendingConnection.defaultModel)
        if (!validation.valid) {
          return { success: false, error: validation.error }
        }
        if (validation.resolvedDefaultModel) {
          pendingConnection.defaultModel = validation.resolvedDefaultModel
          updates.defaultModel = validation.resolvedDefaultModel
        }
      }

      if (isCompatProvider(pendingConnection.providerType) && !pendingConnection.defaultModel) {
        return { success: false, error: 'Default model is required for compatible endpoints.' }
      }

      if (isNewConnection) {
        const added = addLlmConnection(pendingConnection)
        if (!added) {
          deps.platform.logger?.error(`Failed to persist LLM connection: ${setup.slug} (config may be inaccessible)`)
          return { success: false, error: 'Failed to save connection. Check server logs for details.' }
        }
        deps.platform.logger?.info(`Created LLM connection: ${setup.slug}`)
      } else if (Object.keys(updates).length > 0) {
        const updated = updateLlmConnection(setup.slug, updates)
        if (!updated) {
          deps.platform.logger?.error(`Failed to update LLM connection: ${setup.slug}`)
          return { success: false, error: 'Failed to update connection. Check server logs for details.' }
        }
        deps.platform.logger?.info(`Updated LLM connection settings: ${setup.slug}`)
      }

      // Store credential if provided (skip masked placeholders from GET_API_KEY)
      const isMasked = isMaskedApiKey(setup.credential)
      if (setup.credential && !isMasked) {
        const authType = pendingConnection.authType
        if (authType === 'oauth') {
          if (await storeSetupOAuthToken(manager, setup.slug, setup.credential)) {
            deps.platform.logger?.info('Saved OAuth access token to LLM connection')
          }
        } else {
          await manager.setLlmApiKey(setup.slug, setup.credential)
          deps.platform.logger?.info('Saved API key to LLM connection')
        }
      }

      // Pi+Bedrock IAM credentials — stored separately from API keys
      if (setup.iamCredentials) {
        await manager.setLlmIamCredentials(setup.slug, {
          ...setup.iamCredentials,
          region: setup.awsRegion,
        })
        deps.platform.logger?.info('Saved IAM credentials to LLM connection')
      }

      // Set as default only if no default exists yet (first connection)
      if (!getDefaultLlmConnection()) {
        setDefaultLlmConnection(setup.slug)
        deps.platform.logger?.info(`Set default LLM connection: ${setup.slug}`)
      }

      // Fetch available models before returning to the UI.
      // Always refresh for auto-synced connections (e.g. Copilot, Bedrock) — the static
      // catalog from setup is just a seed that needs replacing with live API data
      // filtered by the user's policy. For user-defined connections, only refresh
      // when no models were populated during setup.
      // Awaited so the model selector shows real available models immediately.
      const pendingModels = Array.isArray(pendingConnection.models) ? pendingConnection.models : []
      const isAutoSynced = pendingConnection.modelSelectionMode === 'automaticallySyncedFromProvider'
      if (!pendingModels.length || isAutoSynced) {
        try {
          await getModelRefreshService().refreshNow(setup.slug)
        } catch (err) {
          deps.platform.logger?.warn(`Model refresh after setup failed for ${setup.slug}: ${err instanceof Error ? err.message : err}`)
        }
      }

      // Reinitialize auth for the connection that was just created/updated,
      // not the global default (which may be a different connection).
      await sessionManager.reinitializeAuth(setup.slug)
      deps.platform.logger?.info('Reinitialized auth after LLM connection setup')

      // Clear "Setup later" flag now that user has configured a provider
      setSetupDeferred(false)

      return { success: true }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      deps.platform.logger?.error('Failed to setup LLM connection:', message)
      return { success: false, error: message }
    }
  })

  // Unified connection test — uses the agent factory to spawn a real agent subprocess
  // and validate credentials via runMiniCompletion(). Same code path as actual chat.
  server.handle(RPC_CHANNELS.settings.TEST_LLM_CONNECTION_SETUP, async (_ctx, params: import('@craft-agent/shared/protocol').TestLlmConnectionParams): Promise<import('@craft-agent/shared/protocol').TestLlmConnectionResult> => {
    const { provider, apiKey, baseUrl, model, piAuthProvider, customEndpoint, connectionSlug } = params
    const allowEmptyApiKey = !setupTestRequiresApiKey(baseUrl)

    // The edit form echoes the stored key back as the GET_API_KEY placeholder;
    // resolve it to the real credential instead of testing the bullets (OSS #1048).
    const keyResolution = await resolveSetupTestApiKey(
      { apiKey, connectionSlug, allowEmptyApiKey },
      (slug) => getCredentialManager().getLlmApiKey(slug),
    )
    if (!keyResolution.ok) {
      return { success: false, error: keyResolution.error }
    }
    if (keyResolution.source === 'stored') {
      deps.platform.logger?.info(`[testLlmConnectionSetup] Using the stored API key of ${connectionSlug}`)
    }
    const trimmedKey = keyResolution.apiKey

    const setupValidation = validateSetupTestInput({ provider, baseUrl, piAuthProvider })
    if (!setupValidation.valid) {
      return { success: false, error: setupValidation.error }
    }

    const hint = resolveSetupTestConnectionHint({ provider, baseUrl, piAuthProvider, customEndpoint })
    deps.platform.logger?.info(`[testLlmConnectionSetup] Testing: provider=${provider}${piAuthProvider ? ` piAuth=${piAuthProvider}` : ''}${baseUrl ? ` baseUrl=${baseUrl}` : ''} hasCustomEndpoint=${!!customEndpoint} hintProvider=${hint.providerType}`)

    const startedAt = Date.now()
    const testModel = model || getDefaultModelForConnection(provider, piAuthProvider)
    try {
      deps.platform.logger?.info(`[testLlmConnectionSetup] Resolved model: ${testModel}`)
      const result = await testBackendConnection({
        provider,
        apiKey: trimmedKey,
        allowEmptyApiKey,
        model: testModel,
        // No model from the user: the provider's default is ours to replace when the key
        // can't use it (craft-agents-oss#1191).
        allowModelFallback: !model,
        baseUrl,
        timeoutMs: 45000,
        hostRuntime: buildBackendHostRuntimeContext(deps.platform),
        connection: hint,
      })
      const elapsed = Date.now() - startedAt

      if (!result.success) {
        deps.platform.logger?.info(`[testLlmConnectionSetup] Elapsed: ${elapsed}ms, success=false`)
        deps.platform.logger?.info(`[testLlmConnectionSetup] Raw error: ${(result.error || '').slice(0, 1000)}`)
        return { success: false, error: parseTestConnectionError(result.error || 'Unknown error', { model: result.model ?? testModel }) }
      }
      deps.platform.logger?.info(`[testLlmConnectionSetup] Elapsed: ${elapsed}ms, success=true${result.model ? ` model=${result.model}` : ''}`)
      return result.model && result.model !== testModel
        ? { success: true, model: result.model }
        : { success: true }
    } catch (error) {
      const elapsed = Date.now() - startedAt
      const msg = error instanceof Error ? error.message : String(error)
      deps.platform.logger?.info(`[testLlmConnectionSetup] Elapsed: ${elapsed}ms, threw: ${msg.slice(0, 1000)}`)
      return { success: false, error: parseTestConnectionError(msg, { model: testModel }) }
    }
  })

  // ============================================================
  // Pi Provider Discovery (main process only — Pi SDK can't run in renderer)
  // ============================================================

  server.handle(RPC_CHANNELS.pi.GET_API_KEY_PROVIDERS, async () => {
    const { getPiApiKeyProviders } = await import('@craft-agent/shared/config')
    return getPiApiKeyProviders()
  })

  server.handle(RPC_CHANNELS.pi.GET_PROVIDER_BASE_URL, async (_ctx, provider: string) => {
    const { getPiProviderBaseUrl } = await import('@craft-agent/shared/config')
    return getPiProviderBaseUrl(provider)
  })

  server.handle(RPC_CHANNELS.pi.GET_PROVIDER_MODELS, async (_ctx, provider: string, connectionSlug?: string) => {
    const { getModels } = await import('@earendil-works/pi-ai/compat')
    try {
      const normalizeId = (id: string) => id.startsWith('pi/') ? id : `pi/${id}`
      const bundled = getModels(provider as Parameters<typeof getModels>[0]).map(m => ({
        id: normalizeId(m.id),
        name: m.name,
        costInput: m.cost.input,
        costOutput: m.cost.output,
        contextWindow: m.contextWindow,
        reasoning: m.reasoning,
      }))
      const connection = typeof connectionSlug === 'string' ? getLlmConnection(connectionSlug) : undefined
      const choices = connection?.providerType === 'pi' && connection.piAuthProvider === provider
        ? modelRefreshService().getPiModelChoices?.(connection.slug)
        : undefined
      const bundledById = new Map(bundled.map(model => [model.id, model]))
      const models = choices?.length ? choices.map(model => {
        const id = normalizeId(model.id)
        const sdkModel = bundledById.get(id)
        return {
          id,
          name: model.name,
          costInput: sdkModel?.costInput ?? 0,
          costOutput: sdkModel?.costOutput ?? 0,
          contextWindow: model.contextWindow,
          reasoning: model.supportsThinking ?? sdkModel?.reasoning ?? false,
        }
      }) : bundled
      models.sort((a, b) => b.costOutput - a.costOutput || b.costInput - a.costInput)
      return { models, totalCount: models.length }
    } catch {
      return { models: [], totalCount: 0 }
    }
  })

  // ============================================================
  // LLM Connections (provider configurations)
  // ============================================================

  // List all LLM connections (includes built-in and custom)
  server.handle(RPC_CHANNELS.llmConnections.LIST, async (): Promise<LlmConnection[]> => {
    return getLlmConnections()
  })

  // List all LLM connections with authentication status
  server.handle(RPC_CHANNELS.llmConnections.LIST_WITH_STATUS, async (ctx): Promise<LlmConnectionWithStatus[]> => {
    const connections = getLlmConnections()
    const credentialManager = getCredentialManager()
    const defaultSlug = getDefaultLlmConnection()

    return Promise.all(connections.map(async (conn): Promise<LlmConnectionWithStatus> => {
      if (isNativeHostProvider(conn.providerType)) {
        const result = await nativeSetupForRequest(ctx, conn.providerType, 'status', 'connection-list')
        return { ...conn, isAuthenticated: result.state === 'connected', isDefault: conn.slug === defaultSlug }
      }
      if (conn.providerType === 'codex') {
        // The runtime keeps its own account (not the Craft vault): readiness plus its sign-in status.
        const { success, error } = await nativeCodexConnectionStatus(conn)
        return { ...conn, isAuthenticated: success, authError: error, isDefault: conn.slug === defaultSlug }
      }
      // Check if credentials exist for this connection
      const hasCredentials = await credentialManager.hasLlmCredentials(conn.slug, conn.authType)
      return {
        ...conn,
        isAuthenticated: conn.authType === 'none' || hasCredentials,
        isDefault: conn.slug === defaultSlug,
      }
    }))
  })

  // Get a specific LLM connection by slug
  server.handle(RPC_CHANNELS.llmConnections.GET, async (_ctx, slug: string): Promise<LlmConnection | null> => {
    return getLlmConnection(slug)
  })

  // Get stored API key for an LLM connection (masked — for edit form display only)
  server.handle(RPC_CHANNELS.llmConnections.GET_API_KEY, async (_ctx, slug: string): Promise<string | null> => {
    const provider = getLlmConnection(slug)?.providerType
    if (provider === 'codex' || isNativeHostProvider(provider)) return null
    const manager = getCredentialManager()
    const key = await manager.getLlmApiKey(slug)
    if (!key) return null
    // Provider prefix + mask + last four; the test handler resolves this back by slug
    return maskApiKey(key)
  })

  // Save (create or update) an LLM connection
  // If connection.slug exists and is found, updates it; otherwise creates new
  server.handle(RPC_CHANNELS.llmConnections.SAVE, async (ctx, connection: LlmConnection): Promise<{ success: boolean; error?: string }> => {
    try {
      // Check if this is an update or create
      const existing = getLlmConnection(connection.slug)
      if (isNativeHostProvider(connection.providerType)) {
        const windowsAuthority = windowsProviderHost ? windowsNativeScope(ctx) : undefined
        if (!ctx.workspaceId || getWorkspaceOrThrow(ctx.workspaceId).id !== ctx.workspaceId ||
          (windowsProviderHost && !windowsAuthority) ||
          connection.authType !== 'none' || connection.baseUrl !== undefined ||
          connection.customEndpoint !== undefined || connection.piAuthProvider !== undefined ||
          (existing && existing.providerType !== connection.providerType)) {
          return { success: false, error: 'Invalid native agent connection.' }
        }
        const modelIds = (models: LlmConnection['models']) => models?.map(model => typeof model === 'string' ? model : model.id) ?? []
        const selected = modelIds(connection.models)
        if (!existing || existing.defaultModel !== connection.defaultModel ||
          JSON.stringify(selected) !== JSON.stringify(modelIds(existing.models))) {
          const status = await nativeSetupForRequest(ctx, connection.providerType, 'status', setupOwner(ctx.clientId, ctx.workspaceId))
          const available = new Set(status.models?.map(model => model.id))
          if (status.state !== 'connected' || !connection.defaultModel || !selected.includes(connection.defaultModel) ||
            selected.some(model => !available.has(model)) || (windowsAuthority && !windowsAuthority.isCurrent())) {
            return { success: false, error: 'Verify the native account and select an available model.' }
          }
        }
      } else if (isNativeHostProvider(existing?.providerType)) {
        return { success: false, error: 'A native agent connection cannot change providers.' }
      }
      if (existing) {
        // Update existing connection (can't change slug). Media models and their API change only through
        // SET_MEDIA: a client with a stale connection cache resends the whole object, and must not write
        // old values back (#42 L3).
        const { slug: _slug, mediaModels: _mediaModels, mediaApi: _mediaApi, ...updates } = connection
        const success = updateLlmConnection(connection.slug, updates)
        if (!success) {
          return { success: false, error: 'Failed to update connection' }
        }
      } else {
        // Create new connection (media settings come later, through SET_MEDIA)
        const { mediaModels: _mediaModels, mediaApi: _mediaApi, ...fresh } = connection
        const success = addLlmConnection(fresh)
        if (!success) {
          return { success: false, error: 'Connection with this slug already exists' }
        }
      }
      deps.platform.logger?.info(`LLM connection saved: ${connection.slug}`)
      // Push runtime updates (e.g. supportsImages toggle) to live sessions on
      // this connection. Detached so SAVE doesn't block on the per-session
      // 15s `update_runtime_config` timeout when subprocesses are slow or
      // wedged. SessionManager serializes the refresh with the next send via
      // its per-session mutex, and the lazy `getOrCreateAgent` refresh remains
      // the correctness backstop if the detached push fails.
      sessionManager.refreshConnectionRuntime(connection.slug).catch(error => {
        deps.platform.logger?.warn(
          `Detached runtime push failed for ${connection.slug}: ${error instanceof Error ? error.message : error}`,
        )
      })
      // Reinitialize auth if the saved connection is the current default
      // (updates env vars and summarization model override)
      const defaultSlug = getDefaultLlmConnection()
      if (defaultSlug === connection.slug) {
        await sessionManager.reinitializeAuth()
      }
      return { success: true }
    } catch (error) {
      deps.platform.logger?.error('Failed to save LLM connection:', error)
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' }
    }
  })

  // Delete an LLM connection (at least one connection must remain)
  server.handle(RPC_CHANNELS.llmConnections.DELETE, async (ctx, slug: string): Promise<{ success: boolean; error?: string }> => {
    try {
      const connection = getLlmConnection(slug)
      if (!connection) {
        return { success: false, error: 'Connection not found' }
      }
      if (isNativeHostProvider(connection.providerType)) {
        if (!ctx.workspaceId || getWorkspaceOrThrow(ctx.workspaceId).id !== ctx.workspaceId) {
          return { success: false, error: 'An attached workspace is required.' }
        }
        if (!authorizedNativeSetupWorkspace(ctx, ctx.workspaceId)) {
          return { success: false, error: 'This workspace cannot manage native agent connections.' }
        }
      }
      const wasDefault = getDefaultLlmConnection() === slug
      // deleteLlmConnection handles the "at least one must remain" check
      const success = deleteLlmConnection(slug)
      if (success) {
        // Stop any periodic model refresh timer for this connection
        getModelRefreshService().stopConnection(slug)
        // Also delete associated credentials
        await deleteConnectionCredentials(getCredentialManager(), connection, wasDefault)
        deps.platform.logger?.info(`LLM connection deleted: ${slug}`)
      }
      return { success }
    } catch (error) {
      deps.platform.logger?.error('Failed to delete LLM connection:', error)
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' }
    }
  })

  // Test an LLM connection (validate credentials and connectivity with actual API call)
  server.handle(RPC_CHANNELS.llmConnections.TEST, async (ctx, slug: string, execution?: unknown): Promise<{ success: boolean; error?: string }> => {
    try {
      const provider = getLlmConnection(slug)?.providerType
      if (execution !== undefined) {
        if (execution !== 'windows-direct' || !windowsProviderHost || provider !== 'codex') {
          return { success: false, error: 'Direct Codex validation is unavailable.' }
        }
        const authority = windowsNativeScope(ctx)
        if (!authority) return { success: false, error: 'Direct Codex validation requires the local Desktop workspace.' }
        const operation = tryBeginWindowsDirectCodexAccountOperation()
        if (!operation) return { success: false, error: 'The Windows Codex account or a direct turn is active.' }
        let direct: PreparedWindowsDirectRuntime | undefined
        try {
          const revision = nativeAccountRevision('codex')
          const report = await windowsDirectProviderReport('codex')
          const approved = readWindowsDirectApproval('codex')
          const approvalIdentity = report.availability === 'limited' ? report.providerIdentity : undefined
          if (!authority.isCurrent() || !approved || !approvalIdentity || approvalIdentity !== `codex:${approved.approvalId}` ||
              nativeAccountRevision('codex') !== revision || !isWindowsDirectApprovalIdentityCurrent('codex', approvalIdentity) ||
              !isWindowsDirectTrustCurrent('codex', approved)) throw new Error('Windows Codex approval is unavailable.')
          direct = await prepareWindowsDirectRuntime(Object.freeze({
            ...authority, provider: 'codex', operation: 'account', privacy: 'public', approvalIdentity,
            isCurrent: () => authority.isCurrent() && nativeAccountRevision('codex') === revision &&
              isWindowsDirectApprovalIdentityCurrent('codex', approvalIdentity) && isWindowsDirectTrustCurrent('codex', approved),
          }), 'codex', 'account')
          const status = await getNativeCodexAccountStatus({ windowsDirect: direct, accountOperation: operation })
          if (!direct.isCurrent()) throw new Error('The Windows Codex account authority expired.')
          return status.available && status.signedIn ? { success: true }
            : { success: false, error: 'Check the local Codex sign-in and provider approval.' }
        } finally {
          try { await direct?.dispose() } finally { endWindowsDirectCodexAccountOperation(operation) }
        }
      }
      if (isNativeHostProvider(provider)) {
        const status = await nativeSetupForRequest(ctx, provider, 'status', setupOwner(ctx.clientId, ctx.workspaceId ?? ''))
        return status.state === 'connected'
          ? { success: true }
          : { success: false, error: 'Check the native agent sign-in and requirements on the workspace host.' }
      }
      const result = await validateStoredBackendConnection({
        slug,
        hostRuntime: buildBackendHostRuntimeContext(deps.platform),
      })
      if (result.success) {
        // Native Codex validation above is readiness only; also require a ChatGPT sign-in.
        const connection = getLlmConnection(slug)
        if (connection?.providerType === 'codex') {
          const account = await nativeCodexConnectionStatus(connection, { fresh: true })
          if (!account.success) return { success: false, error: account.error }
        }
      }

      if (!result.success) {
        return { success: false, error: result.error }
      }

      touchLlmConnection(slug)

      if (result.shouldRefreshModels) {
        refreshModelsInBackground(slug, 'validation')
      }

      deps.platform.logger?.info(`LLM connection validated: ${slug}`)
      return { success: true }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      deps.platform.logger?.info(`[LLM_CONNECTION_TEST] Error for ${slug}: ${msg.slice(0, 500)}`)
      const { parseValidationError } = await import('@craft-agent/shared/config')
      return { success: false, error: parseValidationError(msg) }
    }
  })

  // Set global default LLM connection
  server.handle(RPC_CHANNELS.llmConnections.SET_DEFAULT, async (_ctx, slug: string): Promise<{ success: boolean; error?: string }> => {
    try {
      const manager = getCredentialManager()
      const previousSlug = getDefaultLlmConnection()
      const previous = previousSlug ? getLlmConnection(previousSlug) : null
      const previousUsedSlot = previous ? await usesLegacyClaudeOAuthSlot(manager, previous.slug) : false
      const success = setDefaultLlmConnection(slug)
      if (success) {
        await releaseLegacyClaudeSlot(manager, previous, previousUsedSlot, slug)
        deps.platform.logger?.info(`Global default LLM connection set to: ${slug}`)
        // Reinitialize auth so env vars and summarization model override match the new default
        await sessionManager.reinitializeAuth()
      }
      return { success, error: success ? undefined : 'Connection not found' }
    } catch (error) {
      deps.platform.logger?.error('Failed to set default LLM connection:', error)
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' }
    }
  })

  // Set workspace default LLM connection
  server.handle(RPC_CHANNELS.llmConnections.SET_WORKSPACE_DEFAULT, async (_ctx, workspaceId: string, slug: string | null): Promise<{ success: boolean; error?: string }> => {
    try {
      const workspace = getWorkspaceOrThrow(workspaceId)

      // Validate connection exists if setting (not clearing)
      if (slug) {
        const connection = getLlmConnection(slug)
        if (!connection) {
          return { success: false, error: 'Connection not found' }
        }
      }

      const { loadWorkspaceConfig, saveWorkspaceConfig } = await import('@craft-agent/shared/workspaces')
      const config = loadWorkspaceConfig(workspace.rootPath)
      if (!config) {
        return { success: false, error: 'Failed to load workspace config' }
      }

      // Update workspace defaults
      config.defaults = config.defaults || {}
      if (slug) {
        config.defaults.defaultLlmConnection = slug
      } else {
        delete config.defaults.defaultLlmConnection
      }

      saveWorkspaceConfig(workspace.rootPath, config)
      deps.platform.logger?.info(`Workspace ${workspaceId} default LLM connection set to: ${slug}`)
      return { success: true }
    } catch (error) {
      deps.platform.logger?.error('Failed to set workspace default LLM connection:', error)
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' }
    }
  })

  // Image/video models: the connection's media models + API style, and provider discovery.
  server.handle(RPC_CHANNELS.llmConnections.SET_MEDIA, async (_ctx, slug: string, media: { mediaModels?: MediaModelDefinition[]; mediaApi?: MediaApiConfig }): Promise<{ success: boolean; error?: string }> => {
    const connection = getLlmConnection(slug)
    if (!connection) return { success: false, error: 'Connection not found' }
    if (!media || typeof media !== 'object') return { success: false, error: 'Invalid media settings' }
    const api = parseMediaApi(media.mediaApi, connection.baseUrl)
    if (api.error) return { success: false, error: api.error }
    const models = (Array.isArray(media.mediaModels) ? media.mediaModels : []).filter(m => m && typeof m.id === 'string' && m.id.trim() && (MEDIA_ROLES as readonly string[]).includes(m.role))
      .map(m => ({ id: m.id.trim(), role: m.role, ...(m.name && { name: m.name }), ...(m.defaults && { defaults: m.defaults }) }))
    const ok = updateLlmConnection(slug, { mediaModels: models.length ? models : undefined, mediaApi: api.mediaApi })
    if (!ok) return { success: false, error: 'Failed to update connection' }
    // Open sessions rebuild their tool set on the next message, so the media tools appear or go (#42 M6).
    invalidateMediaToolCaches()
    pushTyped(server, RPC_CHANNELS.llmConnections.CHANGED, { to: 'all' })
    return { success: true }
  })

  server.handle(RPC_CHANNELS.llmConnections.DISCOVER_MEDIA, async (_ctx, slug: string, mediaApi?: MediaApiConfig): Promise<{ success: boolean; models?: MediaModelDefinition[]; error?: string }> => {
    const connection = getLlmConnection(slug)
    if (!connection) return { success: false, error: 'Connection not found' }
    if (!connection.baseUrl) return { success: false, error: 'This connection has no base URL.' }
    const api = parseMediaApi(mediaApi, connection.baseUrl)
    if (api.error) return { success: false, error: api.error }
    const apiKey = await getCredentialManager().getLlmApiKey(slug)
    if (!apiKey) return { success: false, error: 'This connection has no API key.' }
    try {
      const models = await discoverMediaModels({ baseUrl: connection.baseUrl, apiKey, api: api.mediaApi ?? mediaApiFor(connection) })
      return { success: true, models }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    }
  })

  server.handle(RPC_CHANNELS.llmConnections.GET_DEFAULT_MEDIA, async (): Promise<string | null> => {
    return loadStoredConfig()?.defaultMediaConnection ?? null
  })

  // Result: `{ success: true }`, or `{ success: false, error }` (human-readable) when the config can't be
  // read, the slug names no connection, or that connection has no media models. `null` clears the default.
  server.handle(RPC_CHANNELS.llmConnections.SET_DEFAULT_MEDIA, async (_ctx, slug: string | null): Promise<{ success: boolean; error?: string }> => {
    const current = loadStoredConfig()
    if (!current) return { success: false, error: 'Settings could not be read.' }
    if (slug) {
      if (typeof slug !== 'string') return { success: false, error: 'Invalid connection.' }
      const connection = current.llmConnections?.find(c => c.slug === slug)
      if (!connection) return { success: false, error: 'Connection not found' }
      if (!(connection.mediaModels?.length)) return { success: false, error: `${connection.name} has no media models set up.` }
    }
    saveConfig({ ...current, defaultMediaConnection: slug || undefined })
    pushTyped(server, RPC_CHANNELS.llmConnections.CHANGED, { to: 'all' })
    return { success: true }
  })

  server.handle(RPC_CHANNELS.llmConnections.REFRESH_MODELS, async (_ctx, slug: string): Promise<LlmModelRefreshResult> => {
    try {
      const connection = typeof slug === 'string' ? getLlmConnection(slug) : undefined
      if (!connection) {
        return { success: false, error: 'Connection not found' }
      }

      const result = await modelRefreshService().refreshNow(slug)
      if (connection.providerType !== 'pi' || !result) return { success: true }
      if (result.source === 'unavailable') {
        return { success: false, source: result.source, error: 'No models available' }
      }
      // A refresh can change tier choices without writing connection settings.
      pushTyped(server, RPC_CHANNELS.llmConnections.CHANGED, { to: 'all' })
      return { success: true, source: result.source }
    } catch {
      deps.platform.logger?.error(`Failed to refresh models for ${slug}`)
      return { success: false, error: 'Model refresh failed' }
    }
  })

  // ============================================================
  // ChatGPT OAuth (for Codex chatgptAuthTokens mode)
  // Server-owned: prepare + exchange happen here, browser + callback on client.
  // ============================================================

  interface PendingChatGptFlow {
    flowId: string
    state: string
    codeVerifier: string
    connectionSlug: string
    ownerClientId: string
    createdAt: number
  }
  const pendingChatGptFlows = new Map<string, PendingChatGptFlow>()
  const CHATGPT_FLOW_TTL_MS = 5 * 60 * 1000

  function cleanupExpiredChatGptFlows() {
    const now = Date.now()
    for (const [state, flow] of pendingChatGptFlows) {
      if (now - flow.createdAt > CHATGPT_FLOW_TTL_MS) {
        pendingChatGptFlows.delete(state)
      }
    }
  }

  // chatgpt:startOAuth — prepare PKCE + auth URL, store flow, return to client
  server.handle(RPC_CHANNELS.chatgpt.START_OAUTH, async (ctx, connectionSlug: string): Promise<{
    authUrl: string
    state: string
    flowId: string
  }> => {
    cleanupExpiredChatGptFlows()
    const { prepareChatGptOAuth } = await import('@craft-agent/shared/auth')

    const prepared = prepareChatGptOAuth()
    const flowId = randomUUID()

    pendingChatGptFlows.set(prepared.state, {
      flowId,
      state: prepared.state,
      codeVerifier: prepared.codeVerifier,
      connectionSlug,
      ownerClientId: ctx.clientId,
      createdAt: Date.now(),
    })

    deps.platform.logger?.info(`[ChatGPT OAuth] Flow started for ${connectionSlug} (flow=${flowId})`)
    return { authUrl: prepared.authUrl, state: prepared.state, flowId }
  })

  // chatgpt:completeOAuth — exchange code for tokens and store credentials
  server.handle(RPC_CHANNELS.chatgpt.COMPLETE_OAUTH, async (ctx, args: {
    flowId: string
    code: string
    state: string
  }): Promise<{ success: boolean; error?: string }> => {
    const { flowId, code, state } = args
    const flow = pendingChatGptFlows.get(state)

    if (!flow) throw new Error('Unknown or expired ChatGPT OAuth flow')
    if (flow.flowId !== flowId) throw new Error('Flow ID mismatch')
    if (flow.ownerClientId !== ctx.clientId) throw new Error('OAuth flow owned by different client')
    if (Date.now() - flow.createdAt > CHATGPT_FLOW_TTL_MS) {
      pendingChatGptFlows.delete(state)
      throw new Error('ChatGPT OAuth flow expired')
    }
    // Single use: drop the flow before the async exchange so a replay can't start a second one
    pendingChatGptFlows.delete(state)

    try {
      const { exchangeChatGptTokens } = await import('@craft-agent/shared/auth')
      const credentialManager = getCredentialManager()

      const tokens = await exchangeChatGptTokens(code, flow.codeVerifier)

      await credentialManager.setLlmOAuth(flow.connectionSlug, {
        accessToken: tokens.accessToken,
        idToken: tokens.idToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
      })

      pendingChatGptFlows.delete(state)
      deps.platform.logger?.info(`[ChatGPT OAuth] Flow complete for ${flow.connectionSlug}`)
      refreshModelsInBackground(flow.connectionSlug, 'ChatGPT auth')
      return { success: true }
    } catch (error) {
      pendingChatGptFlows.delete(state)
      deps.platform.logger?.error('[ChatGPT OAuth] Token exchange failed:', error)
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Token exchange failed',
      }
    }
  })

  // Cancel ongoing ChatGPT OAuth flow
  server.handle(RPC_CHANNELS.chatgpt.CANCEL_OAUTH, async (ctx, args?: { state?: string }): Promise<{ success: boolean }> => {
    if (args?.state) {
      const flow = pendingChatGptFlows.get(args.state)
      if (flow && flow.ownerClientId === ctx.clientId) {
        pendingChatGptFlows.delete(args.state)
        deps.platform.logger?.info(`[ChatGPT OAuth] Flow cancelled for ${flow.connectionSlug}`)
      }
    }
    return { success: true }
  })

  // Get ChatGPT authentication status
  server.handle(RPC_CHANNELS.chatgpt.GET_AUTH_STATUS, async (_ctx, connectionSlug: string): Promise<{
    authenticated: boolean
    expiresAt?: number
    hasRefreshToken?: boolean
  }> => {
    try {
      const credentialManager = getCredentialManager()
      const creds = await credentialManager.getLlmOAuth(connectionSlug)

      if (!creds) {
        return { authenticated: false }
      }

      // Check if expired (with 5-minute buffer)
      const isExpired = creds.expiresAt && Date.now() > creds.expiresAt - 5 * 60 * 1000

      return {
        authenticated: !isExpired || !!creds.refreshToken, // Can refresh if has refresh token
        expiresAt: creds.expiresAt,
        hasRefreshToken: !!creds.refreshToken,
      }
    } catch (error) {
      deps.platform.logger?.error('Failed to get ChatGPT auth status:', error)
      return { authenticated: false }
    }
  })

  // Logout from ChatGPT (clear stored tokens)
  server.handle(RPC_CHANNELS.chatgpt.LOGOUT, async (_ctx, connectionSlug: string): Promise<{ success: boolean }> => {
    try {
      const credentialManager = getCredentialManager()
      await credentialManager.deleteLlmCredentials(connectionSlug)
      deps.platform.logger?.info('ChatGPT credentials cleared')
      return { success: true }
    } catch (error) {
      deps.platform.logger?.error('Failed to clear ChatGPT credentials:', error)
      return { success: false }
    }
  })

  // ============================================================
  // GitHub Copilot OAuth
  // ============================================================

  // Start GitHub Copilot OAuth flow (device flow via Pi SDK)
  server.handle(RPC_CHANNELS.copilot.START_OAUTH, async (ctx, connectionSlug: string): Promise<{
    success: boolean
    error?: string
  }> => {
    try {
      const { loginGitHubCopilot } = await import('@craft-agent/shared/auth')
      const credentialManager = getCredentialManager()

      // Cancel any previous in-flight flow
      copilotOAuthAbort?.abort()
      copilotOAuthAbort = new AbortController()

      deps.platform.logger?.info(`Starting GitHub Copilot OAuth device flow for connection: ${connectionSlug}`)

      // App-owned login flow (pi-ai 0.81.x no longer exports one) — handles the
      // device code flow AND the critical Copilot token exchange that determines
      // the correct API endpoint for the user's subscription tier via proxy-ep.
      const credentials = await loginGitHubCopilot({
        onDeviceCode: ({ userCode, verificationUri }) => {
          deps.platform.logger?.info(`[GitHub OAuth] Device code: ${userCode}`)
          pushTyped(server, RPC_CHANNELS.copilot.DEVICE_CODE, { to: 'client', clientId: ctx.clientId }, {
            userCode,
            verificationUri,
          })
          // Open GitHub device code page on the client's machine
          server.invokeClient(ctx.clientId, CLIENT_OPEN_EXTERNAL, verificationUri).catch(err => {
            deps.platform.logger?.warn(`Failed to open browser for GitHub OAuth: ${err}`)
          })
        },
        onProgress: (message) => {
          deps.platform.logger?.info(`[GitHub OAuth] ${message}`)
        },
        signal: copilotOAuthAbort.signal,
      })

      copilotOAuthAbort = null

      // Store the full OAuth credential:
      // - accessToken = Copilot API token (contains proxy-ep for correct endpoint)
      // - refreshToken = GitHub access token (used to refresh the Copilot token)
      // - expiresAt = Copilot token expiry (short-lived, ~1 hour)
      await credentialManager.setLlmOAuth(connectionSlug, {
        accessToken: credentials.access,
        refreshToken: credentials.refresh,
        expiresAt: credentials.expires,
      })

      deps.platform.logger?.info('GitHub Copilot OAuth completed successfully')
      refreshModelsInBackground(connectionSlug, 'Copilot auth')
      return { success: true }
    } catch (error) {
      copilotOAuthAbort = null
      deps.platform.logger?.error('GitHub Copilot OAuth failed:', error)
      return {
        success: false,
        error: error instanceof Error ? error.message : 'OAuth authentication failed',
      }
    }
  })

  // Native Codex: ChatGPT device sign-in for the bundled Codex runtime. Creates (or reconnects)
  // the "ChatGPT / Codex (native)" connection; it becomes the default only if it is the first one.
  server.handle(RPC_CHANNELS.codex.START_OAUTH, async (ctx): Promise<{ success: boolean; error?: string; connectionSlug?: string }> => {
    let windowsDirect: PreparedWindowsDirectRuntime | undefined
    const authority = windowsProviderHost ? windowsNativeScope(ctx) : undefined
    if (windowsProviderHost && (!authority || windowsCodexLogin)) {
      return { success: false, error: 'Windows Codex sign-in requires the current local Desktop workspace.' }
    }
    const accountOperation = authority ? tryBeginWindowsDirectCodexAccountOperation() : undefined
    if (authority && !accountOperation) return { success: false, error: 'The Windows Codex account or a direct turn is active.' }
    const owner = authority && { clientId: ctx.clientId, attachmentId: authority.attachmentId,
      signal: authority.signal, cancel: new AbortController() }
    if (owner) windowsCodexLogin = owner
    try {
      let prepareAccount: ((revision: string) => Promise<PreparedWindowsDirectRuntime>) | undefined
      if (authority) {
        const report = await windowsDirectProviderReport('codex')
        const approved = readWindowsDirectApproval('codex')
        const approvalIdentity = report.availability === 'limited' ? report.providerIdentity : undefined
        if (!authority.isCurrent() || !approved || !approvalIdentity || approvalIdentity !== `codex:${approved.approvalId}` ||
            !isWindowsDirectApprovalIdentityCurrent('codex', approvalIdentity) || !isWindowsDirectTrustCurrent('codex', approved)) {
          throw new Error('Windows Codex approval is unavailable.')
        }
        prepareAccount = revision => prepareWindowsDirectRuntime(Object.freeze({
          ...authority, provider: 'codex', operation: 'account', privacy: 'public', approvalIdentity,
          isCurrent: () => authority.isCurrent() && nativeAccountRevision('codex') === revision && isWindowsDirectApprovalIdentityCurrent('codex', approvalIdentity) &&
            isWindowsDirectTrustCurrent('codex', approved),
        }), 'codex', 'account', undefined, owner!.cancel.signal)
        windowsDirect = await prepareAccount(nativeAccountRevision('codex'))
      }
      const status = windowsDirect ? await getNativeCodexAccountStatus({ windowsDirect, accountOperation }) : await getNativeCodexAccountStatus()
      if (windowsDirect && !windowsDirect.isCurrent()) throw new Error('The Windows Codex account authority expired.')
      if (!status.available) return { success: false, error: 'The Codex runtime is not available on this server.' }
      if (!status.signedIn) {
        if (windowsDirect && prepareAccount) {
          beginNativeAccountMutation('codex')
          await windowsDirect.dispose()
          windowsDirect = await prepareAccount(nativeAccountRevision('codex'))
        }
        await signInNativeCodex(({ userCode, verificationUri }) => {
          if (windowsDirect && !windowsDirect.isCurrent()) return
          pushTyped(server, RPC_CHANNELS.codex.DEVICE_CODE, { to: 'client', clientId: ctx.clientId }, { userCode, verificationUri })
          server.invokeClient(ctx.clientId, CLIENT_OPEN_EXTERNAL, verificationUri).catch(err => {
            deps.platform.logger?.warn(`Failed to open browser for Codex sign-in: ${err}`)
          })
        }, { windowsDirect, accountOperation, releaseSessions: () => sessionManager.releaseNativeCodexClients() })
      }
      let windowsModels: ModelDefinition[] = []
      if (windowsDirect) {
        const host = getNativeCodexHost()
        if (host) {
          try { windowsModels = (await listNativeCodexModels(host, windowsDirect, accountOperation)).map(model => model.definition) }
          catch { /* Keep the built-in model choice when authenticated discovery is unavailable. */ }
        }
        if (!windowsDirect.isCurrent()) throw new Error('The Windows Codex account authority expired.')
      }
      const current = loadStoredConfig()
      if (!current) return { success: false, error: 'Muskeg Hub configuration is unavailable.' }
      saveConfig(prepareNativeCodexConnection(current, {
        makeDefault: !(current.llmConnections?.length), now: Date.now(),
      }))
      if (windowsDirect) {
        if (windowsModels.length) {
          const previous = getLlmConnection(NATIVE_CODEX_CONNECTION_SLUG)?.defaultModel
          updateLlmConnection(NATIVE_CODEX_CONNECTION_SLUG, { models: windowsModels,
            defaultModel: windowsModels.some(model => model.id === previous) ? previous : windowsModels[0]!.id })
        }
      } else refreshModelsInBackground(NATIVE_CODEX_CONNECTION_SLUG, 'Codex sign-in')
      return { success: true, connectionSlug: NATIVE_CODEX_CONNECTION_SLUG }
    } catch (error) {
      if (!windowsProviderHost) deps.platform.logger?.error('Codex sign-in failed:', error)
      return { success: false, error: windowsProviderHost && windowsDirect
        ? 'Windows Codex sign-in failed or expired.'
        : error instanceof Error ? error.message : 'Codex sign-in failed' }
    } finally {
      if (owner && windowsCodexLogin === owner) windowsCodexLogin = undefined
      try { await windowsDirect?.dispose() } finally { if (accountOperation) endWindowsDirectCodexAccountOperation(accountOperation) }
    }
  })

  server.handle(RPC_CHANNELS.codex.CANCEL_OAUTH, async (ctx): Promise<{ success: boolean }> => {
    if (windowsProviderHost) {
      const authority = windowsNativeScope(ctx)
      if (!authority || !windowsCodexLogin || windowsCodexLogin.clientId !== ctx.clientId ||
          windowsCodexLogin.attachmentId !== authority.attachmentId || windowsCodexLogin.signal !== authority.signal) return { success: false }
      windowsCodexLogin.cancel.abort()
    }
    await cancelNativeCodexSignIn()
    return { success: true }
  })

  server.handle(RPC_CHANNELS.codex.LOGOUT, async (ctx): Promise<{ success: boolean; error?: string }> => {
    let windowsDirect: PreparedWindowsDirectRuntime | undefined
    let accountOperation: ReturnType<typeof tryBeginWindowsDirectCodexAccountOperation>
    try {
      const authority = windowsProviderHost ? windowsNativeScope(ctx) : undefined
      if (windowsProviderHost && (!authority || windowsCodexLogin)) {
        return { success: false, error: 'Windows Codex sign-out requires an idle local Desktop workspace.' }
      }
      if (authority) {
        accountOperation = tryBeginWindowsDirectCodexAccountOperation()
        if (!accountOperation) throw new Error('The Windows Codex account or a direct turn is active.')
        const report = await windowsDirectProviderReport('codex')
        const approved = readWindowsDirectApproval('codex')
        const approvalIdentity = report.availability === 'limited' ? report.providerIdentity : undefined
        if (!authority.isCurrent() || !approved || !approvalIdentity || approvalIdentity !== `codex:${approved.approvalId}` ||
            !isWindowsDirectApprovalIdentityCurrent('codex', approvalIdentity) || !isWindowsDirectTrustCurrent('codex', approved)) {
          throw new Error('Windows Codex approval is unavailable.')
        }
        const prepareAccount = (accountRevision: string) => prepareWindowsDirectRuntime(Object.freeze({
          ...authority, provider: 'codex', operation: 'account', privacy: 'public', approvalIdentity,
          isCurrent: () => authority.isCurrent() && nativeAccountRevision('codex') === accountRevision &&
            isWindowsDirectApprovalIdentityCurrent('codex', approvalIdentity) && isWindowsDirectTrustCurrent('codex', approved),
        }), 'codex', 'account')
        windowsDirect = await prepareAccount(nativeAccountRevision('codex'))
        if (!windowsDirect.isCurrent()) throw new Error('The Windows Codex account authority expired.')
        beginNativeAccountMutation('codex')
        await windowsDirect.dispose()
        windowsDirect = await prepareAccount(nativeAccountRevision('codex'))
      }
      await signOutNativeCodex({ windowsDirect, accountOperation, releaseSessions: () => sessionManager.releaseNativeCodexClients() })
      if (windowsDirect && !windowsDirect.isCurrent()) throw new Error('The Windows Codex account authority expired.')
      deps.platform.logger?.info('Signed out of ChatGPT (Native Codex); live Codex sessions released')
      return { success: true }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Sign-out failed' }
    } finally {
      try { await windowsDirect?.dispose() } finally { if (accountOperation) endWindowsDirectCodexAccountOperation(accountOperation) }
      // The sign-in is not in config.json, so nothing else tells clients to re-read the status.
      pushTyped(server, RPC_CHANNELS.llmConnections.CHANGED, { to: 'all' })
    }
  })

  // Cancel ongoing GitHub OAuth flow
  server.handle(RPC_CHANNELS.copilot.CANCEL_OAUTH, async (): Promise<{ success: boolean }> => {
    if (copilotOAuthAbort) {
      copilotOAuthAbort.abort()
      copilotOAuthAbort = null
      deps.platform.logger?.info('GitHub Copilot OAuth cancelled')
    }
    return { success: true }
  })

  // Get GitHub Copilot authentication status
  server.handle(RPC_CHANNELS.copilot.GET_AUTH_STATUS, async (_ctx, connectionSlug: string): Promise<{
    authenticated: boolean
  }> => {
    try {
      const credentialManager = getCredentialManager()
      const creds = await credentialManager.getLlmOAuth(connectionSlug)

      return {
        authenticated: !!creds?.accessToken,
      }
    } catch (error) {
      deps.platform.logger?.error('Failed to get GitHub auth status:', error)
      return { authenticated: false }
    }
  })

  // Logout from Copilot (clear stored tokens)
  server.handle(RPC_CHANNELS.copilot.LOGOUT, async (_ctx, connectionSlug: string): Promise<{ success: boolean }> => {
    try {
      const credentialManager = getCredentialManager()
      await credentialManager.deleteLlmCredentials(connectionSlug)
      deps.platform.logger?.info('Copilot credentials cleared')
      return { success: true }
    } catch (error) {
      deps.platform.logger?.error('Failed to clear Copilot credentials:', error)
      return { success: false }
    }
  })
}
