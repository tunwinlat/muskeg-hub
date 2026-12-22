/**
 * Session-Scoped Tool Callback Registry
 *
 * Extracted from session-scoped-tools.ts to break the dependency between
 * the callback registry (shared by Claude + Pi paths) and the Claude SDK
 * adapter layer (only used by ClaudeAgent).
 *
 * The registry is a simple Map keyed by sessionId. Each backend registers
 * callbacks when a session starts and merges additional callbacks (e.g.
 * browser pane functions) as they become available.
 */

import type { LLMQueryRequest, LLMQueryResult } from './llm-tool.ts';
import type { SpawnSessionFn } from './spawn-session-tool.ts';
import type { BrowserPaneFns } from './browser-tools.ts';
import type { AuthRequest } from '@craft-agent/session-tools-core';
import { debug } from '../utils/debug.ts';
import { resolveSessionRole } from './session-role.ts';

/**
 * Callbacks that can be registered per-session
 */
export interface SessionScopedToolCallbacks {
  /**
   * Called when a plan is submitted via SubmitPlan tool.
   * Receives the path to the plan markdown file.
   */
  onPlanSubmitted?: (planPath: string) => void;

  /**
   * Called when authentication is requested via OAuth/credential tools.
   * The auth UI should be shown and execution paused.
   */
  onAuthRequest?: (request: AuthRequest) => void;

  /**
   * Agent-native LLM query callback for call_llm tool (OAuth path).
   * Each agent backend sets this to its own queryLlm implementation.
   */
  queryFn?: (request: LLMQueryRequest) => Promise<LLMQueryResult>;

  /**
   * Callback for spawn_session tool — creates an independent session and sends initial prompt.
   * Each agent backend delegates to its onSpawnSession callback.
   */
  spawnSessionFn?: SpawnSessionFn;

  /**
   * Browser pane functions for browser_* tools.
   * Set by the Electron session manager — wraps BrowserPaneManager
   * with the session's bound browser instance.
   */
  browserPaneFns?: BrowserPaneFns;

  /** Set labels on a session (defaults to current). */
  setSessionLabelsFn?: (sessionId: string | undefined, labels: string[]) => void | Promise<void>;
  /** Set status on a session (defaults to current). */
  setSessionStatusFn?: (sessionId: string | undefined, status: string) => void | Promise<void>;
  /** Archive (archived=true) or unarchive (archived=false) a session by ID. */
  archiveSessionFn?: (sessionId: string, archived: boolean) => void | Promise<void>;
  /** Get detailed info about a session (defaults to current). */
  getSessionInfoFn?: (sessionId?: string) => import('@craft-agent/session-tools-core').SessionInfo | null;
  /** List sessions in the workspace with pagination. */
  listSessionsFn?: (options?: import('@craft-agent/session-tools-core').ListSessionsOptions) => import('@craft-agent/session-tools-core').ListSessionsResult;
  /** List background tasks (running + terminal) for a session from the main-process registry. */
  listBackgroundTasksFn?: (sessionId?: string) => import('@craft-agent/session-tools-core').BackgroundTaskInfo[];
  /** Resolve label display names to IDs. */
  resolveLabelsFn?: (labels: string[]) => import('@craft-agent/session-tools-core').ResolvedLabelsResult;
  /** Resolve a status display name to its ID. */
  resolveStatusFn?: (status: string) => import('@craft-agent/session-tools-core').ResolvedStatusResult;
  /** Send a message to another session (inter-session messaging). Resolves with delivery status. */
  /** Agent Teams tools (list/assign/delegate/handover/check/read), provided by the session manager. */
  teamsFns?: import('@craft-agent/session-tools-core').TeamsCapability;
  /** Team worker tools (list/create/update/delegate/archive/review_worker_task), provided by the session manager. */
  workersFns?: import('@craft-agent/session-tools-core').WorkersCapability;
  sendAgentMessageFn?: (sessionId: string, message: string, attachments?: Array<{ path: string; name?: string }>) => Promise<import('@craft-agent/session-tools-core').SendAgentMessageResult>;
  /**
   * Activate a source in the running session (source_test auto-enable flow).
   * Wired by SessionManager to the per-session onSourceActivationRequest callback
   * plus a backend-aware readiness signal (Pi vs Claude).
   */
  activateSourceInSessionFn?: (sourceSlug: string) => Promise<{
    ok: boolean;
    reason?: string;
    availability?: 'immediate' | 'next-turn';
  }>;
  /** Get messaging bindings for a session. */
  getMessagingBindingsFn?: (sessionId: string) => Array<{ platform: string; channelId: string; threadId?: number; channelName?: string; enabled: boolean }>;
  /** Unbind messaging channels from a session. Returns count of removed bindings. */
  unbindMessagingChannelFn?: (sessionId: string, platform?: string) => number;
  /** Create a Craft Agents Task (board card + task.yaml + orchestrator session) without running it. */
  createTaskFn?: (
    input: import('@craft-agent/session-tools-core').CreateTaskInput
  ) => Promise<import('@craft-agent/session-tools-core').CreateTaskResult>;
  /** Create a workspace project from chat (create_project). */
  createProjectFn?: (
    input: import('@craft-agent/session-tools-core').CreateProjectToolInput
  ) => Promise<import('@craft-agent/session-tools-core').CreateProjectToolResult>;
  /** Append a dated note to the session's project MEMORY.md (project_memory_append). */
  appendProjectMemoryFn?: (
    input: import('@craft-agent/session-tools-core').ProjectMemoryAppendInput
  ) => Promise<import('@craft-agent/session-tools-core').ProjectMemoryAppendResult>;
  /** Replace the project's STATE.md ledger; orchestrator only (project_state_update). */
  updateProjectStateFn?: (
    input: import('@craft-agent/session-tools-core').ProjectStateUpdateInput
  ) => Promise<import('@craft-agent/session-tools-core').ProjectStateUpdateResult>;
  /** Explicit coordination with directly linked project orchestrators. */
  projectLinks?: import('@craft-agent/session-tools-core').SessionToolContext['projectLinks'];
  /**
   * Pages tools (list/get/create/update/write data/delete) — grouped in one
   * object because the six operations always ship together. Wired by
   * SessionManager to the invoking session's workspace.
   */
  pages?: import('@craft-agent/session-tools-core').PagesToolCallbacks;
  /**
   * MCP source resources & prompts tools (source_list_resources/read_resource/
   * list_prompts/get_prompt). Wired by SessionManager to the session's MCP pool,
   * read at call time; only the session's enabled, connected sources are reachable.
   */
  mcpSources?: import('@craft-agent/session-tools-core').McpSourceToolCallbacks;
  /**
   * Decision-layer callback for the `decide` tool (Jev / System One). Wired by
   * SessionManager from `@craft-agent/shared/decisions`; gating (Settings switch,
   * feature toggle, key) happens inside the callback at call time.
   */
  decide?: import('@craft-agent/session-tools-core').DecisionToolCallbacks;
  /**
   * PR watcher tools (pr_status / pr_bind / pr_unbind / pr_set_auto_merge) for Coding mode. Wired by
   * SessionManager bound to the invoking session; the server-side watcher holds the credentials.
   */
  prWatch?: import('@craft-agent/session-tools-core').PrWatchToolCallbacks;
  /**
   * Status text of a running session tool call (generate_video's "Generating video (~42%, 120s)"),
   * already throttled per call (tool-call-options.ts). Wired by SessionManager to the UI (#29).
   */
  onToolProgress?: (update: import('./tool-call-options.ts').ToolProgressUpdate) => void;
}

// Registry of callbacks keyed by sessionId
const sessionScopedToolCallbackRegistry = new Map<string, SessionScopedToolCallbacks>();

/**
 * Register callbacks for a specific session
 */
export function registerSessionScopedToolCallbacks(
  sessionId: string,
  callbacks: SessionScopedToolCallbacks
): void {
  sessionScopedToolCallbackRegistry.set(sessionId, callbacks);
  debug('session-scoped-tools', `Registered callbacks for session ${sessionId}`);
}

/**
 * Merge additional callbacks into an existing session's callback set.
 * Used by the Electron session manager to add browser pane functions
 * after the agent has already registered its core callbacks.
 */
export function mergeSessionScopedToolCallbacks(
  sessionId: string,
  callbacks: Partial<SessionScopedToolCallbacks>
): void {
  const existing = sessionScopedToolCallbackRegistry.get(sessionId) ?? {};
  sessionScopedToolCallbackRegistry.set(sessionId, { ...existing, ...callbacks });
  debug('session-scoped-tools', `Merged callbacks for session ${sessionId}`);
}

/**
 * Unregister callbacks for a session
 */
export function unregisterSessionScopedToolCallbacks(sessionId: string): void {
  sessionScopedToolCallbackRegistry.delete(sessionId);
  debug('session-scoped-tools', `Unregistered callbacks for session ${sessionId}`);
}

/**
 * Get callbacks for a session
 */
export function getSessionScopedToolCallbacks(sessionId: string): SessionScopedToolCallbacks | undefined {
  const callbacks = sessionScopedToolCallbackRegistry.get(sessionId);
  if (!callbacks) return callbacks;
  // Team workers (R7): the one choke point every backend reads callbacks through. A worker session
  // resolves only the callbacks of its allowed tools; everything else (spawn, browser, pages, teams,
  // messaging, tasks, projects, plans, auth...) is simply absent, whichever backend asks.
  return resolveSessionRole(sessionId) === 'worker' ? pickWorkerCallbacks(callbacks) : callbacks;
}

/** Callbacks a worker session may use: call_llm (queryFn), decide, read-only MCP source tools, tool progress. */
export const WORKER_CALLBACK_KEYS = ['queryFn', 'decide', 'mcpSources', 'onToolProgress'] as const;

function pickWorkerCallbacks(callbacks: SessionScopedToolCallbacks): SessionScopedToolCallbacks {
  const out: SessionScopedToolCallbacks = {};
  for (const key of WORKER_CALLBACK_KEYS) {
    if (callbacks[key] !== undefined) (out as Record<string, unknown>)[key] = callbacks[key];
  }
  return out;
}
