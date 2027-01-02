/**
 * ISessionManager — abstract interface for the session lifecycle engine.
 *
 * Handler code in server-core programs against this interface;
 * concrete implementations (Electron SessionManager, headless, etc.)
 * satisfy it at runtime.
 */

import type { Workspace, WorkspaceInfo, ActiveSessionInfo } from '@craft-agent/core/types'
import type { StoredAttachment, AnnotationV1 } from '@craft-agent/core/types'
import type { PermissionMode } from '@craft-agent/shared/agent/mode-types'
import type { ThinkingLevel } from '@craft-agent/shared/agent/thinking-levels'
import type { AuthResult } from '@craft-agent/shared/agent'
import type {
  Session,
  SessionStatus,
  CreateSessionOptions,
  FileAttachment,
  SendMessageOptions,
  PermissionResponseOptions,
  PermissionRequest,
  CredentialResponse,
  PermissionModeState,
  UnreadSummary,
  ShareResult,
  BackgroundTaskOutput,
  StopBackgroundTaskResult,
  BoundPr,
  PrMonitorState,
  ProjectMoveResult,
  SessionProjectState,
} from '@craft-agent/shared/protocol'
import type { SessionBundle, DispatchMode } from '@craft-agent/shared/sessions'
import type { EventSink } from '../transport'
import type { LocalNativeWorkspaceAuthority } from '../domain/native-workspace-authority'

/**
 * How a session took a message: it `started` a turn (the session was idle), was `queued`
 * behind the running turn, or was `steered` into it.
 */
export type MessageAdmission = 'started' | 'queued' | 'steered'

export interface AdmittedMessage {
  messageId: string
  outcome: MessageAdmission
}

export interface SendMessageAuthority {
  callerClientId?: string
  authorizeAdmission?: () => void
  authorizeDispatch?: () => void
  authorizePrivatePolicy?: (workspaceId: string, connectionSlug: string, model: string) => void
  authorizeMusePolicy?: (workspaceId: string, connectionSlug: string, model: string) => void
  authorizeProtectedContext?: () => void
  nativeWorkspaceAuthority?: LocalNativeWorkspaceAuthority
  /** Host-only context approved for this exact private Codex first turn. */
  codexContinuation?: { text: string; isCurrent(): boolean }
}

export interface ISessionManager {
  /** Trusted runtime enforces endpoint identity, policies and live authorization on every operation. */
  coordinationApi?: import('@craft-agent/shared/projects').CoordinationApi

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  waitForInit(): Promise<void>
  /** Resolves once the background disk load has populated the session map (or
   *  failed). List endpoints await this instead of waitForInit, which now only
   *  guarantees fast-path init (migrations, auth, config watchers). */
  waitForSessionsLoaded(): Promise<void>
  initialize(): Promise<void>
  cleanup(): void
  setEventSink(sink: EventSink): void
  flushAllSessions(): Promise<void>

  // ---------------------------------------------------------------------------
  // Session CRUD
  // ---------------------------------------------------------------------------

  listSdkRecovery(workspaceId: string, canReadPrivate: () => boolean): Promise<{ id: string }[]>
  getSdkRecoveryStatus(workspaceId: string, id: string, canReadPrivate: () => boolean): Promise<{ outcome: 'eligible'; canAdopt: boolean } | { outcome: 'unsupported-backend' | 'unavailable' }>
  previewSdkRecovery(workspaceId: string, id: string, canReadPrivate: () => boolean): Promise<{ messageCount: number; lastActivity: number | null; incompleteTail: boolean }>
  recoverSdkSession(workspaceId: string, id: string, canReadPrivate: () => boolean): Promise<{ sessionId: string; canAdopt: boolean }>
  getSessions(workspaceId?: string): Session[]
  getPendingBranchFolders(): string[]
  recoverPendingBranchFiles(workspaceRoot: string): void
  getSession(sessionId: string): Promise<Session | null>
  getProjectLinks(workspaceId: string, projectId: string): Promise<import('@craft-agent/shared/projects').ProjectLinkState>
  setProjectLink(workspaceId: string, projectId: string, otherProjectId: string, linked: boolean): Promise<import('@craft-agent/shared/projects').ProjectLinkState>
  beginProjectLinkLifecycle(workspaceId: string): () => void
  removeProjectLinks(workspaceId: string, projectId: string): void
  /** Creates a session and (unless `internal.emitCreatedEvent === false`) announces it to the
   *  renderer so it hydrates full metadata instead of fabricating a "New Chat" placeholder. */
  createSession(
    workspaceId: string,
    options?: CreateSessionOptions,
    internal?: {
      emitCreatedEvent?: boolean
      privacySourceSessionId?: string
      preparePublication?: (isPrivate: boolean) => void
      wireRequest?: boolean
      authorizeBranchSource?: (sessionId: string) => void
      authorizePrivatePolicy?: (workspaceId: string, connectionSlug: string, model: string) => void
      nativeWorkspaceAuthority?: LocalNativeWorkspaceAuthority
      authorizeMusePolicy?: (workspaceId: string, connectionSlug: string, model: string) => void
      directAccountSnapshot?: import('../domain/native-account-revision').NativeAccountSnapshot
    },
  ): Promise<Session>
  /** Announce a session to the workspace's clients (`session_created`), except `exclude` (a client id). */
  notifySessionCreated(workspaceId: string, sessionId: string, options?: { exclude?: string }): void
  /** One completion outside any session, on the connection's mini model (Crafty's Rewrite and Translate). */
  runUtilityCompletion(workspaceId: string, prompt: string, options?: { llmConnection?: string; model?: string }): Promise<string>
  /** Resolved working directory of a live session (Tasks Conductor uses it so children inherit
   *  the orchestrator's cwd). */
  getSessionWorkingDirectory(sessionId: string): string | undefined
  /** Parent of a live sub-session (the Tasks Conductor refuses to run on one). */
  getSessionParentId(sessionId: string): string | undefined
  /** Calls `listener(sessionId)` each time a session's turn completes; returns an unsubscribe.
   *  (The PR watcher refetches then: a turn is when pushes and `gh pr create` happen.) */
  onTurnComplete?(listener: (sessionId: string) => void): () => void
  deleteSession(sessionId: string): Promise<void>

  // ---------------------------------------------------------------------------
  // Session state
  // ---------------------------------------------------------------------------

  flagSession(sessionId: string): Promise<void>
  unflagSession(sessionId: string): Promise<void>
  /** Dismiss the failed status (error as last message and/or failed delegation); `false` = nothing was failing. */
  dismissFailedStatus(sessionId: string): Promise<{ dismissed: boolean }>
  archiveSession(sessionId: string): Promise<void>
  unarchiveSession(sessionId: string): Promise<void>
  renameSession(sessionId: string, name: string): Promise<void>
  setSessionStatus(sessionId: string, status: SessionStatus): Promise<void>
  markSessionRead(sessionId: string): Promise<void>
  markSessionUnread(sessionId: string): Promise<void>
  markAllSessionsRead(workspaceId: string): Promise<void>
  setActiveViewingSession(sessionId: string | null, workspaceId: string): void
  clearActiveViewingSession(workspaceId: string): void

  // ---------------------------------------------------------------------------
  // Session configuration
  // ---------------------------------------------------------------------------

  setSessionPermissionMode(sessionId: string, mode: PermissionMode): void
  setSessionThinkingLevel(sessionId: string, level: ThinkingLevel): void
  setSessionCodingMode(sessionId: string, enabled: boolean): void
  setSessionPrivate(sessionId: string, isPrivate: boolean, authorizeRelease?: (id: string) => void): Promise<void>
  setSessionPrivateStandard(sessionId: string, authorize: (workspaceId: string, connectionSlug: string, model: string) => void, explicitMode?: 'standard'): Promise<void>
  /** Agent Teams: bind the session to a team's lead (null = chief). Before the first message only. */
  setSessionTeam(sessionId: string, teamSlug: string | null): Promise<import('@craft-agent/shared/protocol').Session>
  clearPrivateSessions(workspaceId: string): Promise<number>
  /** Hold off new handoffs while the PIN is being removed and sessions are released. */
  beginPrivateDisable?(workspaceId: string): () => void
  assertPrivateDisableAvailable?(workspaceId: string): void
  getSessionMediaChoices(sessionId: string): import('@craft-agent/shared/media').MediaRoleChoices[]
  setSessionMediaModel(sessionId: string, role: import('@craft-agent/shared/media').MediaRole, choice: import('@craft-agent/shared/media').MediaModelChoice | null): import('@craft-agent/shared/media').MediaRoleChoices[]
  continueSessionInNewSession(sessionId: string, codingMode: boolean, authorize?: (targetId?: string) => void, attachmentSignal?: AbortSignal): Promise<{ sessionId: string }>
  previewCodexContinuation(sessionId: string, owner: string, authority: LocalNativeWorkspaceAuthority): Promise<import('@craft-agent/shared/protocol').CodexContinuationPreview>
  confirmCodexContinuation(sessionId: string, owner: string, authority: LocalNativeWorkspaceAuthority,
    offerId: unknown, selected: unknown, prompt: unknown): Promise<import('@craft-agent/shared/protocol').CodexContinuationResult>
  /** Coding mode: PRs pinned to a session (chat-header PR carousel, in addedAt order). */
  getSessionBoundPrs(sessionId: string): BoundPr[]
  /** Pin a PR to a session (deduped by host/owner/repo#number); persists and returns the new list. */
  bindPrToSession(sessionId: string, pr: BoundPr): BoundPr[]
  /** Remove a pinned PR from a session (and its auto-fix state); persists and returns the new list. */
  unbindPrFromSession(sessionId: string, pr: { host: string; owner: string; repo: string; number: number }): BoundPr[]
  /** Coding mode: per-PR monitor state (auto-fix), keyed by PR id. */
  getSessionPrMonitors(sessionId: string): Record<string, PrMonitorState>
  /** Turn auto-fix on/off for one PR of a session; persists and returns the monitors. */
  setSessionPrAutoFix(sessionId: string, prId: string, enabled: boolean): Record<string, PrMonitorState>
  /** Record an auto-fix run (time + the review signature it acted on). */
  recordPrAutoFixRun(sessionId: string, prId: string, signature: string[], at: number): void
  /** A session's metadata without loading its messages (cheap, unlike getSession). */
  getSessionSnapshot(sessionId: string): Session | null
  /** Start a hidden, app-labelled turn in an idle session; false (nothing sent) when missing or busy. */
  wakeIdleSessionWithNotice(sessionId: string, text: string): boolean
  updateWorkingDirectory(sessionId: string, path: string): void
  setSessionSources(sessionId: string, sourceSlugs: string[]): Promise<void>
  setSessionLabels(sessionId: string, labels: string[]): void
  /** Apply the reserved Task labeling (mint / inherit the per-task item label under the Task
   *  root). Returns the resolved ITEM label id, or undefined if the session is unknown.
   *  See SessionManager.applyTaskLabel. */
  applyTaskLabel(
    sessionId: string,
    opts?: { parentSessionId?: string },
  ): Promise<{ labelId: string } | undefined>
  /** Move chats and the chats nested under them to a project (see SessionManager.setSessionProjectId). */
  setSessionProjectId(sessionId: string, projectId: string | null, additionalSessionIds?: readonly string[]): Promise<ProjectMoveResult>
  /** Put chats back as a project move found them (Undo). */
  restoreSessionProjects(sessionId: string, states: readonly SessionProjectState[]): Promise<ProjectMoveResult>
  setKanbanColumn(sessionId: string, column: string | null): Promise<void>
  setTaskNodeCount(sessionId: string, count: number): Promise<void>
  adoptGeneratedTaskOrchestrator(
    sessionId: string,
    taskSlug: string,
    reconcile?: { name?: string; projectId?: string; workingDirectory?: string; model?: string; llmConnection?: string; permissionMode?: PermissionMode },
  ): Promise<boolean>
  bindExistingSessionToTask(
    sessionId: string,
    taskSlug: string,
    reconcile?: { name?: string; projectId?: string; workingDirectory?: string; model?: string; llmConnection?: string; permissionMode?: PermissionMode },
  ): Promise<boolean>
  setSessionConnection(sessionId: string, connectionSlug: string, switchAccount?: boolean): Promise<void>
  updateSessionModel(sessionId: string, workspaceId: string, model: string | null, connection?: string): Promise<void>

  // ---------------------------------------------------------------------------
  // Messaging
  // ---------------------------------------------------------------------------

  sendMessage(
    sessionId: string,
    message: string,
    attachments?: FileAttachment[],
    storedAttachments?: StoredAttachment[],
    options?: SendMessageOptions,
    existingMessageId?: string,
    _isAuthRetry?: boolean,
    onAck?: (messageId: string, outcome: MessageAdmission) => void,
    rpcContext?: SendMessageAuthority,
  ): Promise<void>
  /**
   * Hand a message to a session without waiting for its turn. Resolves once the message is on
   * disk and admitted (started a turn, or was queued or steered); rejects if it wasn't. For
   * callers that must not block on a turn: agent-to-agent messages, messaging bindings, plan
   * acceptance. A failure after admission is reported on the session and ends that turn.
   */
  admitMessage(
    sessionId: string,
    message: string,
    attachments?: FileAttachment[],
    storedAttachments?: StoredAttachment[],
    options?: SendMessageOptions,
    authorizeAdmission?: () => void,
  ): Promise<AdmittedMessage>
  cancelProcessing(sessionId: string, silent?: boolean, origin?: 'user' | 'cascade', nativeAuthority?: LocalNativeWorkspaceAuthority): Promise<void>
  canControlNativeTurn?(sessionId: string, authority: LocalNativeWorkspaceAuthority | undefined, action?: 'stop' | 'approve'): boolean
  /** Agent Teams: a team was deleted; stop its sessions still working and what they delegated. Returns how many it stopped. */
  stopTeamSessions(workspaceId: string, teamSlug: string): number
  /** Team workers: running worker tasks of a team, optionally of one member or one worker. */
  countRunningWorkerTasks(workspaceId: string, teamSlug: string, memberId?: string, workerId?: string): number
  /** Team workers: stop the running worker tasks of a member (or of one worker). Returns how many it stopped. */
  stopWorkerTasks(workspaceId: string, teamSlug: string, memberId: string, workerId: string | undefined, reason: string): number
  /** What a background task of the session has written so far, digested; null when there is nothing to read. */
  getBackgroundTaskOutput(sessionId: string, taskId: string, kind?: 'agent' | 'shell' | 'workflow'): Promise<BackgroundTaskOutput | null>
  /** Stop one background task (shell, agent or workflow) of the session through its live agent. */
  stopBackgroundTask(sessionId: string, taskId: string): Promise<StopBackgroundTaskResult>

  // --- Tasks Conductor seams (in-process; not renderer events, not agent-facing) ---
  /**
   * Subscribe to the in-process session-completion signal. Fires once per turn
   * when the session's message queue drains (true completion), carrying the stop
   * reason. Returns an unsubscribe function.
   */
  onSessionComplete(
    listener: (evt: import('../sessions/SessionManager').SessionCompletionEvent) => void,
  ): () => void
  /** Called for every event a session's agent emits; lets callers time out only a stalled turn. */
  onSessionActivity(sessionId: string, listener: () => void): () => void
  addMessageAnnotation(sessionId: string, messageId: string, annotation: AnnotationV1): void
  removeMessageAnnotation(sessionId: string, messageId: string, annotationId: string): void
  updateMessageAnnotation(
    sessionId: string,
    messageId: string,
    annotationId: string,
    patch: Partial<AnnotationV1>,
  ): void

  // ---------------------------------------------------------------------------
  // Permissions & credentials
  // ---------------------------------------------------------------------------

  /**
   * Answer a pending permission prompt. False when it isn't pending (already answered elsewhere)
   * or the agent is gone. A delivered answer is announced to every client as `permission_resolved`.
   */
  /**
   * The workspace's permission prompts still waiting for an answer, as `permission_request` sent
   * them; `isPrivate` lets the caller hold back a private session's prompts from a locked viewer.
   */
  getPendingPermissionPrompts(workspaceId: string): Array<{ request: PermissionRequest; workspaceId: string; isPrivate: boolean }>

  respondToPermission(
    sessionId: string,
    requestId: string,
    allowed: boolean,
    alwaysAllow: boolean,
    options?: PermissionResponseOptions,
    nativeAuthority?: LocalNativeWorkspaceAuthority,
  ): boolean
  respondToCredential(sessionId: string, requestId: string, response: CredentialResponse): Promise<boolean>
  getSessionPermissionModeState(sessionId: string): PermissionModeState | null

  // ---------------------------------------------------------------------------
  // Plans
  // ---------------------------------------------------------------------------

  setPendingPlanExecution(sessionId: string, planPath: string, draftInputSnapshot?: string): Promise<void>
  markPendingPlanExecutionDispatched(sessionId: string): Promise<boolean>
  clearPendingPlanExecution(sessionId: string): Promise<void>
  getPendingPlanExecution(sessionId: string): { planPath: string; draftInputSnapshot?: string; awaitingCompaction: boolean; executionDispatched: boolean } | null
  markCompactionComplete(sessionId: string): Promise<void>

  /**
   * Send the plan-approval "I approve this plan, please execute it" message
   * to the session as if the user had clicked "Accept plan" in the desktop UI.
   * If the session is in Explore (safe) mode, also switches it to allow-all
   * so the plan can actually run without per-tool prompts.
   *
   * Used by the messaging gateway so Telegram/WhatsApp accept buttons produce
   * the same server-side effect as the desktop accept button. Resolves once the
   * message is admitted (see admitMessage), not after the plan has run.
   */
  acceptPlan(sessionId: string, planPath?: string, authorizeAdmission?: () => void): Promise<void>

  // ---------------------------------------------------------------------------
  // Sharing
  // ---------------------------------------------------------------------------

  shareToViewer(sessionId: string): Promise<ShareResult>
  updateShare(sessionId: string): Promise<ShareResult>
  revokeShare(sessionId: string): Promise<ShareResult>

  // ---------------------------------------------------------------------------
  // Export / Import
  // ---------------------------------------------------------------------------

  /**
   * Export a session as a portable bundle.
   * Flushes pending writes, serializes session data + files.
   * Session must be stopped before export.
   */
  exportSession(sessionId: string, workspaceId: string): Promise<SessionBundle | null>

  /**
   * Export a session as a summary-based payload for cross-server transfer.
   * Generates a mini-model summary instead of shipping the full transcript.
   */
  exportRemoteSessionTransfer(
    sessionId: string,
    workspaceId: string,
    authorize?: () => void,
    attachmentSignal?: AbortSignal,
  ): Promise<import('@craft-agent/shared/protocol').RemoteSessionTransferPayload | null>

  /**
   * Import a session bundle into a target workspace.
   * Creates session directory, writes JSONL + files, registers in memory.
   * Returns the new session ID and any compatibility warnings.
   */
  importSession(
    workspaceId: string,
    bundle: SessionBundle,
    mode: DispatchMode,
  ): Promise<{ sessionId: string; warnings?: string[] }>

  /**
   * Import a summary-based remote transfer payload into a target workspace.
   */
  importRemoteSessionTransfer(
    workspaceId: string,
    payload: import('@craft-agent/shared/protocol').RemoteSessionTransferPayload,
  ): Promise<import('@craft-agent/shared/protocol').ImportRemoteSessionTransferResult>

  // ---------------------------------------------------------------------------
  // Utilities
  // ---------------------------------------------------------------------------

  getSessionPath(sessionId: string): string | null
  refreshTitle(sessionId: string): Promise<{ success: boolean; title?: string; error?: string }>
  refreshBadge(): void
  getUnreadSummary(): UnreadSummary
  /**
   * Switch a project between standard and orchestration mode (entering orchestration makes sure the
   * orchestrator session exists). Throws on an unknown project or mode, or an archived project.
   * The caller broadcasts `projects:changed`.
   */
  setProjectMode(workspaceId: string, projectSlug: string, mode: import('@craft-agent/shared/projects').ProjectMode, requester?: undefined, opts?: { replaceMissingOrchestrator?: boolean }): Promise<import('@craft-agent/shared/projects').ProjectConfig>
  /**
   * Move a project's orchestrator to a new chat: "Switch provider…" (`opts.llmConnection` set) or "Start
   * fresh orchestrator" (the previous connection, model and thinking level carry over). The old chat is
   * archived, not deleted. Refused while delegations run or the orchestrator is mid-turn, for an archived
   * or standard-mode project, and for an unknown connection or model. The caller broadcasts `projects:changed`.
   */
  replaceProjectOrchestrator(workspaceId: string, projectSlug: string, opts?: import('@craft-agent/shared/projects').ReplaceOrchestratorOptions): Promise<import('@craft-agent/shared/projects').ReplaceOrchestratorResult>
  adoptRecoveredProjectOrchestrator(workspaceId: string, projectSlug: string, expectedOriginalId: string, targetId: string): Promise<import('@craft-agent/shared/projects').ProjectConfig>
  /**
   * Bring the orchestrators of the workspace's orchestration projects to their fixed names
   * ("<Project> · Orchestrator"), e.g. after a project rename (`renamed` carries the previous project name).
   * Idempotent; never replaces a name the user chose; returns the renamed session ids.
   */
  syncOrchestratorNames(workspaceId: string, renamed?: { projectId: string; previousName: string }): string[]
  /** Ids of the project's delegated sessions that are still working. */
  getRunningProjectDelegations(workspaceId: string, projectId: string): string[]
  getProviderUsage(sessionId: string, options?: { allowSpawn?: boolean }): Promise<import('@craft-agent/shared/agent/provider-usage').ProviderUsage | null>

  // ---------------------------------------------------------------------------
  // Workspace
  // ---------------------------------------------------------------------------

  getWorkspaces(): Workspace[]
  /** Return client-safe workspace list (no rootPath) for remote clients. */
  getWorkspacesInfo(): WorkspaceInfo[]
  setupConfigWatcher(workspaceRootPath: string, workspaceId: string): void
  /**
   * Manually notify the ConfigWatcher of a file change.
   * Workaround for Bun's fs.watch on Linux not detecting atomic renames.
   */
  notifyConfigFileChange(workspaceRootPath: string, relativePath: string): void

  /**
   * Request a (re)capture of a page's preview poster. No-op unless a capturer
   * was injected (Electron main only); headless/WebUI hosts fall back to the
   * placeholder tile.
   */
  enqueuePageThumbnail(workspaceId: string, workspaceRootPath: string, slug: string): void

  // ---------------------------------------------------------------------------
  // Server-level observability
  // ---------------------------------------------------------------------------

  /** Count of sessions with active backend processes. Pass workspaceId to scope. */
  getActiveSessionCount(workspaceId?: string): number
  /** Automation summary for a workspace (count of configured automations + scheduler state). */
  getWorkspaceAutomationSummary(workspaceId: string): { automationCount: number; schedulerRunning: boolean }
  /** Active sessions across all workspaces (sessions with running backend processes). */
  getActiveSessionsInfo(): ActiveSessionInfo[]

  // ---------------------------------------------------------------------------
  // Auth
  // ---------------------------------------------------------------------------

  reinitializeAuth(connectionSlug?: string): Promise<void>
  /**
   * Push runtime updates (e.g. capability toggles) to every active session
   * that uses the given connection. Backstopped by the lazy refresh path in
   * `getOrCreateAgent`.
   */
  refreshConnectionRuntime(connectionSlug: string): Promise<void>
  /**
   * The Native Codex (ChatGPT) sign-in changed: every live Native Codex agent closes its app-server
   * (stopping a running turn) so none keeps the old tokens. Resolves once those processes exited.
   */
  releaseNativeCodexClients(): Promise<void>
  completeAuthRequest(sessionId: string, result: AuthResult): Promise<void>
  /**
   * After a successful OAuth sign-in for a source, complete the auth request of every session
   * in the workspace waiting on it and resume each one. `boundRequests` are the cards that
   * started or joined the sign-in. Returns the ids of the sessions it resumed.
   */
  completeAuthRequestsForSource(
    workspaceId: string,
    sourceSlug: string,
    result: { email?: string; workspace?: string },
    boundRequests?: Array<{ sessionId: string; authRequestId: string }>,
  ): string[]
  executePromptAutomation(input: ExecutePromptAutomationInput): Promise<{ sessionId: string }>

  /**
   * Install a callback invoked from `executePromptAutomation` after a session
   * is created when the matcher declared `telegramTopic`. Wired by the
   * messaging-gateway bootstrap so the SessionManager doesn't need to import
   * the messaging package (avoids a circular package-level import).
   *
   * The callback should be best-effort: failures must not block the session.
   */
  setAutomationBinder?(
    fn: (input: { workspaceId: string; sessionId: string; topicName: string }) => Promise<void>,
  ): void
  setOrchestratorMessagingHooks?(hooks: {
    platforms(workspaceId: string, sessionId: string): string[]
    move(workspaceId: string, oldId: string, newId: string | null): { unmovedPlatforms: string[] }
  }): void
}

/**
 * Input for executePromptAutomation. Options-object form replaces the
 * previous positional-args signature once the param list grew past
 * readability — new optional fields (thinkingLevel, future cwd/permissions
 * overrides) can be added without churn at every call site.
 */
export interface ExecutePromptAutomationInput {
  workspaceId: string
  workspaceRootPath: string
  prompt: string
  labels?: string[]
  /**
   * Project of the automation (`AutomationMatcher.projectId`). The session joins it and
   * starts in its working directory; a project that no longer exists is skipped with a
   * warning, so the run still happens.
   */
  projectId?: string
  permissionMode?: PermissionMode
  mentions?: string[]
  llmConnection?: string
  model?: string
  /** Override the workspace default thinking level for the spawned session. */
  thinkingLevel?: ThinkingLevel
  automationName?: string
  /** Matcher id of the automation (stored on the session for the loop guard). */
  automationId?: string
  /** Event that fired the automation. */
  triggerEvent?: string
  /** Chain depth of the new session (see `automationLoopGuard`); 1 when omitted. */
  chainDepth?: number
  /**
   * Optional Telegram forum-topic name. When set and the workspace has a
   * paired supergroup, the new session is bound to a topic of this name
   * (created on first use). Silently ignored when prerequisites aren't met.
   */
  telegramTopic?: string
  /**
   * When `false`, `executePromptAutomation` returns as soon as the session is
   * created and the prompt is dispatched, instead of awaiting the whole turn.
   * Used by the automation **Test** action so a long run (tools / >30s output)
   * doesn't trip the RPC client timeout (craft-agents-oss#943). The session
   * still streams live and run errors are logged. Defaults to awaiting completion.
   */
  waitForCompletion?: boolean
}
