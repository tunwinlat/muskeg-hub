import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'path'
import { RPC_CHANNELS, type PrivatePinResult } from '@craft-agent/shared/protocol'
import { getPreferencesPath, getSessionDraft, setSessionDraft, deleteSessionDraft, getAllSessionDrafts, getWorkspaceByNameOrId, getDefaultThinkingLevel, setDefaultThinkingLevel, getLlmConnection, getLlmConnections } from '@craft-agent/shared/config'
import { isValidThinkingLevel, normalizeThinkingLevel, THINKING_LEVEL_IDS } from '@craft-agent/shared/agent/thinking-levels'

const VALID_THINKING_LEVELS_LIST = THINKING_LEVEL_IDS.map(id => `'${id}'`).join(', ')
import { getWorkspaceOrThrow } from '@craft-agent/server-core/handlers'
import type { RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { requestClientOpenFileDialog } from '@craft-agent/server-core/transport'
import { isValidWorkingDirectory } from '../../utils/path-validation'
import { assertCanSeeSession, canSeeSession, privateLockedError, privateUnlocks as defaultPrivateUnlocks, sessionsLoaded } from '../../sessions/private-access'
import { attachmentConsent, qualifiedManagedPi, revokeAttachmentConsent, revokeWorkspaceConsent, PRIVATE_POLICY_VERSION, managedPiHostReadiness } from '../../sessions/private-policy/managed-pi'
import { workspaceHasPrivatePolicyEvidence } from '../../sessions/private-policy/workspace-floor'
import { musePublicationPending, musePublicationRevision } from '../../sessions/private-policy/muse-publication-window'
import { withPrivateDefaultPublication } from '../../sessions/private-policy/default-publication'
import { PrivateMuseAdmission } from '../../sessions/private-muse-admission'
import { CONFIG_DIR } from '@craft-agent/shared/config/paths'
import { bindLocalNativeWorkspace } from '../../domain/native-workspace-authority'
import { nativeAccountBusy, nativeAccountRevision } from '../../domain/native-account-revision'
import { isWindowsDirectPublicReady } from '../../sessions/windows-direct-grant'
import { windowsDirectProviderReport, type WindowsDirectProvider } from '@craft-agent/shared/agent/windows-direct'
import { readWindowsDirectApproval, isWindowsDirectTrustCurrent } from '@craft-agent/shared/agent/windows-direct-trust'
import { getManagedConnectionEpoch, managedConnectionAuthorityFingerprint, readWorkspaceRecoveryRegistrations } from '@craft-agent/shared/config/storage'
import { directConsentBinding, qualifiedDirectConsent, standardDirectAdmissionReady, WINDOWS_STANDARD_MUSE_ADMISSION_READY, DIRECT_VISIBILITY_POLICY_VERSION } from '../../sessions/private-policy/muse-consent'

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.workspace.SETTINGS_GET,
  RPC_CHANNELS.workspace.SETTINGS_UPDATE,
  RPC_CHANNELS.workspace.PRIVATE_ENABLE,
  RPC_CHANNELS.workspace.PRIVATE_DISABLE,
  RPC_CHANNELS.workspace.PRIVATE_UNLOCK,
  RPC_CHANNELS.workspace.PRIVATE_LOCK,
  RPC_CHANNELS.workspace.PRIVATE_CHANGE_PIN,
  RPC_CHANNELS.privacy.GET_WORKSPACE_POLICY,
  RPC_CHANNELS.privacy.SET_DEFAULT_PRIVATE_MODE,
  RPC_CHANNELS.privacy.ACKNOWLEDGE_PROVIDER,
  RPC_CHANNELS.preferences.READ,
  RPC_CHANNELS.preferences.WRITE,
  RPC_CHANNELS.drafts.GET,
  RPC_CHANNELS.drafts.SET,
  RPC_CHANNELS.drafts.DELETE,
  RPC_CHANNELS.drafts.GET_ALL,
  RPC_CHANNELS.input.GET_AUTO_CAPITALISATION,
  RPC_CHANNELS.input.SET_AUTO_CAPITALISATION,
  RPC_CHANNELS.input.GET_SEND_MESSAGE_KEY,
  RPC_CHANNELS.input.SET_SEND_MESSAGE_KEY,
  RPC_CHANNELS.input.GET_SPELL_CHECK,
  RPC_CHANNELS.input.SET_SPELL_CHECK,
  RPC_CHANNELS.power.GET_KEEP_AWAKE,
  RPC_CHANNELS.appearance.GET_RICH_TOOL_DESCRIPTIONS,
  RPC_CHANNELS.appearance.SET_RICH_TOOL_DESCRIPTIONS,
  RPC_CHANNELS.caching.GET_EXTENDED_PROMPT_CACHE,
  RPC_CHANNELS.caching.SET_EXTENDED_PROMPT_CACHE,
  RPC_CHANNELS.caching.GET_ENABLE_1M_CONTEXT,
  RPC_CHANNELS.caching.SET_ENABLE_1M_CONTEXT,
  RPC_CHANNELS.sessions.GET_MODEL,
  RPC_CHANNELS.sessions.SET_MODEL,
  RPC_CHANNELS.settings.GET_DEFAULT_THINKING_LEVEL,
  RPC_CHANNELS.settings.SET_DEFAULT_THINKING_LEVEL,
  RPC_CHANNELS.settings.GET_AUTO_COMPACT_WINDOW,
  RPC_CHANNELS.settings.SET_AUTO_COMPACT_WINDOW,
  RPC_CHANNELS.settings.GET_SUBAGENT_MODEL,
  RPC_CHANNELS.settings.SET_SUBAGENT_MODEL,
  RPC_CHANNELS.tools.GET_BROWSER_TOOL_ENABLED,
  RPC_CHANNELS.tools.SET_BROWSER_TOOL_ENABLED,
  RPC_CHANNELS.sharing.GET_STATUS,
  RPC_CHANNELS.sharing.SET_ENABLED,
  RPC_CHANNELS.settings.GET_NETWORK_PROXY,
  RPC_CHANNELS.dialog.OPEN_FOLDER,
  RPC_CHANNELS.rtk.GET_ENABLED,
  RPC_CHANNELS.rtk.SET_ENABLED,
  RPC_CHANNELS.rtk.GET_STATUS,
  RPC_CHANNELS.rtk.GET_GAIN,
] as const

export function registerSettingsHandlers(server: RpcServer, deps: HandlerDeps): void {
  const privateUnlocks = deps.privateUnlocks ?? defaultPrivateUnlocks
  const lockRevisions = new Map<string, number>()
  const lockKey = (clientId: string, workspaceId: string) => `${clientId}\0${workspaceId}`
  /** PRIVATE_LOCKED unless this connection may see the session (no-op for a non-private or unknown one). */
  const guardSession = (ctx: { clientId: string }, sessionId: string) =>
    assertCanSeeSession(ctx, deps.sessionManager.getSessionSnapshot(sessionId), privateUnlocks)
  /**
   * Drafts live outside the session map (drafts.json), so their guard waits for the map to load
   * (an unknown session would otherwise pass as non-private) and fails closed if it couldn't.
   */
  const guardDraft = async (ctx: { clientId: string }, sessionId: string) => {
    if (!(await sessionsLoaded(deps.sessionManager))) throw privateLockedError()
    guardSession(ctx, sessionId)
  }

  // ============================================================
  // Settings - Default Thinking Level (App-Level)
  // ============================================================

  server.handle(RPC_CHANNELS.settings.GET_DEFAULT_THINKING_LEVEL, async () => {
    return getDefaultThinkingLevel()
  })

  server.handle(RPC_CHANNELS.settings.SET_DEFAULT_THINKING_LEVEL, async (_ctx, level: string) => {
    if (!isValidThinkingLevel(level)) {
      throw new Error(`Invalid thinking level: ${level}. Valid values: ${VALID_THINKING_LEVELS_LIST}`)
    }
    const success = setDefaultThinkingLevel(level)
    if (!success) {
      throw new Error('Failed to persist default thinking level')
    }
    return { success: true }
  })

  // Claude auto-compact window (tokens); null = the SDK default. Applies to new and restarted sessions.
  server.handle(RPC_CHANNELS.settings.GET_AUTO_COMPACT_WINDOW, async () => {
    const { getAutoCompactWindow } = await import('@craft-agent/shared/config/storage')
    return getAutoCompactWindow() ?? null
  })

  server.handle(RPC_CHANNELS.settings.SET_AUTO_COMPACT_WINDOW, async (_ctx, tokens: number | null) => {
    if (tokens !== null && !(Number.isInteger(tokens) && tokens >= 100_000 && tokens <= 1_000_000)) {
      throw new Error(`Invalid auto-compact window: ${tokens}. Use 100000–1000000 tokens, or null for the default.`)
    }
    const { setAutoCompactWindow } = await import('@craft-agent/shared/config/storage')
    setAutoCompactWindow(tokens)
  })

  // Default model for Claude subagents; null = the session's model.
  server.handle(RPC_CHANNELS.settings.GET_SUBAGENT_MODEL, async () => {
    const { getSubagentModel } = await import('@craft-agent/shared/config/storage')
    return getSubagentModel() ?? null
  })

  server.handle(RPC_CHANNELS.settings.SET_SUBAGENT_MODEL, async (_ctx, model: string | null) => {
    const { SUBAGENT_MODELS, setSubagentModel } = await import('@craft-agent/shared/config/storage')
    if (model !== null && !(SUBAGENT_MODELS as readonly string[]).includes(model)) {
      throw new Error(`Invalid subagent model: ${model}. Valid values: ${SUBAGENT_MODELS.join(', ')}, or null`)
    }
    setSubagentModel(model as typeof SUBAGENT_MODELS[number] | null)
  })

  // ============================================================
  // Settings - Model (Session-Specific)
  // ============================================================

  // Get session-specific model
  server.handle(RPC_CHANNELS.sessions.GET_MODEL, async (ctx, sessionId: string, _workspaceId: string): Promise<string | null> => {
    if (deps.sessionManager.getSessionSnapshot(sessionId)?.privacyMode !== undefined) guardSession(ctx, sessionId)
    const session = await deps.sessionManager.getSession(sessionId)
    return session?.model ?? null
  })

  // Set session-specific model (and optionally connection)
  server.handle(RPC_CHANNELS.sessions.SET_MODEL, async (ctx, sessionId: string, workspaceId: string, model: string | null, connection?: string) => {
    if (deps.sessionManager.getSessionSnapshot(sessionId)?.privacyMode !== undefined) guardSession(ctx, sessionId)
    await deps.sessionManager.updateSessionModel(sessionId, workspaceId, model, connection)
    deps.platform.logger.info(`Session ${sessionId} model updated to: ${model}${connection ? ` (connection: ${connection})` : ''}`)
  })

  // Open native folder dialog for selecting working directory (routed to client)
  server.handle(RPC_CHANNELS.dialog.OPEN_FOLDER, async (ctx) => {
    const result = await requestClientOpenFileDialog(server, ctx.clientId, {
      properties: ['openDirectory', 'createDirectory'],
      title: 'Select Working Directory',
    })
    return result.canceled ? null : result.filePaths[0]
  })

  // ============================================================
  // Workspace Settings (per-workspace configuration)
  // ============================================================

  // Get workspace settings (model, permission mode, working directory, credential strategy)
  server.handle(RPC_CHANNELS.workspace.SETTINGS_GET, async (_ctx, workspaceId: string) => {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) {
      deps.platform.logger.error(`Workspace not found: ${workspaceId}`)
      return null
    }

    // Load workspace config
    const { loadWorkspaceConfig } = await import('@craft-agent/shared/workspaces')
    const config = loadWorkspaceConfig(workspace.rootPath)

    return {
      name: config?.name,
      model: config?.defaults?.model,
      permissionMode: config?.defaults?.permissionMode,
      cyclablePermissionModes: config?.defaults?.cyclablePermissionModes,
      thinkingLevel: normalizeThinkingLevel(config?.defaults?.thinkingLevel),
      codingMode: config?.defaults?.codingMode === true,
      workingDirectory: config?.defaults?.workingDirectory,
      localMcpEnabled: config?.localMcpServers?.enabled ?? true,
      defaultLlmConnection: config?.defaults?.defaultLlmConnection,
      enabledSourceSlugs: config?.defaults?.enabledSourceSlugs ?? [],
      chatStarters: config?.chatStarters ?? [],
      privateSessionsEnabled: !!config?.privateSessions,
    }
  })

  // ============================================================
  // Private sessions (PIN-guarded list per workspace)
  // ============================================================

  type WorkspacesModule = typeof import('@craft-agent/shared/workspaces')

  /** Synchronous, so a caller that already holds the module can read and write the config with no await in between. */
  const loadPrivateSync = (ws: WorkspacesModule, workspaceId: string) => {
    const workspace = getWorkspaceOrThrow(workspaceId)
    const config = ws.loadWorkspaceConfig(workspace.rootPath)
    if (!config) throw new Error(`Failed to load workspace config: ${workspaceId}`)
    return { workspace, config, save: () => ws.saveWorkspaceConfig(workspace.rootPath, config) }
  }

  server.handle(RPC_CHANNELS.privacy.GET_WORKSPACE_POLICY, async (ctx, workspaceId: string) => {
    const accountState = new Map((['codex', 'muse', 'antigravity'] as const).map(provider =>
      [provider, { revision: nativeAccountRevision(provider), busy: nativeAccountBusy(provider) }] as const))
    const ws = await import('@craft-agent/shared/workspaces')
    const current = loadPrivateSync(ws, workspaceId)
    if (ctx.workspaceId !== current.workspace.id || !ctx.workspaceAttachment || ctx.workspaceAttachment.signal.aborted) {
      throw new Error('Workspace attachment required')
    }
    const value = current.config.defaultPrivateMode
    if (value !== undefined && value !== 'standard' && value !== 'strict') throw new Error('Invalid stored Private policy')
    const host = managedPiHostReadiness()
    const providers = await Promise.all(getLlmConnections().map(async connection => {
      const binding = await qualifiedManagedPi(ctx, current.workspace.id, current.workspace.rootPath, connection.slug).catch(() => undefined)
      const unlocked = privateUnlocks.isUnlocked(ctx.clientId, current.workspace.id)
      const acknowledged = host.ready && !!binding && unlocked && attachmentConsent.has(ctx.workspaceAttachment!, binding)
      return { connectionSlug: connection.slug, name: connection.name,
        availability: binding ? 'limited' : 'unsupported', providerHistory: true, outsideWorkspace: true,
        acknowledged, ...(binding ? { model: binding.model } : {}), ...(host.ready && binding && unlocked && !acknowledged ? {
          acknowledgementToken: attachmentConsent.offer(ctx.workspaceAttachment!, binding),
        } : {}) }
    }))
    const directScope = process.platform === 'win32' ? bindLocalNativeWorkspace(ctx, (request, id) =>
      request.webContentsId !== null && deps.ownsLocalNativeSetupConnection?.(request.webContentsId, request.clientId, id) === true) : undefined
    const museStorageEvidence = directScope && WINDOWS_STANDARD_MUSE_ADMISSION_READY
      ? await new PrivateMuseAdmission(CONFIG_DIR).workspaceEvidence(current.workspace.id) : 'unknown'
    const windowsDirect = directScope && directScope.workspaceId === current.workspace.id
      ? (await Promise.all(getLlmConnections().filter(connection =>
          connection.providerType === 'codex' || connection.providerType === 'muse' || connection.providerType === 'antigravity')
        .map(async connection => {
          const provider = connection.providerType as WindowsDirectProvider
          const epoch = getManagedConnectionEpoch(connection.slug)
          const initialAccount = accountState.get(provider)!
          const accountRevision = initialAccount.revision
          const fingerprint = managedConnectionAuthorityFingerprint(connection)
          const report = await windowsDirectProviderReport(provider)
          const approval = readWindowsDirectApproval(provider)
          const latest = getLlmConnections().find(item => item.slug === connection.slug)
          const limited = !initialAccount.busy && !nativeAccountBusy(provider) && directScope.isCurrent() && !!latest && getManagedConnectionEpoch(connection.slug) === epoch && nativeAccountRevision(provider) === accountRevision &&
            managedConnectionAuthorityFingerprint(latest) === fingerprint && report.availability === 'limited' &&
            !!approval && report.providerIdentity === `${provider}:${approval.approvalId}` && isWindowsDirectTrustCurrent(provider, approval)
          const models = [...new Set([...(connection.models ?? []).map(m => typeof m === 'string' ? m : m.id), connection.defaultModel]
            .filter((model): model is string => typeof model === 'string' && !!model && model !== 'fast' && model !== 'default'))]
          return Promise.all(models.map(async model => {
            const binding = limited && standardDirectAdmissionReady(provider) &&
              privateUnlocks.isUnlocked(ctx.clientId, current.workspace.id)
              ? await qualifiedDirectConsent(ctx, directScope, current.workspace.id, current.workspace.rootPath, connection.slug, model, provider)
              : undefined
            const receiptId = binding && privateUnlocks.isUnlocked(ctx.clientId, current.workspace.id)
              ? attachmentConsent.receiptId(ctx.workspaceAttachment!, binding) : undefined
            const acknowledged = !!receiptId
            return { connectionSlug: connection.slug, provider, model, policyVersion: DIRECT_VISIBILITY_POLICY_VERSION,
              availability: limited ? 'limited' as const : 'unsupported' as const,
              providerHistory: true as const, outsideWorkspace: true as const,
              canCreatePublic: limited && isWindowsDirectPublicReady(provider),
              canCreateStandard: !!binding && acknowledged && !!current.config.privateSessions && standardDirectAdmissionReady(provider) && museStorageEvidence !== 'unknown',
              _approval: approval, _binding: binding,
              _epoch: epoch, _accountRevision: accountRevision, _fingerprint: fingerprint,
              ...(binding && { acknowledged }), ...(receiptId && { consentReceiptId: receiptId }), ...(binding && !acknowledged && privateUnlocks.isUnlocked(ctx.clientId, current.workspace.id)
                ? { acknowledgementToken: attachmentConsent.offer(ctx.workspaceAttachment!, binding) } : {}),
              ...(!limited ? { reason: 'provider_unavailable' } : !isWindowsDirectPublicReady(provider) ? { reason: 'admission_unavailable' } : {}) }
          }))
        }))).flat().slice(0, 128).map(({ _approval, _binding, _epoch, _accountRevision, _fingerprint, ...row }) => {
          const latest = getLlmConnection(row.connectionSlug)
          if (nativeAccountBusy(row.provider) || !_approval || !isWindowsDirectTrustCurrent(row.provider, _approval) || !latest ||
              getManagedConnectionEpoch(row.connectionSlug) !== _epoch || nativeAccountRevision(row.provider) !== _accountRevision ||
              managedConnectionAuthorityFingerprint(latest) !== _fingerprint) {
            const { acknowledgementToken: _token, acknowledged: _ack, consentReceiptId: _receipt, ...safe } = row
            return { ...safe, availability: 'unsupported' as const, canCreatePublic: false, canCreateStandard: false, reason: 'provider_unavailable' }
          }
          if (_binding) {
            const latest = directConsentBinding(ctx, directScope, current.workspace.id, current.workspace.rootPath, row.connectionSlug, row.model, row.provider)
            if (!latest || JSON.stringify(latest) !== JSON.stringify(_binding) ||
                (row.consentReceiptId && attachmentConsent.receiptId(ctx.workspaceAttachment!, latest) !== row.consentReceiptId)) {
              const { acknowledgementToken: _token, acknowledged: _ack, consentReceiptId: _receipt, ...safe } = row
              return { ...safe, canCreateStandard: false }
            }
          }
          return row
        }) : []
    if (directScope && !directScope.isCurrent()) throw new Error('Workspace attachment required')
    if (ctx.workspaceAttachment.signal.aborted || ctx.workspaceId !== current.workspace.id) throw new Error('Workspace attachment required')
    if (!privateUnlocks.isUnlocked(ctx.clientId, current.workspace.id)) {
      for (const provider of providers) { delete provider.acknowledgementToken; provider.acknowledged = false }
      for (const row of windowsDirect) {
        row.canCreateStandard = false
        if ('acknowledgementToken' in row) delete row.acknowledgementToken
        if ('consentReceiptId' in row) delete row.consentReceiptId
        if ('acknowledged' in row && row.acknowledged !== undefined) row.acknowledged = false
      }
    }
    return { defaultPrivateMode: value ?? 'standard', legacyPrivateFallbackAvailable: value === undefined && !host.ready, admissionAvailable: host.ready, managedPiHost: { support: host.support, releaseQualified: host.releaseQualified }, consentScope: 'attachment',
      policyVersion: PRIVATE_POLICY_VERSION, strictAvailable: false, providers, ...(directScope ? { windowsDirect } : {}) }
  })

  server.handle(RPC_CHANNELS.privacy.ACKNOWLEDGE_PROVIDER, async (ctx, workspaceId: string, slug: unknown, policyVersion: unknown, token: unknown) => {
    if (typeof slug !== 'string' || !slug || typeof token !== 'string' || token.length > 128 || (policyVersion !== PRIVATE_POLICY_VERSION && policyVersion !== DIRECT_VISIBILITY_POLICY_VERSION)) {
      throw new Error('Invalid Private consent request')
    }
    const ws = await import('@craft-agent/shared/workspaces')
    const current = loadPrivateSync(ws, workspaceId)
    const attachment = ctx.workspaceAttachment
    if (!attachment || attachment.signal.aborted || ctx.workspaceId !== current.workspace.id ||
        !privateUnlocks.isUnlocked(ctx.clientId, current.workspace.id)) throw privateLockedError()
    if (!managedPiHostReadiness().ready && !(process.platform === 'win32' && WINDOWS_STANDARD_MUSE_ADMISSION_READY)) {
      throw new Error('Private consent unavailable')
    }
    let model: string | undefined
    await attachmentConsent.acknowledgeResolved(attachment, token, async offered => {
      const directProvider = (['codex', 'muse', 'antigravity'] as const).find(provider =>
        offered.credentialClass === 'embedded' && offered.providerIdentity.startsWith(`windows-${provider}:`))
      const piOffer = offered.credentialClass !== 'embedded' && offered.providerIdentity.startsWith('pi:')
      if ((!directProvider && !piOffer) || offered.policyVersion !== policyVersion ||
          (directProvider && policyVersion !== DIRECT_VISIBILITY_POLICY_VERSION) ||
          (piOffer && policyVersion !== PRIVATE_POLICY_VERSION)) throw new Error('Private consent unavailable')
      if (piOffer && !managedPiHostReadiness().ready) throw new Error('Private consent unavailable')
      const scope = offered.credentialClass === 'embedded' && WINDOWS_STANDARD_MUSE_ADMISSION_READY
        ? bindLocalNativeWorkspace(ctx, (request, id) => request.webContentsId !== null &&
          deps.ownsLocalNativeSetupConnection?.(request.webContentsId, request.clientId, id) === true) : undefined
      const binding = offered.credentialClass === 'embedded'
        ? directProvider && await qualifiedDirectConsent(ctx, scope, current.workspace.id, current.workspace.rootPath, slug, offered.model, directProvider)
        : await qualifiedManagedPi(ctx, current.workspace.id, current.workspace.rootPath, slug)
      if ((piOffer && !managedPiHostReadiness().ready) || !binding || !privateUnlocks.isUnlocked(ctx.clientId, current.workspace.id)) throw new Error('Private consent unavailable')
      model = binding.model
      return binding
    })
    return { acknowledged: true, model }
  })

  server.handle(RPC_CHANNELS.privacy.SET_DEFAULT_PRIVATE_MODE, async (ctx, workspaceId: string, mode: unknown) => {
    if (mode !== 'standard' && mode !== 'strict') throw new Error('Invalid Private mode')
    const ws = await import('@craft-agent/shared/workspaces')
    const workspace = getWorkspaceOrThrow(workspaceId)
    return withPrivateDefaultPublication(workspace.id, () => {
      const current = loadPrivateSync(ws, workspace.id)
      if (ctx.workspaceId !== current.workspace.id || !ctx.workspaceAttachment || ctx.workspaceAttachment.signal.aborted) {
        throw new Error('Workspace attachment required')
      }
      current.config.defaultPrivateMode = mode
      current.save()
      const host = managedPiHostReadiness()
      return { defaultPrivateMode: mode, legacyPrivateFallbackAvailable: false, admissionAvailable: host.ready, managedPiHost: { support: host.support, releaseQualified: host.releaseQualified }, consentScope: 'attachment',
        policyVersion: 'private-policy-v1', strictAvailable: false, providers: [] }
    })
  })

  /** A legacy hash re-hashed on unlock: (workspace, old hash) → new hash. The same PIN, so a check that verified the old hash is still good. */
  const migratedHashes = new Map<string, string>()
  const migrationKey = (workspaceId: string, hash: string) => `${workspaceId}\u0000${hash}`

  /** Whether the PIN stored now is the one a check verified (unchanged, or only re-hashed from it). */
  const isSameStoredPin = (workspaceId: string, verifiedHash: string | undefined, currentHash: string | undefined) =>
    verifiedHash !== undefined && currentHash !== undefined
    && (currentHash === verifiedHash || migratedHashes.get(migrationKey(workspaceId, verifiedHash)) === currentHash)

  const STALE_PIN: PrivatePinResult = {
    ok: false,
    code: 'wrong_pin',
    error: 'The PIN changed while it was being checked. Try again.',
  }

  /**
   * Check a PIN for this connection.
   *
   * The scrypt check takes a while, so a PIN change or disable can finish while it runs. Everything
   * after it (compare the stored hash with the one that verified, save a migrated hash, run `commit`)
   * is one synchronous block, so nothing can land in between: a stale check is refused, and a
   * re-hash of the old PIN can never overwrite a newer PIN or bring Private back after a disable.
   * `commit` runs inside that block, only for a check that passed and is still current.
   *
   * A legacy-parameter hash is saved re-hashed to the current parameters on success.
   */
  const checkPin = async (
    ctx: { clientId: string },
    workspaceId: string,
    pin: unknown,
    commit?: (current: ReturnType<typeof loadPrivateSync>) => void,
  ) => {
    const ws = await import('@craft-agent/shared/workspaces')
    const loaded = loadPrivateSync(ws, workspaceId)
    const verifiedHash = loaded.config.privateSessions?.pinHash
    const result = await ws.checkPrivatePin(loaded.workspace.id, String(pin ?? ''), loaded.config.privateSessions, { clientKey: ctx.clientId })
    if (!result.ok) return { workspace: loaded.workspace, verifiedHash, result: result as PrivatePinResult }
    // --- no await from here to the return ---
    const current = loadPrivateSync(ws, workspaceId)
    const currentHash = current.config.privateSessions?.pinHash
    if (!isSameStoredPin(current.workspace.id, verifiedHash, currentHash)) {
      return { workspace: current.workspace, verifiedHash, result: STALE_PIN }
    }
    if (result.rehash && currentHash === verifiedHash) {
      if (migratedHashes.size > 64) migratedHashes.clear()
      migratedHashes.set(migrationKey(current.workspace.id, verifiedHash!), result.rehash.pinHash)
      current.config.privateSessions = result.rehash
      current.save()
      deps.platform.logger.info(`Private sessions PIN hash upgraded to current parameters for workspace ${workspaceId}`)
    }
    commit?.(current)
    return { workspace: current.workspace, verifiedHash, result: { ok: true } as PrivatePinResult }
  }

  server.handle(RPC_CHANNELS.workspace.PRIVATE_ENABLE, async (_ctx, workspaceId: string, pin: string): Promise<PrivatePinResult> => {
    const ws = await import('@craft-agent/shared/workspaces')
    if (!ws.isValidPrivatePin(pin)) return { ok: false, code: 'invalid_format', error: 'The PIN must be exactly 6 digits.' }
    const alreadyOn: PrivatePinResult = { ok: false, code: 'already_enabled', error: 'Private sessions are already on. Change the PIN instead.' }
    if (loadPrivateSync(ws, workspaceId).config.privateSessions) return alreadyOn
    let hashed
    try {
      hashed = await ws.hashPrivatePin(pin)
    } catch (error) {
      if (error instanceof ws.PrivatePinBusyError) return ws.busyResult()
      throw error
    }
    // The hash took a while: re-check, with no await before the save, that nobody enabled Private meanwhile
    const fresh = loadPrivateSync(ws, workspaceId)
    if (fresh.config.privateSessions) return alreadyOn
    fresh.config.privateSessions = hashed
    fresh.save()
    deps.platform.logger.info(`Private sessions enabled for workspace ${workspaceId}`)
    return { ok: true }
  })

  // The right PIN unlocks Private for this connection only (a window / web tab), with a sliding TTL.
  // The unlock is keyed by the workspace's id as stored, whatever name/id form the caller used.
  server.handle(RPC_CHANNELS.workspace.PRIVATE_UNLOCK, async (ctx, workspaceId: string, pin: string): Promise<PrivatePinResult> => {
    const requestedWorkspace = getWorkspaceByNameOrId(workspaceId)
    const key = lockKey(ctx.clientId, requestedWorkspace?.id ?? workspaceId)
    const revision = lockRevisions.get(key) ?? 0
    const { result } = await checkPin(ctx, workspaceId, pin, current => {
      if ((lockRevisions.get(key) ?? 0) !== revision || ctx.workspaceAttachment?.signal.aborted) {
        throw new Error('Private unlock request expired')
      }
      if (ctx.workspaceAttachment) revokeAttachmentConsent(ctx.workspaceAttachment.signal, current.workspace.id)
      else revokeWorkspaceConsent(current.workspace.id)
      privateUnlocks.unlock(ctx.clientId, current.workspace.id)
    })
    return result
  })

  // Lock Private again for this connection. Idempotent; an unknown workspace locks nothing.
  server.handle(RPC_CHANNELS.workspace.PRIVATE_LOCK, async (ctx, workspaceId: string): Promise<void> => {
    if (typeof workspaceId !== 'string' || !workspaceId) return
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) { privateUnlocks.lock(ctx.clientId, workspaceId); return }
    const key = lockKey(ctx.clientId, workspace.id)
    lockRevisions.set(key, (lockRevisions.get(key) ?? 0) + 1)
    privateUnlocks.lock(ctx.clientId, workspaceId)
    if (ctx.workspaceAttachment) revokeAttachmentConsent(ctx.workspaceAttachment.signal, workspace.id)
    else revokeWorkspaceConsent(workspace.id)
    if (workspace.id !== workspaceId) privateUnlocks.lock(ctx.clientId, workspace.id)
  })

  server.handle(RPC_CHANNELS.workspace.PRIVATE_CHANGE_PIN, async (ctx, workspaceId: string, pin: string, newPin: string): Promise<PrivatePinResult> => {
    const ws = await import('@craft-agent/shared/workspaces')
    if (!ws.isValidPrivatePin(newPin)) return { ok: false, code: 'invalid_format', error: 'The new PIN must be exactly 6 digits.' }
    const { workspace, verifiedHash, result: check } = await checkPin(ctx, workspaceId, pin)
    if (!check.ok) return check
    let hashed
    try {
      hashed = await ws.hashPrivatePin(newPin)
    } catch (error) {
      if (error instanceof ws.PrivatePinBusyError) return ws.busyResult()
      throw error
    }
    // No await from here to the end: the PIN must still be the one that was verified
    const current = loadPrivateSync(ws, workspaceId)
    if (!current.config.privateSessions) return { ok: false, code: 'not_enabled', error: 'Private sessions are not enabled for this workspace.' }
    if (!isSameStoredPin(workspace.id, verifiedHash, current.config.privateSessions.pinHash)) return STALE_PIN
    current.config.privateSessions = hashed
    current.save()
    revokeWorkspaceConsent(workspace.id)
    // Unlocks made with the old PIN end, on every connection (this one included)
    privateUnlocks.lockWorkspace(workspace.id)
    deps.platform.logger.info(`Private sessions PIN changed for workspace ${workspaceId}`)
    return { ok: true }
  })

  server.handle(RPC_CHANNELS.workspace.PRIVATE_DISABLE, async (ctx, workspaceId: string, pin: string): Promise<PrivatePinResult & { moved?: number }> => {
    if (!(await sessionsLoaded(deps.sessionManager))) throw new Error('Private session state is unavailable')
    const target = process.platform === 'win32' ? getWorkspaceByNameOrId(workspaceId) : undefined
    if (process.platform === 'win32' && !target) throw new Error('Private session state is unavailable')
    const attachment = target ? ctx.workspaceAttachment : undefined
    if (target && (ctx.workspaceId !== target.id || !attachment || attachment.signal.aborted)) throw new Error('Workspace attachment required')
    const registration = target ? readWorkspaceRecoveryRegistrations().find(entry => entry.id === target.id &&
      !!entry.epoch && resolve(entry.rootPath) === resolve(target.rootPath)) : undefined
    if (target && !registration?.epoch) throw new Error('Private session state is unavailable')
    const revision = target ? musePublicationRevision(target.id) : undefined
    if (target && musePublicationPending(target.id)) throw new Error('Private policy publication is in progress')
    const museEvidence = target ? await new PrivateMuseAdmission(CONFIG_DIR).workspaceEvidence(target.id) : undefined
    let finishDisable: (() => void) | undefined
    try {
      const { workspace, result: check } = await checkPin(ctx, workspaceId, pin, current => {
        // Policy-managed sessions cannot be implicitly released by an older PIN settings client.
        if ((target && (current.workspace.id !== target.id || current.workspace.rootPath !== target.rootPath ||
              ctx.workspaceId !== target.id || !attachment || attachment.signal.aborted ||
              ctx.workspaceAttachment?.id !== attachment.id || ctx.workspaceAttachment.signal !== attachment.signal ||
              !readWorkspaceRecoveryRegistrations().some(entry => entry.id === target.id && entry.epoch === registration?.epoch &&
                resolve(entry.rootPath) === resolve(target.rootPath)) ||
              museEvidence !== 'absent' || musePublicationRevision(current.workspace.id) !== revision)) ||
            musePublicationPending(current.workspace.id) ||
            workspaceHasPrivatePolicyEvidence(current.workspace.rootPath, !!target || managedPiHostReadiness().ready) ||
            deps.sessionManager.getSessions(current.workspace.id).some(session => session.privacyMode !== undefined)) {
          throw new Error('Private policy sessions must be resolved before disabling Private')
        }
        finishDisable = deps.sessionManager.beginPrivateDisable?.(current.workspace.id)
        delete current.config.privateSessions
        current.save()
        revokeWorkspaceConsent(current.workspace.id)
        privateUnlocks.lockWorkspace(current.workspace.id)
      })
      if (!check.ok) return check
      // Nothing stays hidden behind a PIN that no longer exists
      const moved = await deps.sessionManager.clearPrivateSessions(workspace.id)
      deps.platform.logger.info(`Private sessions disabled for workspace ${workspaceId}; ${moved} session(s) moved back`)
      return { ok: true, moved }
    } finally {
      finishDisable?.()
    }
  })

  // Update a workspace setting
  server.handle(RPC_CHANNELS.workspace.SETTINGS_UPDATE, async (_ctx, workspaceId: string, key: string, value: unknown) => {
    const workspace = getWorkspaceOrThrow(workspaceId)
    const normalizedValue = key === 'workingDirectory' && typeof value === 'string'
      ? value.trim()
      : value

    // Validate key is a known workspace setting
    const validKeys = ['name', 'model', 'enabledSourceSlugs', 'permissionMode', 'cyclablePermissionModes', 'thinkingLevel', 'codingMode', 'workingDirectory', 'localMcpEnabled', 'defaultLlmConnection', 'chatStarters']
    if (!validKeys.includes(key)) {
      throw new Error(`Invalid workspace setting key: ${key}. Valid keys: ${validKeys.join(', ')}`)
    }

    // Validate defaultLlmConnection exists before saving
    if (key === 'defaultLlmConnection' && normalizedValue !== undefined && normalizedValue !== null) {
      const { getLlmConnection } = await import('@craft-agent/shared/config/storage')
      if (!getLlmConnection(normalizedValue as string)) {
        throw new Error(`LLM connection "${normalizedValue}" not found`)
      }
    }

    if (key === 'workingDirectory' && normalizedValue !== undefined && normalizedValue !== null) {
      const validation = isValidWorkingDirectory(String(normalizedValue))
      if (!validation.valid) {
        throw new Error(validation.reason!)
      }
    }

    const { loadWorkspaceConfig, saveWorkspaceConfig } = await import('@craft-agent/shared/workspaces')
    const config = loadWorkspaceConfig(workspace.rootPath)
    if (!config) {
      throw new Error(`Failed to load workspace config: ${workspaceId}`)
    }

    // Handle 'name' specially - it's a top-level config property, not in defaults
    if (key === 'name') {
      config.name = String(normalizedValue).trim()
    } else if (key === 'localMcpEnabled') {
      // Store in localMcpServers.enabled (top-level, not in defaults)
      config.localMcpServers = config.localMcpServers || { enabled: true }
      config.localMcpServers.enabled = Boolean(normalizedValue)
    } else if (key === 'codingMode') {
      // Stored only when on, so workspaces that never enable it keep an unchanged config
      config.defaults = config.defaults || {}
      if (normalizedValue === true) config.defaults.codingMode = true
      else delete config.defaults.codingMode
    } else if (key === 'chatStarters') {
      // Top-level field, not in defaults
      config.chatStarters = (normalizedValue as Array<{ label: string; prompt: string }> | undefined) ?? []
    } else {
      // Update the setting in defaults
      config.defaults = config.defaults || {}
      ;(config.defaults as Record<string, unknown>)[key] = normalizedValue
    }

    // Save the config
    saveWorkspaceConfig(workspace.rootPath, config)
    deps.platform.logger.info(`Workspace setting updated: ${key} = ${JSON.stringify(normalizedValue)}`)
  })

  // ============================================================
  // User Preferences
  // ============================================================

  // Read user preferences file
  server.handle(RPC_CHANNELS.preferences.READ, async () => {
    const path = getPreferencesPath()
    if (!existsSync(path)) {
      return { content: '{}', exists: false, path }
    }
    return { content: readFileSync(path, 'utf-8'), exists: true, path }
  })

  // Write user preferences file (validates JSON before saving)
  server.handle(RPC_CHANNELS.preferences.WRITE, async (_, content: string) => {
    try {
      JSON.parse(content) // Validate JSON
      const path = getPreferencesPath()
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, content, 'utf-8')
      return { success: true }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' }
    }
  })

  // ============================================================
  // Session Drafts (persisted input text)
  // ============================================================

  // Get draft for a session (text + attachment refs)
  server.handle(RPC_CHANNELS.drafts.GET, async (ctx, sessionId: string) => {
    await guardDraft(ctx, sessionId)
    return getSessionDraft(sessionId)
  })

  // Set draft for a session (empty drafts are cleared)
  server.handle(RPC_CHANNELS.drafts.SET, async (ctx, sessionId: string, draft: import('@craft-agent/shared/config').SessionDraft) => {
    await guardDraft(ctx, sessionId)
    setSessionDraft(sessionId, draft)
  })

  // Delete draft for a session
  server.handle(RPC_CHANNELS.drafts.DELETE, async (_ctx, sessionId: string) => {
    deleteSessionDraft(sessionId)
  })

  // Get all drafts (for loading on app start)
  // Drafts of private sessions this connection hasn't unlocked are left out
  server.handle(RPC_CHANNELS.drafts.GET_ALL, async (ctx) => {
    // Called at app start, often before the session map is loaded: wait, or return nothing
    if (!(await sessionsLoaded(deps.sessionManager))) return {}
    const drafts = getAllSessionDrafts()
    const visible: typeof drafts = {}
    for (const [sessionId, draft] of Object.entries(drafts)) {
      const session = deps.sessionManager.getSessionSnapshot(sessionId)
      if (session && !canSeeSession(ctx, session, privateUnlocks)) continue
      visible[sessionId] = draft
    }
    return visible
  })

  // ============================================================
  // Input Settings
  // ============================================================

  // Get auto-capitalisation setting
  server.handle(RPC_CHANNELS.input.GET_AUTO_CAPITALISATION, async () => {
    const { getAutoCapitalisation } = await import('@craft-agent/shared/config/storage')
    return getAutoCapitalisation()
  })

  // Set auto-capitalisation setting
  server.handle(RPC_CHANNELS.input.SET_AUTO_CAPITALISATION, async (_ctx, enabled: boolean) => {
    const { setAutoCapitalisation } = await import('@craft-agent/shared/config/storage')
    setAutoCapitalisation(enabled)
  })

  // Get send message key setting
  server.handle(RPC_CHANNELS.input.GET_SEND_MESSAGE_KEY, async () => {
    const { getSendMessageKey } = await import('@craft-agent/shared/config/storage')
    return getSendMessageKey()
  })

  // Set send message key setting
  server.handle(RPC_CHANNELS.input.SET_SEND_MESSAGE_KEY, async (_ctx, key: 'enter' | 'cmd-enter') => {
    const { setSendMessageKey } = await import('@craft-agent/shared/config/storage')
    setSendMessageKey(key)
  })

  // Get spell check setting
  server.handle(RPC_CHANNELS.input.GET_SPELL_CHECK, async () => {
    const { getSpellCheck } = await import('@craft-agent/shared/config/storage')
    return getSpellCheck()
  })

  // Set spell check setting
  server.handle(RPC_CHANNELS.input.SET_SPELL_CHECK, async (_ctx, enabled: boolean) => {
    const { setSpellCheck } = await import('@craft-agent/shared/config/storage')
    setSpellCheck(enabled)
  })

  // ============================================================
  // Power Settings
  // ============================================================

  // Get keep awake while running setting
  server.handle(RPC_CHANNELS.power.GET_KEEP_AWAKE, async () => {
    const { getKeepAwakeWhileRunning } = await import('@craft-agent/shared/config/storage')
    return getKeepAwakeWhileRunning()
  })

  // ============================================================
  // Appearance Settings
  // ============================================================

  // Get rich tool descriptions setting
  server.handle(RPC_CHANNELS.appearance.GET_RICH_TOOL_DESCRIPTIONS, async () => {
    const { getRichToolDescriptions } = await import('@craft-agent/shared/config/storage')
    return getRichToolDescriptions()
  })

  // Set rich tool descriptions setting
  server.handle(RPC_CHANNELS.appearance.SET_RICH_TOOL_DESCRIPTIONS, async (_ctx, enabled: boolean) => {
    const { setRichToolDescriptions } = await import('@craft-agent/shared/config/storage')
    setRichToolDescriptions(enabled)
  })

  // ============================================================
  // Prompt Caching Settings
  // ============================================================

  // Get extended prompt cache (1h TTL) setting
  server.handle(RPC_CHANNELS.caching.GET_EXTENDED_PROMPT_CACHE, async () => {
    const { getExtendedPromptCache } = await import('@craft-agent/shared/config/storage')
    return getExtendedPromptCache()
  })

  // Set extended prompt cache (1h TTL) setting
  server.handle(RPC_CHANNELS.caching.SET_EXTENDED_PROMPT_CACHE, async (_ctx, enabled: boolean) => {
    const { setExtendedPromptCache } = await import('@craft-agent/shared/config/storage')
    setExtendedPromptCache(enabled)
  })

  // Get 1M context window setting
  server.handle(RPC_CHANNELS.caching.GET_ENABLE_1M_CONTEXT, async () => {
    const { getEnable1MContext } = await import('@craft-agent/shared/config/storage')
    return getEnable1MContext()
  })

  // Set 1M context window setting
  server.handle(RPC_CHANNELS.caching.SET_ENABLE_1M_CONTEXT, async (_ctx, enabled: boolean) => {
    const { setEnable1MContext } = await import('@craft-agent/shared/config/storage')
    setEnable1MContext(enabled)
  })

  // ============================================================
  // RTK Token-Optimization Settings
  // ============================================================

  // Get rtk Bash-output compression setting
  server.handle(RPC_CHANNELS.rtk.GET_ENABLED, async () => {
    const { getRtkEnabled } = await import('@craft-agent/shared/config/storage')
    return getRtkEnabled()
  })

  // Set rtk Bash-output compression setting
  server.handle(RPC_CHANNELS.rtk.SET_ENABLED, async (_ctx, enabled: boolean) => {
    const { setRtkEnabled } = await import('@craft-agent/shared/config/storage')
    setRtkEnabled(enabled)
  })

  // Detect rtk installation (used by Settings UI to swap install prompt ↔ toggle)
  server.handle(RPC_CHANNELS.rtk.GET_STATUS, async (_ctx, opts?: { forceRecheck?: boolean }) => {
    const { getRtkStatus } = await import('@craft-agent/shared/agent')
    return getRtkStatus(opts)
  })

  // Token-savings summary from `rtk gain --format json` (efficiency meter)
  server.handle(RPC_CHANNELS.rtk.GET_GAIN, async () => {
    const { getRtkGain } = await import('@craft-agent/shared/agent')
    return getRtkGain()
  })

  // ============================================================
  // Tools Settings
  // ============================================================

  server.handle(RPC_CHANNELS.tools.GET_BROWSER_TOOL_ENABLED, async () => {
    const { getBrowserToolEnabled } = await import('@craft-agent/shared/config/storage')
    return getBrowserToolEnabled()
  })

  server.handle(RPC_CHANNELS.tools.SET_BROWSER_TOOL_ENABLED, async (_ctx, enabled: boolean) => {
    const { setBrowserToolEnabled } = await import('@craft-agent/shared/config/storage')
    setBrowserToolEnabled(enabled)
  })

  // ============================================================
  // Sharing opt-in (#71): session sharing and Pages publishing are off until
  // the user turns them on and confirms the destination host. The upload
  // paths re-check this server-side; these handlers only read and change it.
  // ============================================================

  server.handle(RPC_CHANNELS.sharing.GET_STATUS, async () => {
    const { getSharingStatus } = await import('@craft-agent/shared/sharing')
    return getSharingStatus()
  })

  server.handle(RPC_CHANNELS.sharing.SET_ENABLED, async (
    _ctx,
    kind: 'session' | 'pages',
    enabled: boolean,
    acknowledgedHost?: string,
  ) => {
    const { setSharingEnabled } = await import('@craft-agent/shared/sharing')
    return setSharingEnabled(kind, enabled === true, typeof acknowledgedHost === 'string' ? acknowledgedHost : undefined)
  })

  // ============================================================
  // Network Proxy Settings
  // ============================================================

  // Get network proxy settings
  server.handle(RPC_CHANNELS.settings.GET_NETWORK_PROXY, async () => {
    const { getNetworkProxySettings } = await import('@craft-agent/shared/config/storage')
    return getNetworkProxySettings()
  })
}
