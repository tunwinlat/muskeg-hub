/**
 * Session Types
 *
 * Types for workspace-scoped sessions.
 * Sessions are stored at {workspaceRootPath}/sessions/{id}/session.jsonl
 *
 * JSONL Format:
 * - Line 1: SessionHeader (metadata + pre-computed fields for fast list loading)
 * - Lines 2+: StoredMessage (one message per line)
 */

import type { PermissionMode } from '../agent/mode-manager.ts';
import type { ThinkingLevel } from '../agent/thinking-levels.ts';
import type { BoundPr, PrMonitorState } from '../protocol/pr-watch.ts';
import type { MediaSelection } from '../media/types.ts';
import type { PreTeamSettings, SessionDelegation, SessionTeamBinding } from '../teams/types.ts';
import type { FailedStatusDismissal } from './failed-dismissal.ts';
import type { StoredAttachment, MessageRole, ToolStatus, AuthRequestType, AuthStatus, CredentialInputMode, StoredMessage, ContextUsageSnapshot } from '@craft-agent/core/types';

/** A user-selected route, never a runtime authority or an executable approval. */
export type WindowsDirectRoute = Readonly<{
  provider: 'codex' | 'muse' | 'antigravity';
  connectionSlug: string;
  model: string;
}>;

/**
 * Session fields that persist to disk.
 * Add new fields here - they automatically propagate to JSONL read/write
 * via pickSessionFields() utility.
 *
 * IMPORTANT: When adding a new field:
 * 1. Add it to this array
 * 2. Add it to SessionConfig interface below
 * 3. Done - serialization is automatic
 */
export const SESSION_PERSISTENT_FIELDS = [
  // Identity
  'id', 'workspaceRootPath', 'sdkSessionId', 'sdkCwd', 'recoveredFrom', 'privateCodexBirthId', 'privateMuseBirthId',
  // Timestamps
  'createdAt', 'lastUsedAt', 'lastMessageAt',
  // Display
  'name', 'isFlagged', 'sessionStatus', 'labels', 'hidden',
  // Read tracking
  'lastReadMessageId', 'hasUnread',
  // Config
  'enabledSourceSlugs', 'permissionMode', 'previousPermissionMode', 'workingDirectory',
  // Model/Connection
  'model', 'llmConnection', 'nativeProvider', 'windowsDirectRoute', 'connectionLocked', 'thinkingLevel',
  // Media models picked in the chat's media picker, per role
  'mediaSelection',
  // In the workspace's Private list
  'isPrivate', 'privacyMode',
  // Agent Teams: profile binding and delegation state
  'team', 'delegation', 'teamContextFingerprint', 'preTeamSettings', 'stoppedByUser',
  // The user dismissed the session's "failed" status (keyed to the error/delegation failure it covered)
  'failedDismissal',
  // Coding mode (lean coding prompt + tool profile; fixed once the session has messages)
  'codingMode',
  // Coding mode: PRs pinned to this session (chat-header PR carousel; see protocol/pr-watch BoundPr)
  'boundPrs',
  // Coding mode: per-PR monitor state (auto-fix toggle + what it last acted on), keyed by PR id
  'prMonitors',
  // Sharing
  'sharedUrl', 'sharedId', 'sharedBaseUrl',
  // Plan execution
  'pendingPlanExecution',
  // Archive
  'isArchived', 'archivedAt',
  // Branching
  'branchFromMessageId',
  'branchFromSdkSessionId',
  'branchFromSessionPath',
  'branchFromSdkCwd',
  'branchFromSdkTurnId',
  // Remote transfer handoff
  'transferredSessionSummary',
  'transferredSessionSummaryApplied',
  // Automation origin
  'triggeredBy',
  // Project binding (workspace-scoped grouping)
  'projectId',
  'projectOverride',
  // Kanban: task/subtask hierarchy + board column
  'parentSessionId',
  'kanbanColumn',
  // Tasks Conductor: link a session back to the task spec / run / DAG node that owns it
  'taskSlug',
  'taskRunId',
  'taskNodeId',
  'taskNodeCount',
  'taskDraft',
  'taskContextFingerprint',
  // Projects: fingerprint of the project state digest last sent to an orchestrator session
  'projectStateFingerprint',
] as const;

export type SessionPersistentField = typeof SESSION_PERSISTENT_FIELDS[number];

/**
 * Session status (user-controlled, never automatic)
 *
 * Dynamic status ID referencing workspace status config.
 * Validated at runtime via validateSessionStatus().
 * Falls back to 'todo' if status doesn't exist.
 */
export type SessionStatus = string;

/**
 * Built-in status IDs (for TypeScript consumers)
 * These are the default statuses but users can add/remove custom ones
 */
export type BuiltInStatusId = 'todo' | 'in-progress' | 'needs-review' | 'done' | 'cancelled';

/**
 * Session token usage tracking
 */
export interface SessionTokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  contextTokens: number;
  costUsd: number;
  /** Some turn reported tokens without a price: costUsd is a lower bound (see addTurnUsage). */
  costUnknown?: true;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  /** Model's context window size in tokens (from SDK modelUsage) */
  contextWindow?: number;
  /** Current occupancy, independent from billable/cumulative token counters. */
  contextUsage?: ContextUsageSnapshot;
  /** Backend running totals already counted into costUsd/outputTokens (see AgentEventUsage.runningTotals). */
  lastRunningTotals?: { costUsd: number; outputTokens: number };
}

/**
 * Stored message format (simplified for persistence)
 * Re-exported from @craft-agent/core for convenience
 */
export type { StoredMessage } from '@craft-agent/core/types';

/**
 * Session configuration (persisted metadata)
 */
export interface SessionConfig {
  id: string;
  /** Host-only enrollment reference. It is never admission proof on its own. */
  privateCodexBirthId?: string;
  /** Provenance only; never used to resume the original SDK session. */
  recoveredFrom?: { sessionId: string; sdkSessionId: string; sdkCwd: string; recoveryNonce?: string };
  /** SDK session ID (captured after first message) */
  sdkSessionId?: string;
  /** Workspace root path this session belongs to */
  workspaceRootPath: string;
  /** Optional user-defined name */
  name?: string;
  createdAt: number;
  lastUsedAt: number;
  /** Timestamp of last meaningful message (user or final assistant). Used for date grouping in session list.
   *  Separate from lastUsedAt which tracks any session access (auto-save, open to read, etc.). */
  lastMessageAt?: number;
  /** Whether this session is flagged */
  isFlagged?: boolean;
  /** Permission mode for this session ('safe', 'ask', 'guarded', 'allow-all') */
  permissionMode?: PermissionMode;
  /** Previous permission mode (used to preserve modeTransition context across restarts) */
  previousPermissionMode?: PermissionMode;
  /** User-controlled session status - determines inbox vs completed */
  sessionStatus?: SessionStatus;
  /** Labels applied to this session (bare IDs or "id::value" entries) */
  labels?: string[];
  /** ID of last message user has read */
  lastReadMessageId?: string;
  /**
   * Explicit unread flag - single source of truth for NEW badge.
   * Set to true when assistant message completes while user is NOT viewing.
   * Set to false when user views the session (and not processing).
   */
  hasUnread?: boolean;
  /** Per-session source selection (source slugs) */
  enabledSourceSlugs?: string[];
  /** Working directory for this session (used by agent for bash commands and context) */
  workingDirectory?: string;
  /** SDK cwd for session storage - set once at creation, never changes. Ensures SDK can find session transcripts regardless of workingDirectory changes. */
  sdkCwd?: string;
  /** Shared viewer URL (if shared via viewer) */
  sharedUrl?: string;
  /** Shared session ID in viewer (for revoke) */
  sharedId?: string;
  /** Viewer base URL the share was uploaded to; revoke/update go there (absent: shared before 1.0.2, built-in default) */
  sharedBaseUrl?: string;
  /** Model to use for this session (overrides global config if set) */
  model?: string;
  /** LLM connection slug for this session (locked after first message) */
  llmConnection?: string;
  /** Host provider selected for this chat, even before a provider session ID exists. */
  nativeProvider?: 'antigravity' | 'muse';
  windowsDirectRoute?: WindowsDirectRoute;
  privateMuseBirthId?: string;
  /** Whether the connection is locked (cannot be changed after first agent creation) */
  connectionLocked?: boolean;
  /** Thinking level for this session ('off', 'think', 'max') */
  thinkingLevel?: ThinkingLevel;
  /** Media models picked in the chat's media picker, per role (always used for that role). */
  mediaSelection?: MediaSelection;
  /** In the workspace's Private list: hidden elsewhere, opened with the workspace PIN. */
  isPrivate?: boolean;
  /** Absent on legacy Private sessions. */
  privacyMode?: 'standard' | 'strict';
  /** Agent Teams: the profile this session acts as. */
  team?: SessionTeamBinding;
  /** Agent Teams: set on a session started by another one through the team tools. */
  delegation?: SessionDelegation;
  /** Agent Teams: fingerprint of the team context last sent to the agent. */
  teamContextFingerprint?: string;
  /** Agent Teams: the session's settings before the team's lead settings were applied (restored when the team is cleared or switched). */
  preTeamSettings?: PreTeamSettings;
  /**
   * Agent Teams: the user stopped this session. Team reports reaching it are recorded without a turn
   * until someone sends it a message (server-side only; not sent to the renderer).
   */
  stoppedByUser?: boolean;
  /** The user dismissed this session's "failed" status; keyed to the failure it covered (see failed-dismissal.ts). */
  failedDismissal?: FailedStatusDismissal;
  /** Coding mode: lean coding system prompt and session-tool profile. Fixed once the session has messages. */
  codingMode?: boolean;
  /** Coding mode: PRs pinned to this session, shown in the chat-header PR carousel (pr_bind / pr_unbind). */
  boundPrs?: BoundPr[];
  /** Coding mode: per-PR monitor state (auto-fix), keyed by PR id `host/owner/repo#number`. */
  prMonitors?: Record<string, PrMonitorState>;
  /**
   * Pending plan execution state - tracks "Accept & Compact" flow.
   * When set, indicates a plan needs to be executed after compaction completes.
   * Cleared on: successful execution, new user message, or manual clear.
   */
  pendingPlanExecution?: {
    /** Path to the plan file to execute */
    planPath: string;
    /** Optional snapshot of draft input captured at accept time */
    draftInputSnapshot?: string;
    /** Whether we're still waiting for compaction to complete */
    awaitingCompaction: boolean;
    /** Whether execution has already been dispatched from the UI. */
    executionDispatched?: boolean;
  };
  /** When true, session is hidden from session list (e.g., mini edit sessions) */
  hidden?: boolean;
  /** Whether this session is archived */
  isArchived?: boolean;
  /** Timestamp when session was archived (for retention policy) */
  archivedAt?: number;
  /**
   * Message ID this session was branched from.
   * Branching semantics are a hard cutoff: model context must not include parent messages after this message.
   */
  branchFromMessageId?: string;
  /**
   * Parent session's SDK session ID (optional, only for provider strategies that support strict SDK-level forking).
   */
  branchFromSdkSessionId?: string;
  /**
   * Parent session's storage path (optional, only when provider-level forking needs parent session files).
   */
  branchFromSessionPath?: string;
  /**
   * Parent session's sdkCwd (optional). SDK session files are stored per-CWD
   * (`~/.claude/projects/{cwd-hash}/`), so forking requires the child subprocess
   * to use the parent's CWD to locate the parent's session file.
   */
  branchFromSdkCwd?: string;
  /**
   * Provider-native branch anchor at the branch point.
   * - Claude: assistant message UUID (used as `resumeSessionAt`)
   * - Pi: session entry ID (used with SessionManager.branch(anchor))
   */
  branchFromSdkTurnId?: string;
  /** One-shot hidden summary injected on the first turn after a remote transfer. */
  transferredSessionSummary?: string;
  /** Whether the transferred-session summary has already been injected. */
  transferredSessionSummaryApplied?: boolean;
  /** Metadata for sessions created by automations */
  triggeredBy?: {
    automationName?: string;
    /** Matcher id of the automation that created the session (loop guard: it never re-triggers itself). */
    automationId?: string;
    event?: string;
    timestamp?: number;
    /** 1 for a session an automation created from a user event; +1 per automation-created hop. */
    depth?: number;
  };
  /** Workspace-scoped project id this session belongs to (undefined = unbound). */
  projectId?: string;
  /** This child explicitly uses a different project (or no project) instead of following its parent. */
  projectOverride?: true;
  /** Parent session id — when set, this session is a subtask of the parent (undefined = top-level task). */
  parentSessionId?: string;
  /** Kanban board column id ('todo' | 'in-progress' | 'done'). Drag-to-move target; independent of sessionStatus. */
  kanbanColumn?: string;
  /** Tasks Conductor: slug of the task spec this session belongs to (orchestrator + child nodes). */
  taskSlug?: string;
  /** Tasks Conductor: id of the run that spawned this child session (child nodes only). */
  taskRunId?: string;
  /** Tasks Conductor: id of the DAG node this child session executes (child nodes only). */
  taskNodeId?: string;
  /** Tasks Conductor: total DAG node count (orchestrator only) — board progress denominator that stays stable while children spawn lazily. */
  taskNodeCount?: number;
  /** Tasks Conductor: generate-time draft orchestrator. Hidden from the board until adopted (promoted) by createTask. */
  taskDraft?: boolean;
  /** Tasks Conductor: fingerprint of the task spec context last sent to this task session's agent (sent again when the spec changes). */
  taskContextFingerprint?: string;
  /** Projects: fingerprint of the project state digest (STATE.md + open delegations) last sent to this orchestrator session (sent again when it changes and after compaction). */
  projectStateFingerprint?: string;
}

/**
 * Stored session with conversation data
 */
export interface StoredSession extends SessionConfig {
  messages: StoredMessage[];
  tokenUsage: SessionTokenUsage;
}

/**
 * Session header - line 1 of session.jsonl
 *
 * Contains all metadata needed for list views (pre-computed at save time).
 * This enables fast session listing without parsing message content.
 */
export interface SessionHeader {
  id: string;
  privateCodexBirthId?: string;
  /** Provenance only; never used to resume the original SDK session. */
  recoveredFrom?: { sessionId: string; sdkSessionId: string; sdkCwd: string; recoveryNonce?: string };
  /** SDK session ID (captured after first message) */
  sdkSessionId?: string;
  /** Workspace root path (stored as portable path, e.g., ~/.craft-agent/...) */
  workspaceRootPath: string;
  /** Optional user-defined name */
  name?: string;
  createdAt: number;
  lastUsedAt: number;
  /** Timestamp of last meaningful message — persisted separately from lastUsedAt for stable date grouping across restarts. */
  lastMessageAt?: number;
  /** Whether this session is flagged */
  isFlagged?: boolean;
  /** Permission mode for this session ('safe', 'ask', 'guarded', 'allow-all') */
  permissionMode?: PermissionMode;
  /** Previous permission mode (used to preserve modeTransition context across restarts) */
  previousPermissionMode?: PermissionMode;
  /** User-controlled session status - determines inbox vs completed */
  sessionStatus?: SessionStatus;
  /** Labels applied to this session (bare IDs or "id::value" entries) */
  labels?: string[];
  /** ID of last message user has read */
  lastReadMessageId?: string;
  /**
   * Explicit unread flag - single source of truth for NEW badge.
   * Set to true when assistant message completes while user is NOT viewing.
   * Set to false when user views the session (and not processing).
   */
  hasUnread?: boolean;
  /** Per-session source selection (source slugs) */
  enabledSourceSlugs?: string[];
  /** Working directory for this session (used by agent for bash commands and context) */
  workingDirectory?: string;
  /** SDK cwd for session storage - set once at creation, never changes */
  sdkCwd?: string;
  /** Shared viewer URL (if shared via viewer) */
  sharedUrl?: string;
  /** Shared session ID in viewer (for revoke) */
  sharedId?: string;
  /** Viewer base URL the share was uploaded to; revoke/update go there (absent: shared before 1.0.2, built-in default) */
  sharedBaseUrl?: string;
  /** Model to use for this session (overrides global config if set) */
  model?: string;
  /** LLM connection slug for this session (locked after first message) */
  llmConnection?: string;
  nativeProvider?: 'antigravity' | 'muse';
  windowsDirectRoute?: WindowsDirectRoute;
  privateMuseBirthId?: string;
  /** Whether the connection is locked (cannot be changed after first agent creation) */
  connectionLocked?: boolean;
  /** Thinking level for this session ('off', 'think', 'max') */
  thinkingLevel?: ThinkingLevel;
  /** Media models picked in the chat's media picker, per role (always used for that role). */
  mediaSelection?: MediaSelection;
  /** In the workspace's Private list: hidden elsewhere, opened with the workspace PIN. */
  isPrivate?: boolean;
  privacyMode?: 'standard' | 'strict';
  /** Agent Teams: the profile this session acts as. */
  team?: SessionTeamBinding;
  /** Agent Teams: set on a session started by another one through the team tools. */
  delegation?: SessionDelegation;
  /** Agent Teams: fingerprint of the team context last sent to the agent. */
  teamContextFingerprint?: string;
  /** Agent Teams: the session's settings before the team's lead settings were applied (restored when the team is cleared or switched). */
  preTeamSettings?: PreTeamSettings;
  /**
   * Agent Teams: the user stopped this session. Team reports reaching it are recorded without a turn
   * until someone sends it a message (server-side only; not sent to the renderer).
   */
  stoppedByUser?: boolean;
  /** The user dismissed this session's "failed" status; keyed to the failure it covered (see failed-dismissal.ts). */
  failedDismissal?: FailedStatusDismissal;
  /** Coding mode: lean coding system prompt and session-tool profile. Fixed once the session has messages. */
  codingMode?: boolean;
  /** Coding mode: PRs pinned to this session, shown in the chat-header PR carousel (pr_bind / pr_unbind). */
  boundPrs?: BoundPr[];
  /** Coding mode: per-PR monitor state (auto-fix), keyed by PR id `host/owner/repo#number`. */
  prMonitors?: Record<string, PrMonitorState>;
  /**
   * Pending plan execution state - tracks "Accept & Compact" flow.
   * When set, indicates a plan needs to be executed after compaction completes.
   * Cleared on: successful execution, new user message, or manual clear.
   */
  pendingPlanExecution?: {
    /** Path to the plan file to execute */
    planPath: string;
    /** Optional snapshot of draft input captured at accept time */
    draftInputSnapshot?: string;
    /** Whether we're still waiting for compaction to complete */
    awaitingCompaction: boolean;
    /** Whether execution has already been dispatched from the UI. */
    executionDispatched?: boolean;
  };
  /** When true, session is hidden from session list (e.g., mini edit sessions) */
  hidden?: boolean;
  /** Whether this session is archived */
  isArchived?: boolean;
  /** Timestamp when session was archived (for retention policy) */
  archivedAt?: number;
  /** One-shot hidden summary injected on the first turn after a remote transfer. */
  transferredSessionSummary?: string;
  /** Whether the transferred-session summary has already been injected. */
  transferredSessionSummaryApplied?: boolean;
  /** Metadata for sessions created by automations */
  triggeredBy?: {
    automationName?: string;
    /** Matcher id of the automation that created the session (loop guard: it never re-triggers itself). */
    automationId?: string;
    event?: string;
    timestamp?: number;
    /** 1 for a session an automation created from a user event; +1 per automation-created hop. */
    depth?: number;
  };
  /** Workspace-scoped project id this session belongs to (undefined = unbound). */
  projectId?: string;
  /** This child explicitly uses a different project (or no project) instead of following its parent. */
  projectOverride?: true;
  /** Parent session id — when set, this session is a subtask of the parent (undefined = top-level task). */
  parentSessionId?: string;
  /** Kanban board column id ('todo' | 'in-progress' | 'done'). Drag-to-move target; independent of sessionStatus. */
  kanbanColumn?: string;
  /** Tasks Conductor: slug of the task spec this session belongs to (orchestrator + child nodes). */
  taskSlug?: string;
  /** Tasks Conductor: id of the run that spawned this child session (child nodes only). */
  taskRunId?: string;
  /** Tasks Conductor: id of the DAG node this child session executes (child nodes only). */
  taskNodeId?: string;
  /** Tasks Conductor: total DAG node count (orchestrator only) — board progress denominator that stays stable while children spawn lazily. */
  taskNodeCount?: number;
  /** Tasks Conductor: generate-time draft orchestrator. Hidden from the board until adopted (promoted) by createTask. */
  taskDraft?: boolean;
  /** Tasks Conductor: fingerprint of the task spec context last sent to this task session's agent (sent again when the spec changes). */
  taskContextFingerprint?: string;
  /** Projects: fingerprint of the project state digest (STATE.md + open delegations) last sent to this orchestrator session (sent again when it changes and after compaction). */
  projectStateFingerprint?: string;
  // Pre-computed fields for fast list loading
  /** Number of messages in session */
  messageCount: number;
  /** Role/type of the last message (for badge display without loading messages) */
  lastMessageRole?: 'user' | 'assistant' | 'plan' | 'tool' | 'error';
  /** Preview of first user message (first 150 chars) */
  preview?: string;
  /** Token usage statistics */
  tokenUsage: SessionTokenUsage;
  /** ID of the last final (non-intermediate) assistant message - for unread detection without loading messages */
  lastFinalMessageId?: string;
  /** ID of the latest error message in the session - keys failedDismissal; pre-computed like lastFinalMessageId */
  lastErrorMessageId?: string;
}

/**
 * Session metadata (lightweight, for lists)
 */
export interface SessionMetadata {
  id: string;
  privateCodexBirthId?: string;
  workspaceRootPath: string;
  name?: string;
  createdAt: number;
  lastUsedAt: number;
  /** Timestamp of last meaningful message — used for date grouping. Falls back to lastUsedAt for pre-fix sessions. */
  lastMessageAt?: number;
  messageCount: number;
  /** Preview of first user message */
  preview?: string;
  sdkSessionId?: string;
  /** Whether this session is flagged */
  isFlagged?: boolean;
  /** User-controlled session status */
  sessionStatus?: SessionStatus;
  /** Labels applied to this session (bare IDs or "id::value" entries) */
  labels?: string[];
  /** Explicit per-session source selection (absent = follow workspace defaults) */
  enabledSourceSlugs?: string[];
  /** Permission mode for this session */
  permissionMode?: PermissionMode;
  /** Previous permission mode (used to preserve modeTransition context across restarts) */
  previousPermissionMode?: PermissionMode;
  /** Number of plan files for this session */
  planCount?: number;
  /** Shared viewer URL (if shared via viewer) */
  sharedUrl?: string;
  /** Shared session ID in viewer (for revoke) */
  sharedId?: string;
  /** Viewer base URL the share was uploaded to; revoke/update go there (absent: shared before 1.0.2, built-in default) */
  sharedBaseUrl?: string;
  /** Working directory for this session */
  workingDirectory?: string;
  /** SDK cwd for session storage - set once at creation, never changes */
  sdkCwd?: string;
  /** Role/type of the last message (for badge display without loading messages) */
  lastMessageRole?: 'user' | 'assistant' | 'plan' | 'tool' | 'error';
  /** Model to use for this session (overrides global config if set) */
  model?: string;
  /** LLM connection slug for this session (locked after first message) */
  llmConnection?: string;
  nativeProvider?: 'antigravity' | 'muse';
  windowsDirectRoute?: WindowsDirectRoute;
  privateMuseBirthId?: string;
  /** Whether the connection is locked (cannot be changed after first agent creation) */
  connectionLocked?: boolean;
  /** Thinking level for this session ('off', 'think', 'max') */
  thinkingLevel?: ThinkingLevel;
  /** Media models picked in the chat's media picker, per role (always used for that role). */
  mediaSelection?: MediaSelection;
  /** In the workspace's Private list: hidden elsewhere, opened with the workspace PIN. */
  isPrivate?: boolean;
  privacyMode?: 'standard' | 'strict';
  /** Agent Teams: the profile this session acts as. */
  team?: SessionTeamBinding;
  /** Agent Teams: set on a session started by another one through the team tools. */
  delegation?: SessionDelegation;
  /** Agent Teams: fingerprint of the team context last sent to the agent. */
  teamContextFingerprint?: string;
  /** Agent Teams: the session's settings before the team's lead settings were applied (restored when the team is cleared or switched). */
  preTeamSettings?: PreTeamSettings;
  /**
   * Agent Teams: the user stopped this session. Team reports reaching it are recorded without a turn
   * until someone sends it a message (server-side only; not sent to the renderer).
   */
  stoppedByUser?: boolean;
  /** The user dismissed this session's "failed" status; keyed to the failure it covered (see failed-dismissal.ts). */
  failedDismissal?: FailedStatusDismissal;
  /** Coding mode: lean coding system prompt and session-tool profile. Fixed once the session has messages. */
  codingMode?: boolean;
  /** Coding mode: PRs pinned to this session, shown in the chat-header PR carousel (pr_bind / pr_unbind). */
  boundPrs?: BoundPr[];
  /** Coding mode: per-PR monitor state (auto-fix), keyed by PR id `host/owner/repo#number`. */
  prMonitors?: Record<string, PrMonitorState>;
  /** ID of last message user has read - for unread detection */
  lastReadMessageId?: string;
  /** ID of the last final (non-intermediate) assistant message - for unread detection */
  lastFinalMessageId?: string;
  /** ID of the latest error message in the session - keys failedDismissal; pre-computed like lastFinalMessageId */
  lastErrorMessageId?: string;
  /**
   * Explicit unread flag - single source of truth for NEW badge.
   * Set to true when assistant message completes while user is NOT viewing.
   * Set to false when user views the session (and not processing).
   */
  hasUnread?: boolean;
  /** Token usage statistics (from JSONL header, available without loading messages) */
  tokenUsage?: SessionTokenUsage;
  /** When true, session is hidden from session list (e.g., mini edit sessions) */
  hidden?: boolean;
  /** Whether this session is archived */
  isArchived?: boolean;
  /** Timestamp when session was archived (for retention policy) */
  archivedAt?: number;
  /** Message ID that this session was branched from (hard context cutoff marker). */
  branchFromMessageId?: string;
  /** Workspace-scoped project id this session belongs to (undefined = unbound). */
  projectId?: string;
  /** This child explicitly uses a different project (or no project) instead of following its parent. */
  projectOverride?: true;
  /** Parent session id — when set, this session is a subtask of the parent (undefined = top-level task). */
  parentSessionId?: string;
  /** Kanban board column id ('todo' | 'in-progress' | 'done'). Drag-to-move target; independent of sessionStatus. */
  kanbanColumn?: string;
  /** Tasks Conductor: slug of the task spec this session belongs to (orchestrator + child nodes). */
  taskSlug?: string;
  /** Tasks Conductor: id of the run that spawned this child session (child nodes only). */
  taskRunId?: string;
  /** Tasks Conductor: id of the DAG node this child session executes (child nodes only). */
  taskNodeId?: string;
  /** Tasks Conductor: total DAG node count (orchestrator only) — board progress denominator that stays stable while children spawn lazily. */
  taskNodeCount?: number;
  /** Tasks Conductor: generate-time draft orchestrator. Hidden from the board until adopted (promoted) by createTask. */
  taskDraft?: boolean;
  /** Tasks Conductor: fingerprint of the task spec context last sent to this task session's agent (sent again when the spec changes). */
  taskContextFingerprint?: string;
  /** Projects: fingerprint of the project state digest (STATE.md + open delegations) last sent to this orchestrator session (sent again when it changes and after compaction). */
  projectStateFingerprint?: string;
}
