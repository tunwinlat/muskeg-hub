import { readFile, writeFile, stat, realpath } from 'fs/promises'
import { join, relative, resolve, isAbsolute, sep } from 'path'
import { RPC_CHANNELS, type FileAttachment, type SendMessageOptions, type SessionEvent, type SessionSearchOptions } from '@craft-agent/shared/protocol'
import type { StoredAttachment } from '@craft-agent/core/types'
import { getWorkspaceByNameOrId, getLlmConnection } from '@craft-agent/shared/config'
import { isTaskPrivate } from '@craft-agent/shared/tasks'
import { perf } from '@craft-agent/shared/utils'
import { isValidThinkingLevel, THINKING_LEVEL_IDS } from '@craft-agent/shared/agent/thinking-levels'
import { isPermissionMode, PERMISSION_MODE_ORDER } from '@craft-agent/shared/agent/modes'
import { isSessionPersistenceFile, validateSessionId } from '@craft-agent/shared/sessions'

const VALID_THINKING_LEVELS_LIST = THINKING_LEVEL_IDS.map(id => `'${id}'`).join(', ')
import { pushTyped, type RequestContext, type RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { bindLocalNativeWorkspace, type LocalNativeWorkspaceAuthority } from '../../domain/native-workspace-authority'
import { claimPublicUploads } from './public-attachments'
import { renderFilePreview } from './files'
import { withValidatedFile } from '../file-access'
import { setTransferableHandler } from './transfer'
import { projectMoveDestination, projectMoveSelection, projectRestoreStates } from '../../sessions/project-move'
import { getRecoveryWorkspaceRoot, isSessionStorageAbsent } from '../../sessions/recovery-absence'
import { attachmentConsent, hasManagedPiConsent, managedPiBinding, managedPiHostReadiness } from '../../sessions/private-policy/managed-pi'
import { directConsentBinding, standardDirectAdmissionReady } from '../../sessions/private-policy/muse-consent'
import { captureNativeAccount } from '../../domain/native-account-revision'
import {
  assertCanSeeSession,
  assertPathReadable,
  canSeeSession,
  isPrivateLockedError,
  privateLockedError,
  privateUnlocks as defaultPrivateUnlocks,
  sessionForViewer,
  sessionsLoaded,
} from '../../sessions/private-access'

interface ClientSessionWatchState {
  watcher: import('fs').FSWatcher
  sessionId: string
  debounceTimer: ReturnType<typeof setTimeout> | null
}

// Per-client session file watcher state (supports concurrent windows/clients safely)
const clientSessionWatches = new Map<string, ClientSessionWatchState>()

const SESSION_GET_LOG_ID_LIMIT = 25

/** RUN_UTILITY_COMPLETION's prompt cap: Crafty sends at most 20,000 selected characters plus its instructions. */
const MAX_UTILITY_PROMPT_CHARS = 50_000

function summarizeIds(ids: Iterable<string>, limit = SESSION_GET_LOG_ID_LIMIT) {
  const all = Array.from(ids)
  return {
    count: all.length,
    ids: all.slice(0, limit),
    truncated: all.length > limit,
  }
}

function sessionWorkspaceDistribution(sessions: Array<{ workspaceId?: string }>): Record<string, number> {
  const distribution: Record<string, number> = {}
  for (const session of sessions) {
    const key = session.workspaceId || '(missing)'
    distribution[key] = (distribution[key] ?? 0) + 1
  }
  return distribution
}

/**
 * Clean up session file watcher for a client.
 * Called from main process disconnect hooks to prevent watcher leaks.
 */
/**
 * Options a client sent with `sessions.sendMessage`, minus the ones only the server may set: `hidden`
 * (no renderer client uses it: it drives a turn without a visible bubble) and `teamReport` (marks a
 * message as delegated work's report instead of the user's own text). Dropped silently.
 */
export function sanitizeClientSendOptions(options: SendMessageOptions | undefined): SendMessageOptions | undefined {
  if (!options || typeof options !== 'object') return undefined
  const { hidden: _hidden, teamReport: _teamReport, ...allowed } = options as SendMessageOptions & { teamReport?: unknown }
  return allowed
}

export function cleanupSessionFileWatchForClient(clientId: string): void {
  const state = clientSessionWatches.get(clientId)
  if (!state) return

  if (state.debounceTimer) {
    clearTimeout(state.debounceTimer)
    state.debounceTimer = null
  }

  state.watcher.close()
  clientSessionWatches.delete(clientId)
}

// Recursive directory scanner for session files
// Filters out internal files (session.jsonl) and hidden files (. prefix)
// Returns only non-empty directories
async function scanSessionDirectory(dirPath: string, rootPath = dirPath): Promise<import('@craft-agent/shared/protocol').SessionFile[]> {
  const { readdir, stat } = await import('fs/promises')
  const entries = await readdir(dirPath, { withFileTypes: true })
  const files: import('@craft-agent/shared/protocol').SessionFile[] = []

  for (const entry of entries) {
    // Skip internal and hidden files
    if (isSessionPersistenceFile(entry.name.toLowerCase()) || entry.name.startsWith('.')) continue

    const fullPath = join(dirPath, entry.name)

    if (entry.isDirectory()) {
      // Recursively scan subdirectory
      const children = await scanSessionDirectory(fullPath, rootPath)
      // Only include non-empty directories
      if (children.length > 0) {
        files.push({
          name: entry.name,
          relativePath: relative(rootPath, fullPath).split(sep).join('/'),
          path: fullPath,
          type: 'directory',
          children,
        })
      }
    } else {
      const stats = await stat(fullPath)
      files.push({
        name: entry.name,
        relativePath: relative(rootPath, fullPath).split(sep).join('/'),
        path: fullPath,
        type: 'file',
        size: stats.size,
      })
    }
  }

  // Sort: directories first, then alphabetically
  return files.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1
    return a.name.localeCompare(b.name)
  })
}

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.sessions.GET,
  RPC_CHANNELS.sessions.LIST_SDK_RECOVERY,
  RPC_CHANNELS.sessions.GET_SDK_RECOVERY_STATUS,
  RPC_CHANNELS.sessions.PREVIEW_SDK_RECOVERY,
  RPC_CHANNELS.sessions.RECOVER_SDK_SESSION,
  RPC_CHANNELS.sessions.GET_UNREAD_SUMMARY,
  RPC_CHANNELS.sessions.GET_PROVIDER_USAGE,
  RPC_CHANNELS.sessions.MARK_ALL_READ,
  RPC_CHANNELS.sessions.CREATE,
  RPC_CHANNELS.sessions.DELETE,
  RPC_CHANNELS.sessions.GET_MESSAGES,
  RPC_CHANNELS.sessions.GET_METADATA,
  RPC_CHANNELS.sessions.BROWSER_PANE_ACCESS,
  RPC_CHANNELS.sessions.RUN_UTILITY_COMPLETION,
  RPC_CHANNELS.sessions.SEND_MESSAGE,
  RPC_CHANNELS.sessions.CANCEL,
  RPC_CHANNELS.sessions.KILL_SHELL,
  RPC_CHANNELS.sessions.GET_BACKGROUND_TASK_OUTPUT,
  RPC_CHANNELS.sessions.STOP_BACKGROUND_TASK,
  RPC_CHANNELS.sessions.RESPOND_TO_PERMISSION,
  RPC_CHANNELS.sessions.GET_PENDING_PERMISSIONS,
  RPC_CHANNELS.sessions.RESPOND_TO_CREDENTIAL,
  RPC_CHANNELS.sessions.COMMAND,
  RPC_CHANNELS.sessions.GET_PENDING_PLAN_EXECUTION,
  RPC_CHANNELS.sessions.GET_PERMISSION_MODE_STATE,
  RPC_CHANNELS.sessions.SEARCH_CONTENT,
  RPC_CHANNELS.sessions.GET_FILES,
  RPC_CHANNELS.sessions.READ_FILE_PREVIEW,
  RPC_CHANNELS.sessions.GET_NOTES,
  RPC_CHANNELS.sessions.SET_NOTES,
  RPC_CHANNELS.sessions.WATCH_FILES,
  RPC_CHANNELS.sessions.UNWATCH_FILES,
  RPC_CHANNELS.sessions.EXPORT,
  RPC_CHANNELS.sessions.IMPORT,
  RPC_CHANNELS.sessions.EXPORT_REMOTE_TRANSFER,
  RPC_CHANNELS.sessions.IMPORT_REMOTE_TRANSFER,
] as const

/**
 * Session commands a connection may run on a private session while Private is locked for it: list
 * mechanics that neither read nor send the session's content. Everything else is refused with
 * PRIVATE_LOCKED (deny by default, so a new command is guarded until it is listed here).
 */
const COMMANDS_ALLOWED_WHILE_PRIVATE_LOCKED: ReadonlySet<string> = new Set([
  'flag', 'unflag', 'archive', 'unarchive', 'setSessionStatus', 'markRead', 'markUnread',
  'setActiveViewing', 'setLabels', 'setProjectId', 'restoreProjectIds', 'setKanbanColumn',
  // Revoking a share only takes content off the viewer
  'revokeShare',
])

export function registerSessionsHandlers(server: RpcServer, deps: HandlerDeps): void {
  const { sessionManager, platform } = deps
  const log = platform.logger
  const privateUnlocks = deps.privateUnlocks ?? defaultPrivateUnlocks
  /** PRIVATE_LOCKED unless this connection may see the session (no-op for a non-private or unknown one). */
  const guardSession = (ctx: { clientId: string }, sessionId: string) =>
    assertCanSeeSession(ctx, sessionManager.getSessionSnapshot(sessionId), privateUnlocks)
  const privatePolicyAuthority = (ctx: RequestContext) => {
    let first: string | undefined
    return (workspaceId: string, slug: string, model: string) => {
    if (!managedPiHostReadiness().ready) throw new Error('Private policy admission is unavailable')
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace || workspace.id !== workspaceId) throw new Error('Private policy consent is unavailable or expired')
    if (!privateUnlocks.isUnlocked(ctx.clientId, workspaceId)) throw privateLockedError()
    if (!hasManagedPiConsent(ctx, workspaceId, workspace.rootPath, slug, model)) {
      throw new Error('Private policy consent is unavailable or expired')
    }
    const binding = JSON.stringify(managedPiBinding(ctx, workspaceId, workspace.rootPath, slug))
    if (first !== undefined && first !== binding) throw new Error('Private policy consent changed')
    first = binding
    }
  }
  const musePolicyAuthority = (ctx: RequestContext, scope: LocalNativeWorkspaceAuthority | undefined,
    selection?: { receiptId: unknown }) => {
    let first: string | undefined
    return (workspaceId: string, slug: string, model: string) => {
      const provider = getLlmConnection(slug)?.providerType
      if ((provider !== 'muse' && provider !== 'codex' && provider !== 'antigravity') || !standardDirectAdmissionReady(provider)) throw new Error('Private direct admission is unavailable')
      const workspace = getWorkspaceByNameOrId(workspaceId)
      const attachment = ctx.workspaceAttachment
      if (!workspace || workspace.id !== workspaceId || !attachment || !privateUnlocks.isUnlocked(ctx.clientId, workspaceId)) {
        throw privateLockedError()
      }
      const binding = directConsentBinding(ctx, scope, workspaceId, workspace.rootPath, slug, model, provider)
      if (!binding || !attachmentConsent.has(attachment, binding)) throw new Error('Private Muse consent is unavailable or expired')
      if (selection && (typeof selection.receiptId !== 'string' || selection.receiptId.length !== 43 ||
          attachmentConsent.receiptId(attachment, binding) !== selection.receiptId)) {
        throw new Error('Private consent selection is unavailable or expired')
      }
      const current = JSON.stringify(binding)
      if (first !== undefined && first !== current) throw new Error('Private Muse consent changed')
      first = current
    }
  }
  // Resolve from the authenticated transport, never from renderer arguments.
  const recoveryAccess = (ctx: { workspaceId?: string | null; webContentsId?: number | null; clientId: string }) => {
    const workspaceId = ctx.workspaceId ?? (ctx.webContentsId != null ? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId) : undefined)
    if (!workspaceId) throw new Error('Workspace unavailable')
    return { workspaceId, canReadPrivate: () => privateUnlocks.isUnlocked(ctx.clientId, workspaceId) }
  }
  server.handle(RPC_CHANNELS.sessions.LIST_SDK_RECOVERY, async ctx => {
    const { workspaceId, canReadPrivate } = recoveryAccess(ctx)
    return sessionManager.listSdkRecovery(workspaceId, canReadPrivate)
  })
  server.handle(RPC_CHANNELS.sessions.GET_SDK_RECOVERY_STATUS, async (ctx, id: string) => {
    const { workspaceId, canReadPrivate } = recoveryAccess(ctx)
    if (typeof id !== 'string' || !id || id.length > 200) throw new Error('Invalid session ID')
    return sessionManager.getSdkRecoveryStatus(workspaceId, id, canReadPrivate)
  })
  server.handle(RPC_CHANNELS.sessions.PREVIEW_SDK_RECOVERY, async (ctx, id: string) => {
    const { workspaceId, canReadPrivate } = recoveryAccess(ctx)
    return sessionManager.previewSdkRecovery(workspaceId, id, canReadPrivate)
  })
  server.handle(RPC_CHANNELS.sessions.RECOVER_SDK_SESSION, async (ctx, id: string) => {
    const { workspaceId, canReadPrivate } = recoveryAccess(ctx)
    return sessionManager.recoverSdkSession(workspaceId, id, canReadPrivate)
  })
  // Get all sessions for the calling window's workspace
  // Waits for initialization to complete so sessions are never returned empty during startup
  server.handle(RPC_CHANNELS.sessions.GET, async (ctx) => {
    try {
      await sessionManager.waitForSessionsLoaded()
    } catch (error) {
      log.error('GET_SESSIONS continuing after initialization failure:', error)
    }
    const end = perf.start('rpc.getSessions')
    const windowWorkspaceId = ctx.webContentsId != null
      ? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId)
      : undefined
    const workspaceId = ctx.workspaceId ?? windowWorkspaceId
    // Private sessions this connection hasn't unlocked come back redacted (privateLocked: true)
    const sessions = sessionManager.getSessions(workspaceId ?? undefined)
      .map(session => sessionForViewer(ctx, session, privateUnlocks))
    end()

    log.info('[sessions:get] result', {
      ctxWorkspaceId: ctx.workspaceId,
      webContentsId: ctx.webContentsId,
      windowWorkspaceId,
      resolvedWorkspaceId: workspaceId,
      returnedCount: sessions.length,
      returnedWorkspaceIds: sessionWorkspaceDistribution(sessions),
      returnedIds: summarizeIds(sessions.map(s => s.id)),
    })

    return sessions
  })

  // The permission prompts still pending in the caller's workspace (#23). A client learns of prompts
  // only through `permission_request` / `permission_resolved` events, so on load and on reconnect it
  // replaces its prompts with these: one already pending before a reload shows again, and one answered
  // while it was disconnected goes away. Scoped like the event push: the connection's workspace only
  // (none resolved → nothing). A private session's prompts are held back from a connection that hasn't
  // unlocked Private, as its `permission_request` events are (private-events.ts); checking doesn't
  // slide the unlock's TTL, since this isn't a call a person makes.
  server.handle(RPC_CHANNELS.sessions.GET_PENDING_PERMISSIONS, async (ctx) => {
    try {
      await sessionManager.waitForSessionsLoaded()
    } catch (error) {
      log.error('GET_PENDING_PERMISSIONS continuing after initialization failure:', error)
    }
    const workspaceId = ctx.workspaceId
      ?? (ctx.webContentsId != null ? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId) : undefined)
    if (!workspaceId) return []
    return sessionManager.getPendingPermissionPrompts(workspaceId)
      .filter(prompt => canSeeSession(ctx, prompt, privateUnlocks))
      .map(prompt => prompt.request)
  })

  // Get unread summary across all workspaces
  server.handle(RPC_CHANNELS.sessions.GET_UNREAD_SUMMARY, async () => {
    try {
      await sessionManager.waitForSessionsLoaded()
    } catch (error) {
      log.error('GET_UNREAD_SUMMARY continuing after initialization failure:', error)
    }
    return sessionManager.getUnreadSummary()
  })

  server.handle(RPC_CHANNELS.sessions.GET_PROVIDER_USAGE, async (ctx, sessionId: string, options?: { allowSpawn?: boolean }) => {
    if (typeof sessionId !== 'string' || !sessionId) return null
    guardSession(ctx, sessionId)
    return sessionManager.getProviderUsage(sessionId, { allowSpawn: options?.allowSpawn === true })
  })

  server.handle(RPC_CHANNELS.sessions.MARK_ALL_READ, async (_ctx, workspaceId: string) => {
    return sessionManager.markAllSessionsRead(workspaceId)
  })

  // Get a single session with messages (for lazy loading)
  server.handle(RPC_CHANNELS.sessions.GET_MESSAGES, async (ctx, sessionId: string, options?: { recoveryAbsence?: boolean; witnessId?: string }) => {
    guardSession(ctx, sessionId)
    const end = perf.start('rpc.getSessionMessages')
    const session = await sessionManager.getSession(sessionId)
    end()
    if (!session && options?.recoveryAbsence === true) {
      const workspaceId = ctx.workspaceId ?? (ctx.webContentsId != null ? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId) : undefined)
      if (!workspaceId) return null
      try { await sessionManager.waitForSessionsLoaded() } catch { return null }
      // A session may have appeared while startup was in progress. Preserve the normal guard.
      guardSession(ctx, sessionId)
      if (sessionManager.getSessionSnapshot(sessionId)) return null
      const witnessId = options.witnessId
      if (typeof witnessId !== 'string' || witnessId === sessionId) return null
      const validWitness = () => {
        const witness = sessionManager.getSessionSnapshot(witnessId)
        return !!witness && witness.id === witnessId && witness.workspaceId === workspaceId && witness.isPrivate !== true && canSeeSession(ctx, witness, privateUnlocks)
      }
      if (!validWitness()) return null
      const workspaceRoot = await getRecoveryWorkspaceRoot(workspaceId)
      if (!workspaceRoot || !await isSessionStorageAbsent(workspaceRoot, sessionId, witnessId)) return null
      const witnessPath = sessionManager.getSessionPath(witnessId)
      if (!witnessPath) return null
      try {
        if (await realpath(witnessPath) !== await realpath(join(workspaceRoot, 'sessions', witnessId))) return null
      } catch { return null }
      guardSession(ctx, sessionId)
      if (await getRecoveryWorkspaceRoot(workspaceId) !== workspaceRoot) return null
      if (sessionManager.getSessionSnapshot(sessionId) || !validWitness() || sessionManager.getSessionPath(witnessId) !== witnessPath) return null
      return { recoveryStatus: 'absent' as const }
    }
    return session
  })

  // One session's metadata without its messages (cheap, unlike GET_MESSAGES); null for an unknown id
  server.handle(RPC_CHANNELS.sessions.GET_METADATA, async (ctx, sessionId: string) => {
    try {
      await sessionManager.waitForSessionsLoaded()
    } catch (error) {
      log.error('GET_METADATA continuing after initialization failure:', error)
    }
    return sessionForViewer(ctx, sessionManager.getSessionSnapshot(sessionId), privateUnlocks)
  })

  // The desktop mirror asks on the viewer's own remote connection. Return only
  // the visible IDs in that connection's workspace and never slide the unlock.
  server.handle(RPC_CHANNELS.sessions.BROWSER_PANE_ACCESS, async (ctx, ids: unknown) => {
    if (!ctx.workspaceId || !Array.isArray(ids) || ids.length > 256 ||
        !await sessionsLoaded(sessionManager)) return []
    return ids.filter((id): id is string => {
      if (typeof id !== 'string') return false
      const session = sessionManager.getSessionSnapshot(id)
      return !!session && session.workspaceId === ctx.workspaceId && canSeeSession(ctx, session, privateUnlocks)
    })
  })

  // Create a new session
  server.handle(RPC_CHANNELS.sessions.CREATE, async (ctx, workspaceId: string, options?: import('@craft-agent/shared/protocol').CreateSessionOptions) => {
    const directAccountSnapshot = captureNativeAccount(options?.windowsDirect?.provider)
    if (directAccountSnapshot?.busy) throw new Error('Windows direct provider account is busy')
    const end = perf.start('rpc.createSession', { workspaceId })
    if (options?.branchFromSessionId !== undefined || options?.branchFromMessageId !== undefined) {
      if (typeof options.branchFromSessionId !== 'string' || typeof options.branchFromMessageId !== 'string' || !options.branchFromMessageId) throw new Error('Invalid branch request')
      validateSessionId(options.branchFromSessionId)
    }
    await sessionManager.waitForSessionsLoaded()
    if (options?.isPrivate === true || typeof options?.taskSlug === 'string') {
      const workspace = getWorkspaceByNameOrId(workspaceId)
      if (options.isPrivate === true || (workspace && options.taskSlug && isTaskPrivate(workspace.rootPath, options.taskSlug))) {
        assertCanSeeSession(ctx, { workspaceId: workspace?.id ?? workspaceId, isPrivate: true }, privateUnlocks)
      }
      // A client-selected private task slug is no more authority to mint Legacy than a parent ID.
      if (managedPiHostReadiness().ready && workspace && options.taskSlug && isTaskPrivate(workspace.rootPath, options.taskSlug)) {
        throw new Error('Private policy continuation is unavailable')
      }
    }
    for (const sourceId of [options?.parentSessionId]) {
      if (typeof sourceId === 'string' && sourceId) {
        guardSession(ctx, sourceId)
        // A client-selected parent is not authority to mint another Legacy Private session.
        if (managedPiHostReadiness().ready && sessionManager.getSessionSnapshot(sourceId)?.isPrivate === true) {
          throw new Error('Private policy continuation is unavailable')
        }
      }
    }
    const authorizeBranchSource = (id: string) => {
      validateSessionId(id)
      const workspace = getWorkspaceByNameOrId(workspaceId)
      const source = sessionManager.getSessionSnapshot(id)
      if (!workspace || !source || source.workspaceId !== workspace.id ||
          (source.sessionFolderPath && sessionManager.getPendingBranchFolders().includes(source.sessionFolderPath))) throw new Error('Invalid branch source')
      assertCanSeeSession(ctx, source, privateUnlocks)
    }
    if (options?.branchFromSessionId !== undefined || options?.branchFromMessageId !== undefined) {
      if (typeof options.branchFromSessionId !== 'string' || typeof options.branchFromMessageId !== 'string' || !options.branchFromMessageId) throw new Error('Invalid branch request')
      authorizeBranchSource(options.branchFromSessionId)
    }
    const nativeWorkspaceAuthority = options?.windowsDirect && process.platform === 'win32'
      ? bindLocalNativeWorkspace(ctx, (request, id) => request.webContentsId !== null &&
        deps.ownsLocalNativeSetupConnection?.(request.webContentsId, request.clientId, id) === true)
      : undefined
    const session = await sessionManager.createSession(workspaceId, options, { emitCreatedEvent: false, wireRequest: true, authorizeBranchSource,
      ...(directAccountSnapshot && { directAccountSnapshot }),
      authorizePrivatePolicy: privatePolicyAuthority(ctx), ...(nativeWorkspaceAuthority && { nativeWorkspaceAuthority,
        authorizeMusePolicy: musePolicyAuthority(ctx, nativeWorkspaceAuthority,
          options?.isPrivate === true ? { receiptId: options.windowsDirect?.consentReceiptId } : undefined) }) })
    // The caller adds the session from this return value (App.tsx handleCreateSession), so it skips
    // the announcement and its hydrate round-trip; every other client of the workspace (another
    // window, Crafty, another device on this server) needs it to list the session.
    sessionManager.notifySessionCreated(workspaceId, session.id, { exclude: ctx.clientId })
    end()
    return sessionForViewer(ctx, session, privateUnlocks)
  })

  // One completion outside any session (Crafty's Rewrite and Translate): nothing is stored. A client
  // can already run whole turns, so this adds no capability; the cap only keeps out runaway input.
  server.handle(RPC_CHANNELS.sessions.RUN_UTILITY_COMPLETION, async (
    _ctx,
    workspaceId: string,
    prompt: string,
    options?: { llmConnection?: unknown; model?: unknown },
  ) => {
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('The prompt is empty.')
    if (prompt.length > MAX_UTILITY_PROMPT_CHARS) {
      throw new Error(`The prompt is too long (over ${MAX_UTILITY_PROMPT_CHARS} characters).`)
    }
    const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined)
    return sessionManager.runUtilityCompletion(workspaceId, prompt, {
      llmConnection: text(options?.llmConnection),
      model: text(options?.model),
    })
  })

  // Delete a session
  server.handle(RPC_CHANNELS.sessions.DELETE, async (ctx, sessionId: string) => {
    // A locked connection can't delete a private session it can't see (#14)
    guardSession(ctx, sessionId)
    return sessionManager.deleteSession(sessionId)
  })

  // Send a message to a session (with optional file attachments).
  //
  // Behavior:
  //   - Awaits until the user message is persisted to disk and admitted
  //     (queued, steered, or its turn has started), then returns
  //     `{ accepted: true, messageId }`. This guarantees the message survives
  //     a mid-stream crash (#616).
  //   - The actual model-streaming work continues in the background; results
  //     flow back via SESSION_EVENT as before.
  //   - Pre-persist errors (session not found, etc.) reject the RPC so the
  //     caller can show a synchronous error.
  //   - Post-persist errors (model API failures, etc.) are routed via the
  //     event stream as today.
  // attachments: FileAttachment[] for Claude (has content), storedAttachments: StoredAttachment[] for persistence (has thumbnailBase64)
  const localWorkspaceAuthority = (ctx: RequestContext) =>
    bindLocalNativeWorkspace(ctx, (request, workspaceId) =>
      request.webContentsId !== null &&
      deps.ownsLocalNativeSetupConnection?.(request.webContentsId, request.clientId, workspaceId) === true)
  const nativeWorkspaceAuthority = (ctx: RequestContext) =>
    process.platform === 'win32' ? localWorkspaceAuthority(ctx) : undefined
  const authorizeNativeControl = (ctx: RequestContext, sessionId: string, action: 'stop' | 'approve' = 'approve') => {
    if (sessionManager.canControlNativeTurn?.(sessionId, nativeWorkspaceAuthority(ctx), action) === false) {
      throw new Error('This Windows native turn requires its owning desktop workspace.')
    }
  }

  server.handle(RPC_CHANNELS.sessions.SEND_MESSAGE, async (ctx, sessionId: string, message: string, attachments?: FileAttachment[], storedAttachments?: StoredAttachment[], rawOptions?: SendMessageOptions) => {
    // Only the server itself marks a message hidden or as a team report, never a client (#21)
    const options = sanitizeClientSendOptions(rawOptions)
    // Claim uploaded files before guarding the send so a privacy refusal can roll them back.
    const callerClientId = ctx.clientId
    const nativeAuthority = nativeWorkspaceAuthority(ctx)
    const uploads = claimPublicUploads(sessionManager, callerClientId, sessionId, storedAttachments)
    let privacyDenied = false
    const publicOnly = options?.publicSessionOnly === true || !!uploads
    const explicitDelivery = options?.delivery !== undefined
    // Explicit delivery uses the same connection's current PIN entitlement at each admission check.
    const authorizeAdmission = publicOnly || explicitDelivery
      ? () => {
          const session = sessionManager.getSessionSnapshot(sessionId)
          if (publicOnly && (!session || session.isPrivate === true)) {
            privacyDenied = true
            throw new Error('Session not available.')
          }
          if (explicitDelivery) assertCanSeeSession({ clientId: callerClientId }, session, privateUnlocks)
        }
      : undefined
    try {
      authorizeAdmission?.()
      if (!explicitDelivery) guardSession(ctx, sessionId)
    } catch (error) {
      uploads?.finish(privacyDenied)
      throw error
    }

    return await new Promise<{ accepted: true; messageId: string }>((resolve, reject) => {
      let acked = false
      const onAck = (messageId: string) => {
        if (!acked) {
          acked = true
          uploads?.finish(false)
          resolve({ accepted: true, messageId })
        }
      }

      sessionManager
        .sendMessage(sessionId, message, attachments, storedAttachments, options, undefined, undefined, onAck, {
          callerClientId,
          authorizePrivatePolicy: privatePolicyAuthority(ctx),
          ...(nativeAuthority && { authorizeMusePolicy: musePolicyAuthority(ctx, nativeAuthority) }),
          ...(nativeAuthority && { nativeWorkspaceAuthority: nativeAuthority }),
          ...(authorizeAdmission && { authorizeAdmission }),
          authorizeProtectedContext: () => {
            const session = sessionManager.getSessionSnapshot(sessionId)
            if (!ctx.workspaceId || session?.workspaceId !== ctx.workspaceId) {
              throw new Error('Session unavailable in this workspace')
            }
            authorizeAdmission?.()
            guardSession(ctx, sessionId)
          },
        })
        .then(() => {
          // sendMessage finished without firing onAck — should not happen in
          // practice (every code path that creates a user message acks).
          // Treat as a defensive failure rather than silently dropping.
          if (!acked) {
            acked = true
            uploads?.finish(privacyDenied)
            reject(new Error('sendMessage completed without persisting a user message'))
          }
        })
        .catch(err => {
          log.error('Error in sendMessage:', err)
          if (!acked) {
            // Pre-persist error — surface synchronously to the caller.
            acked = true
            uploads?.finish(privacyDenied)
            reject(err)
            return
          }
          // Post-persist error — route via the event stream as today.
          pushTyped(server, RPC_CHANNELS.sessions.EVENT, { to: 'client', clientId: callerClientId }, {
            type: 'error',
            sessionId,
            error: err instanceof Error ? err.message : 'Unknown error'
          } as SessionEvent)
          pushTyped(server, RPC_CHANNELS.sessions.EVENT, { to: 'client', clientId: callerClientId }, {
            type: 'complete',
            sessionId
          } as SessionEvent)
        })
    })
  })

  // Cancel processing
  server.handle(RPC_CHANNELS.sessions.CANCEL, async (ctx, sessionId: string, silent?: boolean) => {
    const session = sessionManager.getSessionSnapshot(sessionId)
    if (session?.privacyMode !== undefined && !session.windowsDirectRoute) guardSession(ctx, sessionId)
    authorizeNativeControl(ctx, sessionId, 'stop')
    return sessionManager.cancelProcessing(sessionId, silent, 'user', nativeWorkspaceAuthority(ctx))
  })

  // Background tasks: what one has written so far (the task chip's card), and stopping one.
  // `sessions:killShell` is the older name of the stop channel (shells only).
  server.handle(RPC_CHANNELS.sessions.GET_BACKGROUND_TASK_OUTPUT, async (ctx, sessionId: string, taskId: string, kind?: 'agent' | 'shell' | 'workflow') => {
    guardSession(ctx, sessionId)
    return sessionManager.getBackgroundTaskOutput(sessionId, taskId, kind)
  })
  server.handle(RPC_CHANNELS.sessions.STOP_BACKGROUND_TASK, async (_ctx, sessionId: string, taskId: string) => {
    if (sessionManager.getSessionSnapshot(sessionId)?.windowsDirectRoute) throw new Error('Windows direct background control is unavailable')
    return sessionManager.stopBackgroundTask(sessionId, taskId)
  })
  server.handle(RPC_CHANNELS.sessions.KILL_SHELL, async (_ctx, sessionId: string, shellId: string) => {
    if (sessionManager.getSessionSnapshot(sessionId)?.windowsDirectRoute) throw new Error('Windows direct background control is unavailable')
    return sessionManager.stopBackgroundTask(sessionId, shellId)
  })

  // Respond to a permission request (bash command approval)
  // Returns true if the response was delivered, false if agent/session is gone
  server.handle(RPC_CHANNELS.sessions.RESPOND_TO_PERMISSION, async (ctx, sessionId: string, requestId: string, allowed: boolean, alwaysAllow: boolean) => {
    guardSession(ctx, sessionId)
    authorizeNativeControl(ctx, sessionId)
    return sessionManager.respondToPermission(sessionId, requestId, allowed,
      sessionManager.getSessionSnapshot(sessionId)?.windowsDirectRoute ? false : alwaysAllow, undefined, nativeWorkspaceAuthority(ctx))
  })

  // Respond to a credential request (secure auth input)
  // Returns true if the response was delivered, false if agent/session is gone
  server.handle(RPC_CHANNELS.sessions.RESPOND_TO_CREDENTIAL, async (ctx, sessionId: string, requestId: string, response: import('@craft-agent/shared/protocol').CredentialResponse) => {
    guardSession(ctx, sessionId)
    if (sessionManager.getSessionSnapshot(sessionId)?.windowsDirectRoute) throw new Error('Windows direct credential responses are unavailable')
    return sessionManager.respondToCredential(sessionId, requestId, response)
  })

  // ==========================================================================
  // Consolidated Command Handlers
  // ==========================================================================

  // Session commands - consolidated handler for session operations
  server.handle(RPC_CHANNELS.sessions.COMMAND, async (
    ctx,
    sessionId: string,
    command: import('@craft-agent/shared/protocol').SessionCommand
  ) => {
    // A locked connection may only run list mechanics on a private session. Moving one out of
    // Private (setPrivate false), sharing it, reading its plan/files or changing how it runs all
    // need this connection to have unlocked Private for the session's workspace.
    if (!COMMANDS_ALLOWED_WHILE_PRIVATE_LOCKED.has(command?.type)) guardSession(ctx, sessionId)
    switch (command.type) {
      case 'flag':
        return sessionManager.flagSession(sessionId)
      case 'unflag':
        return sessionManager.unflagSession(sessionId)
      case 'archive':
        return sessionManager.archiveSession(sessionId)
      case 'unarchive':
        return sessionManager.unarchiveSession(sessionId)
      case 'rename':
        return sessionManager.renameSession(sessionId, command.name)
      case 'setSessionStatus':
        return sessionManager.setSessionStatus(sessionId, command.state)
      case 'markRead':
        return sessionManager.markSessionRead(sessionId)
      case 'markUnread':
        return sessionManager.markSessionUnread(sessionId)
      case 'dismissFailedStatus':
        // Not in COMMANDS_ALLOWED_WHILE_PRIVATE_LOCKED: a locked connection never sees a private session as failed
        return sessionManager.dismissFailedStatus(sessionId)
      case 'setActiveViewing':
        // Track which session user is actively viewing (for unread state machine)
        return sessionManager.setActiveViewingSession(sessionId, command.workspaceId)
      case 'setPermissionMode':
        // An unknown mode would fall through to Explore's checks in shouldAllowToolInMode.
        if (!isPermissionMode(command.mode)) {
          throw new Error(`Invalid permission mode: ${String(command.mode)}. Valid values: ${PERMISSION_MODE_ORDER.join(', ')}`)
        }
        return sessionManager.setSessionPermissionMode(sessionId, command.mode)
      case 'setThinkingLevel':
        // Validate thinking level before passing to session manager
        if (!isValidThinkingLevel(command.level)) {
          throw new Error(`Invalid thinking level: ${command.level}. Valid values: ${VALID_THINKING_LEVELS_LIST}`)
        }
        return sessionManager.setSessionThinkingLevel(sessionId, command.level)
      case 'setTeam':
        return sessionManager.setSessionTeam(sessionId, typeof command.teamSlug === 'string' && command.teamSlug ? command.teamSlug : null)
      case 'setPrivate':
        if (typeof command.isPrivate !== 'boolean') throw new Error('setPrivate expects isPrivate: boolean')
        if (!managedPiHostReadiness().ready && command.privacyMode !== undefined) throw new Error('Private policy transition is unavailable')
        if (command.privacyMode !== undefined && command.privacyMode !== 'standard') throw new Error('Strict Private is unavailable')
        if (managedPiHostReadiness().ready && command.isPrivate && (!sessionManager.getSessionSnapshot(sessionId)?.isPrivate || sessionManager.getSessionSnapshot(sessionId)?.privacyMode === 'standard')) {
          return sessionManager.setSessionPrivateStandard(sessionId, privatePolicyAuthority(ctx), command.privacyMode)
        }
        if (command.privacyMode !== undefined) throw new Error('Private policy transition is unavailable')
        return sessionManager.setSessionPrivate(sessionId, command.isPrivate, command.isPrivate ? undefined : id => guardSession(ctx, id))
      case 'getMediaChoices':
        return sessionManager.getSessionMediaChoices(sessionId)
      case 'setMediaModel':
        return sessionManager.setSessionMediaModel(sessionId, command.role, command.choice ?? null)
      case 'setCodingMode':
        if (typeof command.enabled !== 'boolean') {
          throw new Error(`Invalid coding mode value: ${String(command.enabled)}. Expected a boolean`)
        }
        return sessionManager.setSessionCodingMode(sessionId, command.enabled)
      case 'continueInNewSession': {
        const attachment = ctx.workspaceAttachment
        const workspaceId = ctx.workspaceId
        return sessionManager.continueSessionInNewSession(sessionId, command.codingMode === true, targetId => {
          if (attachment && (attachment.signal.aborted || !workspaceId || ctx.workspaceId !== workspaceId ||
              ctx.workspaceAttachment?.signal !== attachment.signal || sessionManager.getSessionSnapshot(sessionId)?.workspaceId !== workspaceId ||
              (targetId && sessionManager.getSessionSnapshot(targetId)?.workspaceId !== workspaceId))) throw new Error('Workspace attachment required')
          guardSession(ctx, sessionId)
          if (targetId) guardSession(ctx, targetId)
        }, attachment?.signal)
      }
      case 'previewCodexContinuation':
      case 'confirmCodexContinuation': {
        const authority = localWorkspaceAuthority(ctx)
        if (!authority) throw new Error('Codex continuation requires the owning desktop workspace.')
        const owner = JSON.stringify([ctx.clientId, authority.workspaceId, authority.attachmentId, authority.registrationEpoch])
        if (command.type === 'previewCodexContinuation') {
          return sessionManager.previewCodexContinuation(sessionId, owner, authority)
        }
        return sessionManager.confirmCodexContinuation(sessionId, owner, authority, command.offerId, command.selected, command.prompt)
      }
      case 'updateWorkingDirectory':
        return sessionManager.updateWorkingDirectory(sessionId, command.dir)
      case 'setSources':
        return sessionManager.setSessionSources(sessionId, command.sourceSlugs)
      case 'setLabels':
        return sessionManager.setSessionLabels(sessionId, command.labels)
      case 'setProjectId': {
        // Checked here: the wire can carry anything (a string was once spread into characters)
        const [, ...additionalSessionIds] = projectMoveSelection(sessionId, command.additionalSessionIds)
        return sessionManager.setSessionProjectId(sessionId, projectMoveDestination(command.projectId), additionalSessionIds)
      }
      case 'restoreProjectIds':
        return sessionManager.restoreSessionProjects(sessionId, projectRestoreStates(command.sessions))
      case 'setKanbanColumn':
        return sessionManager.setKanbanColumn(sessionId, command.column)
      case 'showInFinder': {
        const sessionPath = sessionManager.getSessionPath(sessionId)
        if (sessionPath) {
          deps.platform.showItemInFolder?.(sessionPath)
        }
        return
      }
      case 'copyPath': {
        // Return the session folder path for copying to clipboard
        const sessionPath = sessionManager.getSessionPath(sessionId)
        return sessionPath ? { success: true, path: sessionPath } : { success: false }
      }
      case 'shareToViewer':
        return sessionManager.shareToViewer(sessionId)
      case 'updateShare':
        return sessionManager.updateShare(sessionId)
      case 'revokeShare':
        return sessionManager.revokeShare(sessionId)
      case 'refreshTitle':
        log.info(`IPC: refreshTitle received for session ${sessionId}`)
        return sessionManager.refreshTitle(sessionId)
      // Connection selection, including an explicit compatible account switch
      case 'setConnection':
        log.info(`IPC: setConnection received for session ${sessionId}, connection: ${command.connectionSlug}`)
        return sessionManager.setSessionConnection(sessionId, command.connectionSlug, command.switchAccount)
      // Pending plan execution (Accept & Compact flow)
      case 'setPendingPlanExecution':
        return sessionManager.setPendingPlanExecution(sessionId, command.planPath, command.draftInputSnapshot)
      case 'markCompactionComplete':
        return sessionManager.markCompactionComplete(sessionId)
      case 'markPendingPlanExecutionDispatched':
        return sessionManager.markPendingPlanExecutionDispatched(sessionId)
      case 'clearPendingPlanExecution':
        return sessionManager.clearPendingPlanExecution(sessionId)
      case 'addAnnotation':
        return sessionManager.addMessageAnnotation(sessionId, command.messageId, command.annotation)
      case 'removeAnnotation':
        return sessionManager.removeMessageAnnotation(sessionId, command.messageId, command.annotationId)
      case 'updateAnnotation':
        return sessionManager.updateMessageAnnotation(sessionId, command.messageId, command.annotationId, command.patch)
      default: {
        const _exhaustive: never = command
        throw new Error(`Unknown session command: ${JSON.stringify(command)}`)
      }
    }
  })

  // Get pending plan execution state (for reload recovery)
  server.handle(RPC_CHANNELS.sessions.GET_PENDING_PLAN_EXECUTION, async (
    ctx,
    sessionId: string
  ) => {
    guardSession(ctx, sessionId)
    return sessionManager.getPendingPlanExecution(sessionId)
  })

  // Get authoritative permission mode diagnostics for renderer reconciliation
  server.handle(RPC_CHANNELS.sessions.GET_PERMISSION_MODE_STATE, async (
    _ctx,
    sessionId: string
  ) => {
    return sessionManager.getSessionPermissionModeState(sessionId)
  })

  // ============================================================
  // Session Content Search
  // ============================================================

  // Search session content using ripgrep
  // Private sessions are searched only when the caller asks for them (options.includePrivate, the
  // unlocked Private list) AND this connection has Private unlocked for the workspace. Otherwise
  // their folders are excluded from the ripgrep run itself, not just filtered from the results.
  server.handle(RPC_CHANNELS.sessions.SEARCH_CONTENT, async (ctx, workspaceId: string, query: string, searchId?: string, options?: SessionSearchOptions) => {
    const id = searchId || Date.now().toString(36)
    log.info('[search]','ipc:request', { searchId: id, query })

    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) {
      log.warn('SEARCH_SESSIONS: Workspace not found:', workspaceId)
      return []
    }

    const { searchSessions } = await import('@craft-agent/server-core/services')
    const { getWorkspaceSessionsPath } = await import('@craft-agent/shared/workspaces')

    const sessionsDir = getWorkspaceSessionsPath(workspace.rootPath)
    log.debug(`SEARCH_SESSIONS: Searching "${query}" in ${sessionsDir}`)

    // Which sessions are private is only known once the session map is loaded: wait for it, and
    // don't search at all if it couldn't load (every private folder would be scanned)
    if (!(await sessionsLoaded(sessionManager))) {
      log.warn('[search]', 'sessions not loaded; refusing content search', { searchId: id })
      return []
    }
    const workspaceSessions = sessionManager.getSessions(workspace.id)
    const includePrivate = options?.includePrivate === true && privateUnlocks.isUnlocked(ctx.clientId, workspace.id)
    if (includePrivate) privateUnlocks.touch(ctx.clientId, workspace.id)
    const excludeSessionIds = includePrivate
      ? []
      : workspaceSessions.filter(s => s.isPrivate === true).map(s => s.id)

    const results = await searchSessions(query, sessionsDir, {
      timeout: 5000,
      maxMatchesPerSession: 3,
      maxSessions: 50,
      searchId: id,
      excludeSessionIds,
    })

    // Filter out hidden sessions (e.g., mini edit sessions) and, again, any private session this
    // connection can't see (one moved into Private while ripgrep ran)
    const allSessions = sessionManager.getSessions()
    const hiddenSessionIds = new Set(
      allSessions.filter(s => s.hidden).map(s => s.id)
    )
    const lockedPrivateIds = new Set(
      allSessions.filter(s => s.isPrivate === true && (!includePrivate || !canSeeSession(ctx, s, privateUnlocks))).map(s => s.id)
    )
    const filteredResults = results.filter(r => !hiddenSessionIds.has(r.sessionId) && !lockedPrivateIds.has(r.sessionId))

    log.info('[search]','ipc:response', { searchId: id, resultCount: filteredResults.length, totalFound: results.length })
    return filteredResults
  })

  // ============================================================
  // Session Info Panel (files, notes, file watching)
  // ============================================================

  // Get files in session directory (recursive tree structure)
  server.handle(RPC_CHANNELS.sessions.GET_FILES, async (ctx, sessionId: string) => {
    guardSession(ctx, sessionId)
    const sessionPath = sessionManager.getSessionPath(sessionId)
    if (!sessionPath) return []

    try {
      return await scanSessionDirectory(sessionPath)
    } catch (error) {
      log.error('Failed to get session files:', error)
      return []
    }
  })

  server.handle(RPC_CHANNELS.sessions.READ_FILE_PREVIEW, async (ctx, sessionId: string, relativePath: string, maxSize = 64) => {
    const missing = () => new Error('File not found')
    const workspaceId = ctx.workspaceId ?? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId!)
    const authorizeSession = () => {
      const session = sessionManager.getSessionSnapshot(sessionId)
      if (!session || !workspaceId || session.workspaceId !== workspaceId) throw missing()
      assertCanSeeSession(ctx, session, privateUnlocks)
    }
    authorizeSession()
    if (typeof relativePath !== 'string' || !relativePath || isAbsolute(relativePath) || relativePath.includes('\\') || /^[a-zA-Z]:/.test(relativePath) || relativePath.split(/[\\/]/).some(part => !part || part === '.' || part === '..' || part.startsWith('.') || isSessionPersistenceFile(part.toLowerCase()))) throw missing()
    const sessionPath = sessionManager.getSessionPath(sessionId)
    if (!sessionPath) throw missing()
    try {
      validateSessionId(sessionId)
      const workspace = getWorkspaceByNameOrId(workspaceId!)
      if (!workspace || workspace.id !== workspaceId) throw missing()
      const sessionsPath = join(workspace.rootPath, 'sessions')
      if (resolve(sessionPath) !== resolve(sessionsPath, sessionId)) throw missing()
      const workspaceRoot = await realpath(workspace.rootPath)
      const sessionsRoot = await realpath(sessionsPath)
      if (sessionsRoot !== join(workspaceRoot, 'sessions')) throw missing()
      const root = await realpath(sessionPath)
      if (root !== join(sessionsRoot, sessionId)) throw missing()
      const size = Number.isFinite(maxSize) ? Math.max(16, Math.min(256, Math.floor(maxSize))) : 64
      const { preview, path } = await withValidatedFile(join(root, relativePath), [root], async file => {
        if (file.stats.nlink > 1) throw missing()
        const preview = await renderFilePreview(file, size, platform.imageProcessor)
        return { preview, path: file.path }
      }, async target => {
        const rel = relative(root, target)
        if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel) || rel.split(sep).some(part => part.startsWith('.') || isSessionPersistenceFile(part.toLowerCase()))) throw missing()
        await assertPathReadable(ctx, target, sessionManager, privateUnlocks)
      })
      await assertPathReadable(ctx, path, sessionManager, privateUnlocks)
      authorizeSession()
      return preview
    } catch (error) {
      if (isPrivateLockedError(error)) throw error
      throw missing()
    }
  })

  // Start watching a session directory for file changes (per client)
  server.handle(RPC_CHANNELS.sessions.WATCH_FILES, async (ctx, sessionId: string) => {
    const clientId = ctx.clientId
    guardSession(ctx, sessionId)
    cleanupSessionFileWatchForClient(clientId)

    const sessionPath = sessionManager.getSessionPath(sessionId)
    if (!sessionPath) return

    try {
      const { watch } = await import('fs')

      const state: ClientSessionWatchState = {
        watcher: null as unknown as import('fs').FSWatcher,
        sessionId,
        debounceTimer: null,
      }

      state.watcher = watch(sessionPath, { recursive: true }, (_eventType, filename) => {
        // Ignore internal files and hidden files
        if (filename && (filename.includes('session.jsonl') || filename.startsWith('.'))) {
          return
        }

        // Debounce: wait 100ms before notifying to batch rapid changes
        if (state.debounceTimer) {
          clearTimeout(state.debounceTimer)
        }

        state.debounceTimer = setTimeout(() => {
          pushTyped(server, RPC_CHANNELS.sessions.FILES_CHANGED, { to: 'client', clientId }, state.sessionId)
        }, 100)
      })

      clientSessionWatches.set(clientId, state)
    } catch (error) {
      log.error('Failed to start session file watcher:', error)
    }
  })

  // Stop watching session files for the calling client
  server.handle(RPC_CHANNELS.sessions.UNWATCH_FILES, async (ctx) => {
    cleanupSessionFileWatchForClient(ctx.clientId)
  })

  // Get session notes (reads notes.md from session directory)
  server.handle(RPC_CHANNELS.sessions.GET_NOTES, async (ctx, sessionId: string) => {
    guardSession(ctx, sessionId)
    const sessionPath = sessionManager.getSessionPath(sessionId)
    if (!sessionPath) return ''

    try {
      const notesPath = join(sessionPath, 'notes.md')
      const content = await readFile(notesPath, 'utf-8')
      return content
    } catch {
      // File doesn't exist yet - return empty string
      return ''
    }
  })

  // Set session notes (writes to notes.md in session directory)
  server.handle(RPC_CHANNELS.sessions.SET_NOTES, async (ctx, sessionId: string, content: string) => {
    guardSession(ctx, sessionId)
    const sessionPath = sessionManager.getSessionPath(sessionId)
    if (!sessionPath) {
      throw new Error(`Session not found: ${sessionId}`)
    }

    try {
      const notesPath = join(sessionPath, 'notes.md')
      await writeFile(notesPath, content, 'utf-8')
    } catch (error) {
      log.error('Failed to save session notes:', error)
      throw error
    }
  })

  // ============================================
  // Export / Import / Dispatch
  // ============================================

  // Export a session as a portable bundle
  server.handle(RPC_CHANNELS.sessions.EXPORT, async (ctx, sessionId: string) => {
    await sessionManager.waitForInit()
    const workspaceId = ctx.workspaceId ?? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId!)
    if (!workspaceId) throw new Error('No workspace context')
    guardSession(ctx, sessionId)

    const bundle = await sessionManager.exportSession(sessionId, workspaceId)
    if (!bundle) throw new Error(`Failed to export session ${sessionId}`)
    const source = sessionManager.getSessionSnapshot(sessionId)
    if (!source || source.workspaceId !== workspaceId || source.privacyMode !== undefined) throw new Error('Private policy transfer is unavailable')
    guardSession(ctx, sessionId)
    return bundle
  })

  // Import a session bundle into a target workspace
  // targetWorkspaceId is passed explicitly (not from context) so the renderer
  // can import into any workspace the server manages, not just the active one.
  const importHandler = async (_ctx: any, targetWorkspaceId: string, bundle: unknown, mode: string) => {
    await sessionManager.waitForInit()
    if (!targetWorkspaceId || typeof targetWorkspaceId !== 'string') throw new Error('targetWorkspaceId is required')
    if (mode !== 'move' && mode !== 'fork') throw new Error(`Invalid dispatch mode: ${mode}`)

    return sessionManager.importSession(targetWorkspaceId, bundle as import('@craft-agent/shared/sessions').SessionBundle, mode)
  }
  server.handle(RPC_CHANNELS.sessions.IMPORT, importHandler)
  // Also register as transferable so chunked transfer can invoke it on commit
  setTransferableHandler(RPC_CHANNELS.sessions.IMPORT, importHandler)

  // Export a session as a summarized remote-transfer payload.
  server.handle(RPC_CHANNELS.sessions.EXPORT_REMOTE_TRANSFER, async (ctx, sessionId: string) => {
    await sessionManager.waitForInit()
    const workspaceId = ctx.workspaceId ?? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId!)
    if (!workspaceId) throw new Error('No workspace context')
    const attachment = ctx.workspaceAttachment
    const authorize = () => {
      if (attachment && (attachment.signal.aborted || ctx.workspaceId !== workspaceId ||
          ctx.workspaceAttachment?.signal !== attachment.signal)) throw new Error('Workspace attachment required')
      guardSession(ctx, sessionId)
    }
    authorize()

    const payload = await sessionManager.exportRemoteSessionTransfer(sessionId, workspaceId, authorize, attachment?.signal)
    if (!payload) throw new Error(`Failed to export remote transfer for session ${sessionId}`)
    const source = sessionManager.getSessionSnapshot(sessionId)
    if (!source || source.workspaceId !== workspaceId || source.privacyMode !== undefined) throw new Error('Private policy transfer is unavailable')
    authorize()
    return payload
  })

  // Import a summarized remote-transfer payload into a target workspace.
  server.handle(RPC_CHANNELS.sessions.IMPORT_REMOTE_TRANSFER, async (_ctx, targetWorkspaceId: string, payload: import('@craft-agent/shared/protocol').RemoteSessionTransferPayload) => {
    await sessionManager.waitForInit()
    if (!targetWorkspaceId || typeof targetWorkspaceId !== 'string') throw new Error('targetWorkspaceId is required')
    return sessionManager.importRemoteSessionTransfer(targetWorkspaceId, payload)
  })
}
