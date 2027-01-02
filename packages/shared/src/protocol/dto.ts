/**
 * Server DTO types — data shapes used by RPC handlers and SessionManager.
 *
 * These were previously in apps/electron/src/shared/types.ts.
 * Extracted here so handler code in @craft-agent/server-core can import
 * from @craft-agent/shared/protocol without reaching into the app.
 */

import type {
  Message,
  TypedError,
  ContentBadge,
  ToolDisplayMeta,
  AnnotationV1,
  ContextUsageSnapshot,
  PermissionRequest as BasePermissionRequest,
} from '@craft-agent/core/types'
import type { PermissionMode } from '../agent/mode-types'
import type { ThinkingLevel } from '../agent/thinking-levels'
import type { MediaModelChoice, MediaRole, MediaSelection } from '../media/types'
import type { SessionDelegation, SessionTeamBinding } from '../teams/types'
import type { BoundPr, PrMonitorState } from './pr-watch'
import type { FailedStatusDismissal } from '../sessions/failed-dismissal'
import type { WindowsDirectRoute } from '../sessions/types'
import type { CustomEndpointConfig } from '../config/llm-connections'
import type {
  AuthRequest as SharedAuthRequest,
  CredentialInputMode as SharedCredentialInputMode,
  CredentialAuthRequest as SharedCredentialAuthRequest,
} from '../agent/index'

// Re-export generateMessageId for handler convenience
export { generateMessageId } from '@craft-agent/core/types'

// ---------------------------------------------------------------------------
// Session types
// ---------------------------------------------------------------------------

/**
 * Dynamic status ID referencing workspace status config.
 * Validated at runtime via validateSessionStatus().
 * Falls back to 'todo' if status doesn't exist.
 */
export type SessionStatus = string

export type BuiltInStatusId = 'todo' | 'in-progress' | 'needs-review' | 'done' | 'cancelled'

/**
 * Electron-specific Session type (includes runtime state).
 * Extends core Session with messages array and processing state.
 */
export interface Session {
  isRecovered?: boolean
  /** The host can offer a new, isolated Codex session with reviewed conversation excerpts. */
  supportsCodexContinuation?: boolean
  id: string
  workspaceId: string
  workspaceName: string
  name?: string
  /** Preview of first user message (from JSONL header, for lazy-loaded sessions) */
  preview?: string
  lastMessageAt: number
  messages: Message[]
  isProcessing: boolean
  isFlagged?: boolean
  /** Permission mode for this session ('safe', 'ask', 'guarded', 'allow-all') */
  permissionMode?: PermissionMode
  sessionStatus?: SessionStatus
  /** Labels (additive tags, many-per-session — bare IDs or "id::value" entries) */
  labels?: string[]
  lastReadMessageId?: string
  /**
   * Explicit unread flag - single source of truth for NEW badge.
   * Set to true when assistant message completes while user is NOT viewing.
   * Set to false when user views the session (and not processing).
   */
  hasUnread?: boolean
  enabledSourceSlugs?: string[]
  workingDirectory?: string
  sessionFolderPath?: string
  sharedUrl?: string
  sharedId?: string
  model?: string
  llmConnection?: string
  windowsDirectRoute?: WindowsDirectRoute
  thinkingLevel?: ThinkingLevel
  /** Media models picked in the chat's media picker, per role */
  mediaSelection?: MediaSelection
  /** In the workspace's Private list (hidden elsewhere; needs the PIN to view) */
  isPrivate?: boolean
  /** Absent for legacy Private sessions. */
  privacyMode?: 'standard' | 'strict'
  /**
   * Set by the server only on a redacted private session: this connection has not unlocked Private
   * for the session's workspace, so the name, preview and every other content-derived field were
   * removed (only id, workspace, list mechanics and `isPrivate: true` remain). Never set on full
   * data. After unlocking, refetch (`sessions:get` / `sessions:getMetadata`) for the real fields.
   */
  privateLocked?: boolean
  /** Agent Teams: the profile this session acts as (a team's lead for a team session, or a member) */
  team?: SessionTeamBinding
  /** Agent Teams: set on a session started by another one through the team tools */
  delegation?: SessionDelegation
  /** Set when an automation created the session (shown under Automation runs, not All Sessions) */
  triggeredBy?: { automationName?: string; automationId?: string; event?: string; timestamp?: number; depth?: number }
  /** Coding mode: lean coding prompt + session-tool profile (fixed once the session has messages) */
  codingMode?: boolean
  /** Coding mode: PRs pinned to this session (chat-header PR carousel; see pr_bind / pr_unbind) */
  boundPrs?: BoundPr[]
  /** Coding mode: per-PR monitor state (auto-fix), keyed by PR id */
  prMonitors?: Record<string, PrMonitorState>
  lastMessageRole?: 'user' | 'assistant' | 'plan' | 'tool' | 'error'
  lastFinalMessageId?: string
  /** Id of the latest error message in the session; the key a failed-status dismissal is matched against */
  lastErrorMessageId?: string
  /** The user dismissed this session's failed status (keyed; see sessions/failed-dismissal.ts) */
  failedDismissal?: FailedStatusDismissal
  isAsyncOperationOngoing?: boolean
  /** @deprecated Use isAsyncOperationOngoing instead */
  isRegeneratingTitle?: boolean
  currentStatus?: {
    message: string
    statusType?: string
  }
  createdAt?: number
  messageCount?: number
  tokenUsage?: {
    inputTokens: number
    outputTokens: number
    totalTokens: number
    contextTokens: number
    costUsd: number
    /** Some turn reported tokens without a price: costUsd is a lower bound. */
    costUnknown?: true
    cacheReadTokens?: number
    cacheCreationTokens?: number
    /** Model's context window size in tokens (from SDK modelUsage) */
    contextWindow?: number
    contextUsage?: ContextUsageSnapshot
  }
  /** When true, session is hidden from session list (e.g., mini edit sessions) */
  hidden?: boolean
  isArchived?: boolean
  archivedAt?: number
  supportsBranching?: boolean
  /** Server understands explicit delivery: 'queue'; absence means unknown or unsupported. */
  supportsMessageDeliveryQueue?: true
  /** Server understands explicit Native Codex steering with queue fallback. */
  supportsMessageDeliverySteer?: true
  /** Workspace-scoped project id this session is bound to (undefined = unbound) */
  projectId?: string
  /** Parent session id — when set, this session is a subtask of the parent (undefined = top-level task) */
  parentSessionId?: string
  /**
   * Id of the session this one was branched from (undefined = not a branch). Computed on read
   * from the persisted `branchFromSessionPath`; the session list nests a branch under its source.
   */
  branchFromSessionId?: string
  /** Kanban board column id ('todo' | 'in-progress' | 'done'); independent of sessionStatus */
  kanbanColumn?: string
  /** Tasks Conductor: slug of the task spec this session belongs to. */
  taskSlug?: string
  /** Tasks Conductor: id of the run that spawned this child session (child nodes only). */
  taskRunId?: string
  /** Tasks Conductor: id of the DAG node this child session executes (child nodes only). */
  taskNodeId?: string
  /** Tasks Conductor: total DAG node count (orchestrator only) — stable board progress denominator. */
  taskNodeCount?: number
  /** Tasks Conductor: generate-time draft orchestrator, hidden from the board until adopted by createTask. */
  taskDraft?: boolean
}

export interface CreateSessionOptions {
  /** Explicit foreground Windows direct route; the server resolves and authorizes it. */
  windowsDirect?: { provider: 'codex' | 'muse' | 'antigravity'; consentReceiptId?: string }
  name?: string
  /** Create the session in Private before it is persisted or announced. */
  isPrivate?: boolean
  privacyMode?: 'standard' | 'strict'
  permissionMode?: PermissionMode
  /**
   * Reasoning/thinking level override. When set, takes precedence over workspace
   * and global defaults. Silently ignored by the underlying SDK on non-reasoning
   * models (e.g. gpt-4o) — provider drivers don't attach the reasoning param to
   * the API request for models with `reasoning: false` in the Pi SDK catalog.
   */
  thinkingLevel?: ThinkingLevel
  /**
   * Working directory for the session:
   * - 'user_default' or undefined: Use workspace's configured default working directory
   * - 'none': No working directory (session folder only)
   * - Absolute path string: Use this specific path
   */
  workingDirectory?: string | 'user_default' | 'none'
  model?: string
  llmConnection?: string
  systemPromptPreset?: 'default' | 'mini' | string
  hidden?: boolean
  /** Nobody answers prompts in this session (CLI runs): features that would add a prompt skip it. */
  unattended?: boolean
  /** Start in coding mode (lean coding prompt + session-tool profile). Falls back to the workspace default. */
  codingMode?: boolean
  sessionStatus?: SessionStatus
  labels?: string[]
  isFlagged?: boolean
  enabledSourceSlugs?: string[]
  /**
   * Message ID to branch from. This is a hard context cutoff:
   * the new session must not include model context from later parent messages.
   */
  branchFromMessageId?: string
  /** Parent session ID used together with branchFromMessageId. */
  branchFromSessionId?: string
  /** Bind the new session to a workspace project (inherits project's workingDirectory). */
  projectId?: string
  /**
   * The child keeps its own project when its parent moves (the session's `projectOverride`).
   * Only for a child chosen to be in another project than its parent, e.g. a `spawn_session`
   * that names one; a child without it follows its parent's project.
   */
  projectOverride?: boolean
  /** Mark the new session as a subtask of this parent session (undefined = top-level task). */
  parentSessionId?: string
  /** Tasks Conductor: slug of the task spec this session belongs to (orchestrator + child nodes). */
  taskSlug?: string
  /** Tasks Conductor: id of the run that spawned this child session (child nodes only). */
  taskRunId?: string
  /** Tasks Conductor: id of the DAG node this child session executes (child nodes only). */
  taskNodeId?: string
  /** Tasks Conductor: mark the orchestrator as a generate-time draft (hidden until adopted by createTask). */
  taskDraft?: boolean
  /**
   * Apply the reserved "Task" label (valueType 'number') after creation. Top-level sessions
   * allocate the next task number; sessions with a `parentSessionId` inherit the parent's
   * number (labeling a plain-chat parent in the same pass). Task flows opt in; plain chats don't.
   */
  applyTaskLabel?: boolean
}

export interface RemoteSessionTransferPayload {
  sourceSessionId: string
  name?: string
  sessionStatus?: SessionStatus
  labels?: string[]
  permissionMode?: PermissionMode
  summary: string
}

export interface ImportRemoteSessionTransferResult {
  sessionId: string
}

// ---------------------------------------------------------------------------
// Background tasks — wire contract for sessions:getBackgroundTaskOutput / stopBackgroundTask.
// ---------------------------------------------------------------------------

export interface BackgroundTaskStep {
  /** Tool name as the agent called it (`Bash`, `Read`, `mcp__linear__list_issues`) */
  tool: string
  /** What the call worked on: a file name, command, pattern, URL or description */
  label?: string
}

/** A background task's output, digested for the task chip's card (see server-core background-task-output.ts). */
export type BackgroundTaskOutput =
  | { kind: 'text'; text: string; truncated: boolean }
  | {
      kind: 'agent'
      /** The agent's latest message: its progress note while it runs, its answer once done */
      message: string | null
      /** Its most recent tool calls, oldest first */
      steps: BackgroundTaskStep[]
      truncated: boolean
    }

export interface StopBackgroundTaskResult {
  /** True when the stop request reached a live task; the stopped status arrives as a task_completed event */
  success: boolean
  /** Why nothing was stopped (e.g. the task ended with the turn that ran it) */
  error?: string
}

// ---------------------------------------------------------------------------
// Tasks (Conductor) DTOs — wire contract for the tasks:* channels.
// ---------------------------------------------------------------------------

export interface TaskValidationIssueDto {
  /** Dotted path into the spec, e.g. "nodes.design.depends_on". */
  path: string
  message: string
  severity: 'error' | 'warning'
  suggestion?: string
}

export interface TaskValidationResultDto {
  valid: boolean
  errors: TaskValidationIssueDto[]
  warnings: TaskValidationIssueDto[]
  /** Pre-flight estimate: total nodes and how many sessions a run would spawn. */
  estimate?: { nodeCount: number; sessionNodeCount: number }
}

export interface TaskCreateRequest {
  /** task.yaml source text (authoritative). */
  yaml: string
  /**
   * When this YAML was authored by a `tasks:generate` orchestrator, the id of that hidden
   * draft session. tasks:create promotes it in place (clears taskDraft, binds taskSlug)
   * instead of minting a second top-level session — preventing duplicate board tiles (#bug1).
   * Only honored when the draft is still unadopted and its slug matches; otherwise ignored.
   */
  orchestratorSessionId?: string
  /**
   * Edit-mode bind: the id of an existing, board-visible session (e.g. a quick-add tile) that the
   * user is saving this spec onto. tasks:create calls `bindExistingSessionToTask` and HARD-ERRORS
   * if the bind fails — it must never fall through to minting a fresh orchestrator (that would
   * leave a duplicate tile). Distinct from `orchestratorSessionId`, which adopts a hidden draft.
   */
  attachToExistingSession?: string
}

export interface TaskCreateResult {
  /** Empty string when validation failed — inspect `validation`. */
  slug: string
  /** The persistent parent/orchestrator session (author + final verifier). */
  orchestratorSessionId: string
  validation: TaskValidationResultDto
  /**
   * Resolved id of the reserved "Task" label applied to the orchestrator. May differ from the
   * literal 'task' (a user-owned label with that name forces a fresh slug like 'task-2'), so
   * navigation/filtering MUST use this id. Undefined when label application failed (fail-soft).
   */
  taskLabelId?: string
}

export interface TaskGenerateRequest {
  /** Natural-language goal the orchestrator turns into a task.yaml DAG. */
  goal: string
  /** Optional working title for the task / orchestrator session. */
  title?: string
  /** Optional model for the orchestrator session (defaults to the session default). */
  model?: string
  /** Optional working directory for the orchestrator session (defaults to project/workspace cwd). */
  cwd?: string
  /** Project to bind the draft orchestrator to, so it authors against the project's `<project_context>`. */
  projectId?: string
  /**
   * LLM connection slug that serves `model`. Required for non-default (e.g. pi/*) models — without it
   * the authoring turn can't resolve a backend and completes instantly with no output (invalid spec).
   */
  llmConnection?: string
  /** Task-level source slugs the draft orchestrator may author against (omitted → workspace default). */
  enabledSourceSlugs?: string[]
  /** Permission mode for the draft orchestrator, so its authoring turn matches the task's chosen
   *  autonomy from the start instead of running at the workspace default until adoption. */
  permissionMode?: PermissionMode
}

/**
 * Synchronous ack for `tasks:generate`. The orchestrator session is created immediately
 * (cheap) and returned right away; the authored spec arrives later via the `tasks:generated`
 * push event. This keeps the RPC well under the uniform client timeout even when authoring
 * takes longer than the request budget.
 */
export interface TaskGenerateAck {
  /** The persistent orchestrator session, reachable immediately so its work is never lost. */
  orchestratorSessionId: string
}

export interface TaskGenerateResult {
  /** The persistent orchestrator session that authored the spec (also handles revisions). */
  orchestratorSessionId: string
  /** Slug of the authored spec; empty when generation produced an invalid spec. */
  slug: string
  /** Parsed TaskSpec when valid (consumers cast to TaskSpec from @craft-agent/shared/tasks). */
  spec?: unknown
  /** The raw task.yaml the orchestrator produced — shown and editable in the editor. */
  yaml: string
  validation: TaskValidationResultDto
  /** Set when generation failed before producing a spec (e.g. orchestrator turn errored/timed out). */
  error?: string
}

export interface TaskRunRequest {
  slug: string
  runId?: string
  orchestratorSessionId?: string
  params?: Record<string, unknown>
}

export interface TaskNodeRunStateDto {
  id: string
  /** pending | running | done | failed | cancelled | skipped */
  state: string
  sessionId?: string
  attempt: number
}

export interface TaskRunSnapshotDto {
  slug: string
  runId: string
  taskId: string
  /** running | paused | verifying | stopped | completed | failed */
  status: string
  orchestratorSessionId?: string
  nodes: TaskNodeRunStateDto[]
  /** Sum of each child's (input + output) tokens observed at completion. */
  tokensUsed: number
}

export interface TaskGetResult {
  slug: string
  validation: TaskValidationResultDto
  /** The parsed TaskSpec (from @craft-agent/shared/tasks) when valid; consumers cast. */
  spec?: unknown
  /** Active run snapshot when a runId was supplied and known; otherwise null. */
  run?: TaskRunSnapshotDto | null
}

/** One subtask's outcome in a completed/persisted run, for the editor's Results tab. */
export interface TaskResultNodeDto {
  id: string
  title: string
  /** pending | running | done | failed | cancelled | skipped */
  state: string
  /** The child session that ran this node, recovered from the run log (drill-in link). */
  sessionId?: string
  /** The node's recorded final output text (from nodes/<id>.json), when present. */
  output?: string
}

/** One verifier verdict as shown in the Results view. */
export interface TaskVerdictDto {
  result: 'pass' | 'fail' | 'unparsed'
  reason?: string
  nodes?: string[]
  /**
   * `decision` when the verdict was read out of a reply without a VERDICT line by the decision
   * model (opt-in layer); absent for a parsed VERDICT line. The UI marks inferred verdicts.
   */
  via?: 'parsed' | 'decision'
  /** Decision-model verdicts only: confidence of the winning option (0..1). */
  confidence?: number
}

/**
 * Storage-backed read of a task run's outcome — verdict + per-node final output, recovered from
 * the persisted run artifacts (run-log.jsonl, nodes/<id>.json, per-run spec.json snapshot). Unlike
 * `TaskRunSnapshotDto` this survives restart and does not require an active in-memory run.
 */
export interface TaskResultsDto {
  slug: string
  /** The run inspected; null when the task has never been run. */
  runId: string | null
  /** All run ids for this task (newest last), for a run picker. */
  runIds: string[]
  /** The most recent verdict (kept for back-compat with single-verdict consumers). */
  verdict?: TaskVerdictDto
  /** Every verdict in order (a FAIL→repair loop produces several), for the Results history view. */
  verdicts?: TaskVerdictDto[]
  /** Repair-loop accounting: attempts consumed (= count of FAIL verdicts) and the resolved cap. */
  repair?: { used: number; max: number }
  /** Terminal run status recovered from the run-log (completed | failed | stopped | …). */
  runStatus?: string
  /** The run's acceptance criteria (from the per-run spec snapshot), shown above the verdict. */
  acceptanceCriteria?: string
  nodes: TaskResultNodeDto[]
}

export interface PermissionModeState {
  permissionMode: PermissionMode
  previousPermissionMode?: PermissionMode
  transitionDisplay?: string
  modeVersion: number
  changedAt: string
  changedBy: 'user' | 'system' | 'restore' | 'automation' | 'unknown'
}

// ---------------------------------------------------------------------------
// Session events (main → renderer)
// ---------------------------------------------------------------------------

// turnId: Correlation ID from the API's message.id, groups all events in an assistant turn
export type SessionEvent =
  | { type: 'text_discard'; sessionId: string; turnId: string }
  // Remove these turns' assistant text and these tool calls (a reply the backend took back)
  | { type: 'messages_retracted'; sessionId: string; turnIds: string[]; toolUseIds: string[] }
  | { type: 'retry'; sessionId: string; phase: 'backoff'; message: string }
  | { type: 'retry'; sessionId: string; phase: 'active' | 'end' }
  | { type: 'text_delta'; sessionId: string; delta: string; turnId?: string }
  | { type: 'text_complete'; sessionId: string; text: string; isIntermediate?: boolean; turnId?: string; parentToolUseId?: string; timestamp?: number; messageId?: string }
  | { type: 'tool_start'; sessionId: string; toolName: string; toolUseId: string; toolInput: Record<string, unknown>; toolIntent?: string; toolDisplayName?: string; toolDisplayMeta?: ToolDisplayMeta; turnId?: string; parentToolUseId?: string; timestamp?: number }
  // toolInput: replaces the input sent with tool_start (a browser_tool password fill is redacted once its result is known)
  | { type: 'tool_result'; sessionId: string; toolUseId: string; toolName: string; result: string; turnId?: string; parentToolUseId?: string; isError?: boolean; timestamp?: number; toolInput?: Record<string, unknown> }
  // messageId: id of the error message the server persisted for this event. Use it as the message's id so the
  // session's lastErrorMessageId (what a failed-status dismissal is keyed to) matches. Absent from older servers.
  | { type: 'error'; sessionId: string; error: string; timestamp?: number; messageId?: string }
  | { type: 'typed_error'; sessionId: string; error: TypedError; timestamp?: number; messageId?: string }
  | { type: 'complete'; sessionId: string; tokenUsage?: Session['tokenUsage']; hasUnread?: boolean; backgroundTasksAlive?: boolean }
  | { type: 'interrupted'; sessionId: string; message?: Message; queuedMessages?: string[] }
  | { type: 'status'; sessionId: string; message: string; statusType?: 'compacting' }
  | { type: 'info'; sessionId: string; message: string; statusType?: 'compaction_complete'; level?: 'info' | 'warning' | 'error' | 'success'; timestamp?: number }
  | { type: 'title_generated'; sessionId: string; title: string }
  | { type: 'title_regenerating'; sessionId: string; isRegenerating: boolean }
  | { type: 'async_operation'; sessionId: string; isOngoing: boolean }
  | { type: 'working_directory_changed'; sessionId: string; workingDirectory: string }
  | { type: 'permission_request'; sessionId: string; request: PermissionRequest }
  // A permission prompt was answered (from any window, the WebUI or a chat binding): drop it everywhere.
  | { type: 'permission_resolved'; sessionId: string; requestId: string; allowed: boolean }
  | { type: 'credential_request'; sessionId: string; request: CredentialRequest }
  | { type: 'permission_mode_changed'; sessionId: string; permissionMode: PermissionMode; previousPermissionMode?: PermissionMode; transitionDisplay?: string; modeVersion?: number; changedAt?: string; changedBy?: PermissionModeState['changedBy'] }
  | { type: 'plan_submitted'; sessionId: string; message: Message }
  | { type: 'sources_changed'; sessionId: string; enabledSourceSlugs: string[] }
  | { type: 'coding_mode_changed'; sessionId: string; codingMode: boolean }
  | { type: 'labels_changed'; sessionId: string; labels: string[] }
  | { type: 'project_id_changed'; sessionId: string; projectId: string | null }
  | { type: 'connection_changed'; sessionId: string; connectionSlug: string; supportsBranching?: boolean }
  | { type: 'task_backgrounded'; sessionId: string; toolUseId: string; taskId: string; intent?: string; turnId?: string; kind?: 'workflow' | 'task'; workflowId?: string }
  | { type: 'shell_backgrounded'; sessionId: string; toolUseId: string; shellId: string; intent?: string; command?: string; turnId?: string }
  // message: status text of a running session tool call (generate_video's "Generating video (~42%, 120s)"), #29
  | { type: 'task_progress'; sessionId: string; toolUseId: string; elapsedSeconds: number; turnId?: string; message?: string }
  | { type: 'task_activity'; sessionId: string; taskId: string; toolUseId?: string; summary?: string; lastToolName?: string; toolUses?: number; turnId?: string }
  | { type: 'task_completed'; sessionId: string; taskId: string; status: 'completed' | 'failed' | 'stopped'; outputFile?: string; summary?: string; turnId?: string; toolUseId?: string; launchedHere?: boolean }
  | { type: 'workflow_agent_completed'; sessionId: string; workflowId: string; agentId: string; turnId?: string }
  | { type: 'shell_killed'; sessionId: string; shellId: string }
  | { type: 'user_message'; sessionId: string; message: Message; status: 'accepted' | 'queued' | 'processing'; optimisticMessageId?: string }
  | { type: 'session_flagged'; sessionId: string }
  | { type: 'session_unflagged'; sessionId: string }
  | { type: 'session_archived'; sessionId: string }
  | { type: 'session_unarchived'; sessionId: string }
  | { type: 'name_changed'; sessionId: string; name?: string }
  | { type: 'session_model_changed'; sessionId: string; model: string | null }
  | { type: 'session_status_changed'; sessionId: string; sessionStatus: SessionStatus }
  | { type: 'session_metadata_changed'; sessionId: string; changes: Partial<Pick<Session, 'taskNodeCount' | 'kanbanColumn' | 'taskDraft' | 'taskSlug' | 'projectId' | 'parentSessionId' | 'isPrivate' | 'privacyMode' | 'team' | 'delegation' | 'llmConnection' | 'model' | 'thinkingLevel' | 'enabledSourceSlugs' | 'failedDismissal' | 'lastErrorMessageId'>> }
  | { type: 'session_deleted'; sessionId: string }
  | { type: 'session_created'; sessionId: string }
  | { type: 'session_shared'; sessionId: string; sharedUrl: string }
  | { type: 'session_unshared'; sessionId: string }
  | { type: 'auth_request'; sessionId: string; message: Message; request: SharedAuthRequest }
  | { type: 'auth_completed'; sessionId: string; requestId: string; success: boolean; cancelled?: boolean; error?: string }
  | { type: 'source_activated'; sessionId: string; sourceSlug: string; originalMessage: string }
  | { type: 'usage_update'; sessionId: string; tokenUsage: Pick<NonNullable<Session['tokenUsage']>, 'inputTokens' | 'contextWindow' | 'contextUsage'> }
  | { type: 'message_annotations_updated'; sessionId: string; messageId: string; annotations: AnnotationV1[] }
  | { type: 'working_directory_error'; sessionId: string; error: string }

export interface SendMessageOptions {
  /** Delivery preference during an active turn. Explicit steer currently falls back to queue. */
  delivery?: 'queue' | 'steer'
  /** Limit this send to public sessions, even if the connection has unlocked Private. */
  publicSessionOnly?: boolean
  skillSlugs?: string[]
  badges?: ContentBadge[]
  optimisticMessageId?: string
  /**
   * When true, the message drives a turn (reaches the model) but is marked
   * `hidden` on the persisted `Message` so it never renders as a transcript
   * bubble. Used for system-generated nudges (e.g. WS2 background-task-completion
   * surfacing) that should wake the agent without looking user-authored.
   */
  hidden?: boolean
  /**
   * Thinking level for this turn only (and its automatic retries); the session's own level is
   * unchanged and no adaptive-thinking check runs. Used by app-driven turns with a known shape,
   * e.g. the tasks:generate authoring turn.
   */
  thinkingLevel?: ThinkingLevel
}

// ---------------------------------------------------------------------------
// Session commands (consolidated operations)
// ---------------------------------------------------------------------------

export type SessionCommand =
  | { type: 'flag' }
  | { type: 'unflag' }
  | { type: 'archive' }
  | { type: 'unarchive' }
  | { type: 'rename'; name: string }
  | { type: 'setSessionStatus'; state: SessionStatus }
  | { type: 'markRead' }
  | { type: 'markUnread' }
  /**
   * Dismiss the session's "failed" status (error as last message and/or failed delegation). Records
   * `failedDismissal` keyed to the current failure, persists it and pushes `session_metadata_changed`
   * `{ failedDismissal, lastErrorMessageId? }`: adopt BOTH, because a live error message has a local id
   * in the renderer and the dismissal is keyed to the server's. Returns `{ dismissed: boolean }`;
   * `false` (no-op) when nothing is failing.
   * The command takes no parameters: the server keys the dismissal to its own persisted error and/or
   * failed delegation, and ignores any extra field.
   */
  | { type: 'dismissFailedStatus' }
  | { type: 'setActiveViewing'; workspaceId: string }
  | { type: 'setPermissionMode'; mode: PermissionMode }
  | { type: 'setThinkingLevel'; level: ThinkingLevel }
  /** The chat's media picker: per role, the models set up and the current choice. Returns `MediaRoleChoices[]`. */
  | { type: 'getMediaChoices' }
  /** Pick the media model for a role in this chat (`null` = automatic). Returns `MediaRoleChoices[]`. */
  | { type: 'setMediaModel'; role: MediaRole; choice: MediaModelChoice | null }
  /**
   * Agent Teams: talk to this team's lead in this session (null = no team, the chief session).
   * Only before the first message (the lead's connection is applied). Returns the updated Session.
   */
  | { type: 'setTeam'; teamSlug: string | null }
  /** Move the session into the workspace's Private list, or back. Moving in needs Private enabled; no PIN either way. */
  | { type: 'setPrivate'; isPrivate: boolean; privacyMode?: 'standard' | 'strict' }
  | { type: 'setCodingMode'; enabled: boolean }
  /** Coding mode is fixed once a session has messages: continue in a new session with it switched. Returns `{ sessionId }`. */
  | { type: 'continueInNewSession'; codingMode: boolean }
  | { type: 'previewCodexContinuation' }
  | { type: 'confirmCodexContinuation'; offerId: string; selected: number[]; prompt: string }
  | { type: 'updateWorkingDirectory'; dir: string }
  | { type: 'setSources'; sourceSlugs: string[] }
  | { type: 'setLabels'; labels: string[] }
  /**
   * Move the session and `additionalSessionIds` (same workspace, at most
   * MAX_PROJECT_MOVE_SESSIONS in all) to a project, `null` = no project; the chats nested under
   * them follow unless one keeps its own project. Returns a `ProjectMoveResult`; an older server
   * returns nothing and moves only the session itself.
   */
  | { type: 'setProjectId'; projectId: string | null; additionalSessionIds?: string[] }
  /** Put chats back as a `ProjectMoveResult` found them (Undo): exactly these, nothing follows. Returns a `ProjectMoveResult`. */
  | { type: 'restoreProjectIds'; sessions: SessionProjectState[] }
  | { type: 'setKanbanColumn'; column: string | null }
  | { type: 'showInFinder' }
  | { type: 'copyPath' }
  | { type: 'shareToViewer' }
  | { type: 'updateShare' }
  | { type: 'revokeShare' }
  | { type: 'refreshTitle' }
  | { type: 'setConnection'; connectionSlug: string; switchAccount?: boolean }
  | { type: 'setPendingPlanExecution'; planPath: string; draftInputSnapshot?: string }
  | { type: 'markCompactionComplete' }
  | { type: 'markPendingPlanExecutionDispatched' }
  | { type: 'clearPendingPlanExecution' }
  | { type: 'addAnnotation'; messageId: string; annotation: AnnotationV1 }
  | { type: 'removeAnnotation'; messageId: string; annotationId: string }
  | { type: 'updateAnnotation'; messageId: string; annotationId: string; patch: Partial<AnnotationV1> }

/** Most chats one `setProjectId` or `restoreProjectIds` command names; clients split a bigger selection. */
export const MAX_PROJECT_MOVE_SESSIONS = 500

export interface CodexContinuationPreview {
  offerId: string
  excerpts: Array<{ role: 'user' | 'assistant'; text: string }>
}

export interface CodexContinuationResult {
  sessionId: string
  accepted: boolean
}

/** A chat's project binding: `projectOverride` = it keeps that project when its parent moves. */
export interface SessionProjectState {
  id: string
  projectId: string | null
  projectOverride: boolean
}

/** A chat a project move changed, with its binding before the move (what Undo restores). */
export interface ProjectMoveEntry {
  id: string
  previousProjectId: string | null
  previousOverride: boolean
}

/** What `setProjectId` and `restoreProjectIds` changed: only chats whose binding differs afterwards. */
export interface ProjectMoveResult {
  moved: ProjectMoveEntry[]
}

export interface NewChatActionParams {
  input?: string
  name?: string
}

// ---------------------------------------------------------------------------
// Permission / credential types
// ---------------------------------------------------------------------------

export type { BasePermissionRequest }

/**
 * Permission request with session context (for multi-session Electron app)
 */
export interface PermissionRequest extends BasePermissionRequest {
  sessionId: string
}

export interface PermissionResponseOptions {
  rememberForMinutes?: number
}

// Re-export for handler convenience
export type { SharedCredentialInputMode as CredentialInputMode }
export type CredentialRequest = SharedCredentialAuthRequest
export type { SharedAuthRequest as AuthRequest }

export interface CredentialResponse {
  type: 'credential'
  value?: string
  username?: string
  password?: string
  headers?: Record<string, string>
  cancelled: boolean
}

// ---------------------------------------------------------------------------
// Inline image preview (file:readImagePreview)
// ---------------------------------------------------------------------------

/**
 * Result of `file:readImagePreview`: a bounded copy of an image for inline display.
 * `width`/`height` are the preview's own size; `sourceWidth`/`sourceHeight` are the original's, so the
 * renderer can reserve the aspect ratio before the data URL decodes.
 */
export interface ImagePreviewResult {
  /** `data:{mime};base64,...` of the preview (never upscaled) */
  dataUrl: string
  /** `image/jpeg` or `image/png`, or the source's own type when its bytes were returned as they are */
  mime: string
  width: number
  height: number
  sourceWidth: number
  sourceHeight: number
}

// ---------------------------------------------------------------------------
// Directory browsing types (remote mode)
// ---------------------------------------------------------------------------

/** Server-side directory listing result (for remote directory browsing). */
export interface DirectoryListingResult {
  /** Normalized absolute path of the listed directory (after resolve(), not symlink-resolved). */
  currentPath: string
  /** Parent directory path, or null if at root. */
  parentPath: string | null
  /** Pre-split breadcrumb segments for display (computed server-side). */
  breadcrumbs: Array<{ name: string; path: string }>
  /** Server platform info. */
  platform: 'win32' | 'darwin' | 'linux'
  /** Whether the server truncated the directory list for safety/performance. */
  truncated: boolean
  /** Total number of matching child directories before truncation. */
  totalEntries: number
  /** Child directory entries. */
  entries: Array<{ name: string; path: string; isSymlink: boolean }>
}

// ---------------------------------------------------------------------------
// File types
// ---------------------------------------------------------------------------

export interface FileAttachment {
  type: 'image' | 'text' | 'pdf' | 'office' | 'audio' | 'unknown'
  path: string
  name: string
  mimeType: string
  base64?: string
  text?: string
  size: number
  thumbnailBase64?: string
}

export interface SessionFile {
  name: string
  path: string
  /** POSIX path relative to the session folder, for `sessions:readFilePreview` (#176). Absent from older servers. */
  relativePath?: string
  type: 'file' | 'directory'
  size?: number
  children?: SessionFile[]
}

export interface FileSearchResult {
  name: string
  path: string
  type: 'file' | 'directory'
  relativePath: string
}

// ---------------------------------------------------------------------------
// LLM connection types
// ---------------------------------------------------------------------------

/**
 * Resolved Anthropic OAuth identity (issue #838), captured from the
 * token-exchange response. Shape mirrors `ClaudeOAuthIdentity` in
 * `auth/claude-oauth.ts`; kept in the protocol layer so DTOs stay decoupled
 * from the auth module. All fields optional and fail-soft.
 */
export interface ClaudeOAuthIdentityDto {
  account?: { uuid?: string; emailAddress?: string }
  organization?: { uuid?: string; name?: string }
}

export interface LlmModelRefreshResult {
  success: boolean
  error?: string
  source?: 'live' | 'cached' | 'bundled' | 'preserved' | 'unavailable'
}

export interface LlmConnectionSetup {
  slug: string
  credential?: string
  baseUrl?: string | null
  defaultModel?: string | null
  models?: string[] | null
  piAuthProvider?: string
  modelSelectionMode?: 'automaticallySyncedFromProvider' | 'userDefined3Tier'
  /** Best/Balanced/Fast dropdown setup only: `models` is [Best, Balanced, Fast] (see LlmConnection.tierList). */
  tierList?: true
  /** When true, reject setup if the connection doesn't already exist (reauth guard). */
  updateOnly?: boolean
  /** Custom endpoint protocol for arbitrary OpenAI/Anthropic-compatible APIs */
  customEndpoint?: CustomEndpointConfig
  /** IAM credentials for Pi+Bedrock (piAuthProvider='amazon-bedrock') connections */
  iamCredentials?: {
    accessKeyId: string
    secretAccessKey: string
    sessionToken?: string
  }
  /** AWS region for Pi+Bedrock connections */
  awsRegion?: string
  /** Bedrock authentication method — determines auth type for Pi+Bedrock connections */
  bedrockAuthMethod?: 'iam_credentials' | 'environment'
  /**
   * Resolved Anthropic OAuth identity (issue #838), threaded through setup so it
   * persists for both new and re-auth connections. Optional and fail-soft.
   */
  oauthIdentity?: ClaudeOAuthIdentityDto
}

export interface TestLlmConnectionParams {
  provider: 'anthropic' | 'pi'
  apiKey: string
  /**
   * Slug of the connection being edited. Lets the server resolve the masked
   * GET_API_KEY placeholder back to the stored credential for the test.
   */
  connectionSlug?: string
  baseUrl?: string
  model?: string
  piAuthProvider?: string
  /** Optional custom endpoint protocol hint so setup tests mirror runtime routing */
  customEndpoint?: CustomEndpointConfig
}

export interface TestLlmConnectionResult {
  success: boolean
  error?: string
  /**
   * Set when the test passed on another model than the provider default it started with
   * (no model was given and the key can't use the default). The setup saves it as the
   * connection's default model.
   */
  model?: string
}

// ---------------------------------------------------------------------------
// Source / skill types
// ---------------------------------------------------------------------------

export interface SkillFile {
  name: string
  type: 'file' | 'directory'
  size?: number
  children?: SkillFile[]
}

export interface OAuthResult {
  success: boolean
  error?: string
}

export interface McpValidationResult {
  success: boolean
  error?: string
  tools?: string[]
}

export interface McpToolWithPermission {
  name: string
  description?: string
  allowed: boolean
}

export interface McpToolsResult {
  success: boolean
  error?: string
  tools?: McpToolWithPermission[]
}

// ---------------------------------------------------------------------------
// Search types
// ---------------------------------------------------------------------------

export interface SessionSearchMatch {
  sessionId: string
  lineNumber: number
  snippet: string
}

export interface SessionSearchResult {
  sessionId: string
  matchCount: number
  matches: SessionSearchMatch[]
}

export interface SessionSearchOptions {
  /**
   * Search private sessions too. Only honoured while this connection has Private unlocked for the
   * workspace; otherwise private session files are never scanned or returned.
   */
  includePrivate?: boolean
}

// ---------------------------------------------------------------------------
// Session result types
// ---------------------------------------------------------------------------

export interface UnreadSummary {
  totalUnreadSessions: number
  byWorkspace: Record<string, number>
  hasUnreadByWorkspace: Record<string, boolean>
}

export interface ShareResult {
  success: boolean
  url?: string
  error?: string
  /** Set when the server refused the upload because sharing is off (Settings → App → Sharing) */
  code?: 'SHARING_DISABLED' | 'SHARING_UNAVAILABLE' | 'SHARING_CONSENT_REQUIRED'
}

export interface RefreshTitleResult {
  success: boolean
  title?: string
  error?: string
}

// ---------------------------------------------------------------------------
// Plan types
// ---------------------------------------------------------------------------

export interface PlanStep {
  id: string
  description: string
  tools?: string[]
  status?: 'pending' | 'in_progress' | 'completed' | 'failed' | 'skipped'
}

export interface Plan {
  id: string
  title: string
  summary?: string
  steps: PlanStep[]
  questions?: string[]
  state?: 'creating' | 'refining' | 'ready' | 'executing' | 'completed' | 'cancelled'
  createdAt?: number
  updatedAt?: number
}

// ---------------------------------------------------------------------------
// System types
// ---------------------------------------------------------------------------

export interface GitBashStatus {
  found: boolean
  path: string | null
  platform: 'win32' | 'darwin' | 'linux'
}

export interface UpdateInfo {
  available: boolean
  currentVersion: string
  latestVersion: string | null
  downloadState: 'idle' | 'downloading' | 'ready' | 'installing' | 'error'
  downloadProgress: number
  /** Short, user-safe message (no stack, URLs or paths). Set when downloadState is 'error'. */
  error?: string
  /** False when this build can't self-update. Absent ⇒ treat as true (older servers). */
  updatesSupported?: boolean
  /** Why updates are unsupported (only when updatesSupported is false). */
  unsupportedReason?: 'dev' | 'platform' | 'not-appimage' | 'no-feed' | 'disabled' | 'web'
  /** Epoch ms of the last completed update check (success or failure). */
  lastCheckedAt?: number
  /** True while an update check request is in flight. */
  checking?: boolean
  /**
   * The "Check for updates automatically" preference (Settings → About). Absent ⇒ true.
   * Only automatic checks (launch and periodic) honour it; a manual check always runs.
   * When `unsupportedReason` is 'disabled' (MUSKEG_DISABLE_UPDATES) the env var wins and
   * no check of any kind runs, whatever this says.
   */
  autoCheckEnabled?: boolean
  /** The kill-switch env var that is set (e.g. MUSKEG_DISABLE_UPDATES), when unsupportedReason is 'disabled'. */
  disabledByEnv?: string
}

// ---------------------------------------------------------------------------
// Workspace types
// ---------------------------------------------------------------------------

export interface WorkspaceSettings {
  name?: string
  model?: string
  permissionMode?: PermissionMode
  cyclablePermissionModes?: PermissionMode[]
  thinkingLevel?: ThinkingLevel
  /** Start new sessions in coding mode */
  codingMode?: boolean
  workingDirectory?: string
  localMcpEnabled?: boolean
  defaultLlmConnection?: string
  enabledSourceSlugs?: string[]
  chatStarters?: Array<{ label: string; prompt: string }>
  /** Private sessions are on (a PIN is set). Read-only here: use the workspacePrivate:* channels. */
  privateSessionsEnabled?: boolean
}

/** Why a Private-sessions PIN call failed. Clients translate the code and fall back to `error`. */
export type PrivatePinErrorCode = 'invalid_format' | 'already_enabled' | 'not_enabled' | 'wrong_pin' | 'locked_out'

/** Result of a Private-sessions PIN check. */
export type PrivatePinResult =
  | { ok: true }
  | { ok: false; error: string; code?: PrivatePinErrorCode; attemptsLeft?: number; retryAfterMs?: number }

export type PrivateMode = 'standard' | 'strict'
export interface WorkspacePrivacyPolicy {
  windowsDirect?: Array<{
    connectionSlug: string
    provider: 'codex' | 'muse' | 'antigravity'
    model: string
    availability: 'unsupported' | 'limited'
    providerHistory: true
    outsideWorkspace: true
    canCreatePublic: boolean
    canCreateStandard: boolean
    acknowledged?: boolean
    acknowledgementToken?: string
    consentReceiptId?: string
    /** Version of the disclosure offered for this direct provider row. */
    policyVersion?: string
    reason?: string
  }>
  defaultPrivateMode: PrivateMode
  /** Older Boolean clients may create Legacy Private only when this is true. */
  legacyPrivateFallbackAvailable?: boolean
  /** Admission is unavailable until authoritative runtime capability integration is ready. */
  admissionAvailable: boolean
  /** Managed Pi host qualification; absent on older servers. */
  managedPiHost?: { support: 'supported' | 'unsupported'; releaseQualified: boolean }
  consentScope: 'attachment'
  policyVersion: 'private-policy-v1'
  strictAvailable: false
  providers: Array<{
    connectionSlug: string
    name: string
    availability: 'unsupported' | 'limited'
    providerHistory: boolean
    outsideWorkspace: boolean
    acknowledged: boolean
    model?: string
    acknowledgementToken?: string
  }>
}

// ---------------------------------------------------------------------------
// Auth result types
// ---------------------------------------------------------------------------

export interface ClaudeOAuthResult {
  success: boolean
  token?: string
  error?: string
  /**
   * Resolved Anthropic identity (issue #838), forwarded to the renderer so it
   * can thread it into the SETUP payload (which is what persists it). Present
   * only when the token-exchange response carried identity.
   */
  identity?: ClaudeOAuthIdentityDto
}

// ---------------------------------------------------------------------------
// Automation types
// ---------------------------------------------------------------------------

export type TestAutomationAction =
  | { type: 'prompt'; prompt: string; llmConnection?: string; model?: string; thinkingLevel?: ThinkingLevel }
  | { type: 'webhook'; url: string; method?: string; headers?: Record<string, string>; bodyFormat?: 'json' | 'form' | 'raw'; body?: unknown; captureResponse?: boolean; auth?: { type: 'basic'; username: string; password: string } | { type: 'bearer'; token: string } }
  | { type: 'script'; script: string; args?: string[]; runtime?: 'bun' | 'node' | 'python3'; timeoutMs?: number; page?: string }

export interface TestAutomationPayload {
  workspaceId: string
  automationId?: string
  automationName?: string
  actions: TestAutomationAction[]
  permissionMode?: PermissionMode
  labels?: string[]
  /** Forwarded from the matcher; routes test-run sessions into a Telegram topic when paired. */
  telegramTopic?: string
  /** Forwarded from the matcher; test-run sessions join the automation's project. */
  projectId?: string
}

export type TestAutomationActionResult =
  | { type: 'prompt'; success: boolean; stderr?: string; sessionId?: string; duration: number }
  | { type: 'webhook'; success: boolean; url: string; statusCode: number; error?: string; duration: number }
  | { type: 'script'; success: boolean; script: string; exitCode: number | null; stdout?: string; error?: string; duration: number }

export interface TestAutomationResult {
  actions: TestAutomationActionResult[]
}

export type { AutomationLoadIssue } from '../automations/types'

/**
 * `automations:get` returns the raw automations.json with this key added: the
 * automations that will not run, and why — computed with the same lenient load
 * the runtime uses, so the screen and the runtime agree. Older clients ignore it.
 */
export const AUTOMATIONS_LOAD_ISSUES_KEY = '_loadIssues'

// ---------------------------------------------------------------------------
// Window types
// ---------------------------------------------------------------------------

export type WindowCloseRequestSource = 'keyboard-shortcut' | 'window-button' | 'unknown'

export interface WindowCloseRequest {
  source: WindowCloseRequestSource
}

// ---------------------------------------------------------------------------
// Browser / navigation types (data shapes used by BroadcastEventMap)
// ---------------------------------------------------------------------------

export interface BrowserInstanceInfo {
  id: string
  url: string
  title: string
  favicon: string | null
  isLoading: boolean
  canGoBack: boolean
  canGoForward: boolean
  boundSessionId: string | null
  ownerType: 'session' | 'manual'
  ownerSessionId: string | null
  isVisible: boolean
  agentControlActive: boolean
  themeColor: string | null
  /**
   * Workspace that owns this browser instance, or `null` for unbound manual
   * windows. Renderers filter the tab strip / status badge by `activeWorkspaceId`
   * so a session in workspace A doesn't see windows opened by workspace B.
   * Missing/null entries always pass the filter — this keeps older renderers
   * and main processes that pre-date the field working unchanged.
   */
  workspaceId?: string | null
}

/**
 * Verdict of a security-challenge check on a browser page (Cloudflare interstitial,
 * captcha challenge, …). Classified in apps/electron/src/main/security-challenge.ts.
 */
export interface BrowserSecurityChallenge {
  /** A blocking challenge from a known provider: the user has to solve it. */
  detected: boolean
  /** Provider behind the evidence ('cloudflare', 'google', 'hcaptcha', …), or 'none'. */
  provider: string
  /** Evidence seen, including context that never decides a verdict. */
  signals: string[]
  /** Evidence too weak for a hand-off, e.g. a visible Turnstile widget: worth a note only. */
  suspected?: boolean
}

export interface DeepLinkNavigation {
  view?: string
  tabType?: string
  tabParams?: Record<string, string>
  action?: string
  actionParams?: Record<string, string>
  /**
   * false when the link came from outside the app: OS open-url, a second instance,
   * or a page in the in-app browser. The renderer must treat it as view-only:
   * ignore mode/send/workdir/systemPrompt (main already strips them), never
   * auto-send, and confirm create/delete/change actions. true only for the app's
   * own links (its openUrl, links clicked in the app window, Crafty, the bundled
   * browser empty-state page). Treat a missing value as false.
   */
  trusted: boolean
}
