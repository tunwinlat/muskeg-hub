import { mergeLiveTranscript } from '../lib/live-transcript'
import { selectProjectMapRows } from '../lib/project-map-refresh'
import { indexDelegations, type DelegationIndex, type DelegatedSession } from "../components/teams/chat/team-chat-helpers"
/**
 * Per-Session State Management with Jotai
 *
 * Uses atomFamily to create isolated atoms per session.
 * Updates to one session don't trigger re-renders in other sessions.
 *
 * This solves the performance issue where streaming in Session A
 * caused re-renders and focus loss in Session B.
 */

import { atom } from 'jotai'
import type { Getter, Setter } from 'jotai/vanilla'
import { atomFamily } from 'jotai-family'
import type { Session, Message } from '../../shared/types'
import {
  isPrivateLockedError,
  isPrivateUnlockedFor,
  isRedactedPrivateSession,
  mergePrivateSessionContent,
  privateUnlockedWorkspacesAtom,
  privateUnlockGenerationsAtom,
  revokePrivateUnlocksFromMetadataAtom,
  redactPrivateSession,
  withoutWorkspaces,
} from './private-sessions'

/**
 * Session metadata for list display (lightweight, no messages)
 * Used by SessionList to avoid re-rendering on message changes
 */
export interface SessionMeta {
  isRecovered?: boolean
  id: string
  name?: string
  /** Preview of first user message (for title fallback) */
  preview?: string
  workspaceId: string
  lastMessageAt?: number
  isProcessing?: boolean
  isFlagged?: boolean
  lastReadMessageId?: string
  workingDirectory?: string
  enabledSourceSlugs?: string[]
  /** Coding mode: lean coding prompt and session tools (shown as a glyph in the session list) */
  codingMode?: boolean
  /** Shared viewer URL (if shared via viewer) */
  sharedUrl?: string
  /** Shared session ID in viewer (for revoke) */
  sharedId?: string
  /** ID of the last final (non-intermediate) assistant message - for unread detection */
  lastFinalMessageId?: string
  /**
   * Explicit unread flag - single source of truth for NEW badge.
   * Set to true when assistant message completes while user is NOT viewing.
   * Set to false when user views the session (and not processing).
   */
  hasUnread?: boolean
  /** Labels for filtering (additive tags, many-per-session) */
  labels?: string[]
  /** Permission mode ('safe', 'ask', 'guarded', 'allow-all') — used by view expressions */
  permissionMode?: string
  /** Session status for filtering */
  sessionStatus?: string
  /** Role/type of the last message (for badge display without loading messages) */
  lastMessageRole?: 'user' | 'assistant' | 'plan' | 'tool' | 'error'
  /** Id of the latest error message; the key a failed-status dismissal is matched against */
  lastErrorMessageId?: string
  /** The user dismissed the session's failed status (keyed to the failure it covered) */
  failedDismissal?: import('@craft-agent/shared/sessions/failed-dismissal').FailedStatusDismissal
  /** Whether an async operation is ongoing (sharing, updating share, revoking, title regeneration) */
  isAsyncOperationOngoing?: boolean
  /** @deprecated Use isAsyncOperationOngoing instead */
  isRegeneratingTitle?: boolean
  /** Model override for this session */
  model?: string
  /** LLM connection slug for this session */
  llmConnection?: string
  windowsDirectRoute?: { provider: 'codex' | 'muse' | 'antigravity'; connectionSlug: string; model: string }
  /** Token usage stats (from JSONL header, available without loading messages) */
  tokenUsage?: {
    inputTokens: number
    outputTokens: number
    totalTokens: number
    costUsd: number
    /** Some turn reported tokens without a price: costUsd is a lower bound */
    costUnknown?: true
    contextTokens: number
  }
  /** When the session was created (ms timestamp) */
  createdAt?: number
  /** Total number of messages in this session */
  messageCount?: number
  /** When true, session is hidden from session list (e.g., mini edit sessions) */
  hidden?: boolean
  /** Whether this session is archived */
  isArchived?: boolean
  /** Timestamp when session was archived (for retention policy) */
  archivedAt?: number
  /** In the workspace's Private list (hidden elsewhere; opened with the workspace PIN) */
  isPrivate?: boolean
  /**
   * A private session without its name and preview: sent so by the server while Private is locked
   * for this connection, or redacted here on relock. Shown as "Private session" (#14).
   */
  privateLocked?: boolean
  /** Agent Teams: the profile this session acts as (team lead or member) */
  team?: import('@craft-agent/shared/teams/types').SessionTeamBinding
  /** Agent Teams: set on a session started by another one through the team tools */
  delegation?: import('@craft-agent/shared/teams/types').SessionDelegation
  /** Set when an automation created the session (listed under Automation runs) */
  triggeredBy?: { automationName?: string; automationId?: string; event?: string; timestamp?: number; depth?: number }
  /** Workspace-scoped project id this session is bound to (undefined = unbound) */
  projectId?: string
  /** Parent session id — when set, this session is a subtask of the parent (undefined = top-level task) */
  parentSessionId?: string
  /** Id of the session this one was branched from (undefined = not a branch) */
  branchFromSessionId?: string
  /** Kanban board column id ('todo' | 'in-progress' | 'done'); independent of sessionStatus */
  kanbanColumn?: string
  /** Tasks Conductor: slug of the task spec this session belongs to (orchestrator + child nodes) */
  taskSlug?: string
  /** Tasks Conductor: id of the run that spawned this child session (Conductor-owned children only) */
  taskRunId?: string
  /** Tasks Conductor: id of the DAG node this child session executes (Conductor-owned children only) */
  taskNodeId?: string
  /** Tasks Conductor: total DAG node count (orchestrator only) — stable board progress denominator while children spawn lazily */
  taskNodeCount?: number
  /** Tasks Conductor: a generate-time draft orchestrator, hidden from the board until adopted by createTask. */
  taskDraft?: boolean
}

/**
 * Find the last final (non-intermediate) assistant or plan message ID
 */
function findLastFinalMessageId(messages: Message[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    // Include plan messages as final responses (they're AI-generated content)
    if ((msg.role === 'assistant' || msg.role === 'plan') && !msg.isIntermediate) {
      return msg.id
    }
  }
  return undefined
}

/**
 * Extract metadata from a full session object
 */
export function extractSessionMeta(session: Session): SessionMeta {
  const messages = session.messages || []

  // Destructure fields that don't exist on SessionMeta or need overrides
  const {
    messages: _msgs, sessionFolderPath: _sf, supportsBranching: _sb,
    workspaceName: _wn, thinkingLevel: _tl, currentStatus: _cs,
    isAsyncOperationOngoing, isRegeneratingTitle,
    messageCount, lastFinalMessageId: sessionLastFinal,
    ...sessionFields
  } = session

  return {
    ...sessionFields,
    lastFinalMessageId: sessionLastFinal ?? findLastFinalMessageId(messages),
    // Math.max, not ??: streaming appends grow `messages` without touching the
    // session's `messageCount` field, so a defined-but-stale count (stamped at
    // load/creation) must never shadow the live length. Meta-only sessions
    // (empty `messages`) keep the server/header count.
    messageCount: Math.max(messageCount ?? 0, messages.length),
    isAsyncOperationOngoing: isAsyncOperationOngoing ?? isRegeneratingTitle,
    isRegeneratingTitle,
  } as SessionMeta
}

/** Shallow equality of two session metas (own keys compared with Object.is). */
export function sessionMetaEqual(a: SessionMeta, b: SessionMeta): boolean {
  if (a === b) return true
  const aRecord = a as unknown as Record<string, unknown>
  const bRecord = b as unknown as Record<string, unknown>
  const aKeys = Object.keys(aRecord)
  if (aKeys.length !== Object.keys(bRecord).length) return false
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bRecord, key) || !Object.is(aRecord[key], bRecord[key])) return false
  }
  return true
}

/**
 * Atom family for individual session state
 * Each session gets its own atom - updates are isolated
 */
export const sessionAtomFamily = atomFamily(
  (_sessionId: string) => atom<Session | null>(null),
  (a, b) => a === b
)

/**
 * Atom for session metadata map (for list display)
 * Only contains lightweight data needed for SessionList
 */
const sessionMetaStorageAtom = atom<Map<string, SessionMeta>>(new Map())
export const delegationIndexAtom = atom<DelegationIndex>(new Map())

/** Full replacements rebuild the index; individual writes use setSessionMetaAtom. */
export const sessionMetaMapAtom = atom(
  get => get(sessionMetaStorageAtom),
  (get, set, update: Map<string, SessionMeta> | ((previous: Map<string, SessionMeta>) => Map<string, SessionMeta>)) => {
    const next = typeof update === "function" ? update(get(sessionMetaStorageAtom)) : update
    set(sessionMetaStorageAtom, next)
    set(delegationIndexAtom, indexDelegations(next.values()))
  },
)

export const setSessionMetaAtom = atom(null, (get, set, id: string, next: SessionMeta | undefined) => {
  const map = get(sessionMetaStorageAtom)
  const previous = map.get(id)
  const updated = new Map(map)
  if (next) updated.set(id, next)
  else updated.delete(id)
  set(sessionMetaStorageAtom, updated)
  const parent = (meta: SessionMeta | undefined) => meta?.delegation && meta.parentSessionId && meta.parentSessionId !== meta.id ? meta.parentSessionId : undefined
  const oldParent = parent(previous)
  const newParent = parent(next)
  if (!oldParent && !newParent) return
  const index = new Map(get(delegationIndexAtom))
  if (oldParent) {
    const siblings = (index.get(oldParent) ?? []).filter(item => item.id !== id)
    if (siblings.length) index.set(oldParent, siblings)
    else index.delete(oldParent)
  }
  if (newParent && next) index.set(newParent, [...(index.get(newParent) ?? []), next as DelegatedSession])
  set(delegationIndexAtom, index)
})

/**
 * Derived atom: ordered list of session IDs (for list ordering)
 */
export const sessionIdsAtom = atom<string[]>([])

/**
 * Track which sessions have had their messages loaded (for lazy loading)
 * Sessions are loaded with empty messages initially, messages are fetched on-demand
 */
export const loadedSessionsAtom = atom<Set<string>>(new Set<string>())

/**
 * Promise cache for deduplicating concurrent session load requests.
 * Prevents race condition where multiple calls (e.g., from React re-renders)
 * start loading before the first completes and marks the session as loaded.
 * Module-level map since it tracks in-flight promises, not React state.
 */
const sessionLoadingPromises = new Map<string, { promise: Promise<Session | null>; valid: () => boolean }>()
export const isSessionMessagesLoading = (sessionId: string): boolean => sessionLoadingPromises.has(sessionId)

/**
 * Currently active session ID - the session displayed in the main content area
 * This replaces the tab-based session selection
 */
export const activeSessionIdAtom = atom<string | null>(null)

// NOTE: sessionsAtom REMOVED to fix memory leak
// The sessions array with messages was being retained by Jotai's internal state.
// Instead, we now use:
// - sessionMetaMapAtom for listing (lightweight metadata, no messages)
// - sessionAtomFamily(id) for individual session data
// - initializeSessionsAtom for bulk initialization
// - addSessionAtom, removeSessionAtom for individual operations

/**
 * Action atom: update a single session
 * Only triggers re-render in components subscribed to this specific session
 */
export const updateSessionAtom = atom(
  null,
  (get, set, sessionId: string, updater: (prev: Session | null) => Session | null) => {
    const sessionAtom = sessionAtomFamily(sessionId)
    const currentSession = get(sessionAtom)
    const newSession = updater(currentSession)
    set(sessionAtom, newSession)

    // Also update metadata if session exists
    if (newSession) {
      const metaMap = get(sessionMetaMapAtom)
      const nextMeta = extractSessionMeta(newSession)
      const existingMeta = metaMap.get(sessionId)
      // A streamed text delta changes only `messages`, which the meta leaves out. Writing an
      // equal meta anyway replaced the map and the session's meta object on every delta and
      // re-rendered the whole session list each time.
      if (!existingMeta || !sessionMetaEqual(existingMeta, nextMeta)) {
        set(setSessionMetaAtom, sessionId, nextMeta)
      }
    }
  }
)

/**
 * Action atom: update only session metadata (for list display updates)
 * Doesn't affect the full session atom
 */
export const updateSessionMetaAtom = atom(
  null,
  (get, set, sessionId: string, updates: Partial<SessionMeta>) => {
    const metaMap = get(sessionMetaMapAtom)
    const existing = metaMap.get(sessionId)
    if (existing) {
      set(setSessionMetaAtom, sessionId, { ...existing, ...updates })
    }
  }
)

/**
 * Action atom: replace a session with an authoritative full session payload.
 *
 * Use this for data returned by getSessionMessages() or createSession(), where
 * the `messages` array is known to represent the loaded transcript. Keeping the
 * full session atom and loadedSessionsAtom in one write prevents the chat panel
 * from hiding real messages behind a stale lazy-loading spinner.
 */
export const replaceLoadedSessionAtom = atom(
  null,
  (get, set, session: Session) => {
    set(sessionAtomFamily(session.id), session)

    set(setSessionMetaAtom, session.id, extractSessionMeta(session))

    const loadedSessions = get(loadedSessionsAtom)
    if (!loadedSessions.has(session.id)) {
      const newLoadedSessions = new Set(loadedSessions)
      newLoadedSessions.add(session.id)
      set(loadedSessionsAtom, newLoadedSessions)
    }
  }
)

/**
 * Action atom: append message to session (for streaming)
 * Optimized to only update the specific session
 * Note: Does NOT update lastMessageAt - caller must handle timestamp updates
 * to avoid session list jumping on intermediate/tool messages
 */
export const appendMessageAtom = atom(
  null,
  (get, set, sessionId: string, message: Message) => {
    const sessionAtom = sessionAtomFamily(sessionId)
    const session = get(sessionAtom)
    if (session) {
      set(sessionAtom, {
        ...session,
        messages: [...session.messages, message],
        // Don't update lastMessageAt here - only user messages and final responses should update it
      })
    }
  }
)

/**
 * Action atom: update streaming content for a session
 * For text_delta events - appends to the last streaming message
 */
export const updateStreamingContentAtom = atom(
  null,
  (get, set, sessionId: string, content: string, turnId?: string) => {
    const sessionAtom = sessionAtomFamily(sessionId)
    const session = get(sessionAtom)
    if (!session) return

    const messages = [...session.messages]
    const lastMsg = messages[messages.length - 1]

    // Append to existing streaming message
    if (lastMsg?.role === 'assistant' && lastMsg.isStreaming &&
        (!turnId || lastMsg.turnId === turnId)) {
      messages[messages.length - 1] = {
        ...lastMsg,
        content: lastMsg.content + content,
      }
      set(sessionAtom, { ...session, messages })
    }
  }
)

/**
 * Action atom: initialize sessions from loaded data
 */
export const initializeSessionsAtom = atom(
  null,
  (get, set, sessions: Session[]) => {
    // Clean up stale atom family entries from previous workspace.
    // Without this, switching workspaces leaves orphaned atoms in memory
    // and components subscribed to old session IDs see stale/empty data.
    const oldIds = get(sessionIdsAtom)
    const newIdSet = new Set(sessions.map(s => s.id))
    for (const oldId of oldIds) {
      if (!newIdSet.has(oldId)) {
        sessionAtomFamily.remove(oldId)
        backgroundTasksAtomFamily.remove(oldId)
      }
    }
    // Reset loaded sessions tracking — new workspace needs fresh lazy loading
    set(loadedSessionsAtom, new Set<string>())

    // Set individual session atoms
    for (const session of sessions) {
      set(sessionAtomFamily(session.id), session)
    }

    // Build metadata map
    const metaMap = new Map<string, SessionMeta>()
    for (const session of sessions) {
      metaMap.set(session.id, extractSessionMeta(session))
    }
    set(sessionMetaMapAtom, metaMap)

    // Set ordered IDs (sorted by lastMessageAt desc)
    const ids = sessions
      .sort((a, b) => (b.lastMessageAt || 0) - (a.lastMessageAt || 0))
      .map(s => s.id)
    set(sessionIdsAtom, ids)

    // NOTE: Do NOT mark sessions as loaded here
    // Sessions from getSessions() have empty messages: [] to save memory
    // Messages are lazy-loaded via ensureSessionMessagesLoadedAtom when session is opened
    // This reduces initial memory usage from ~500MB to ~50MB for 300+ sessions
  }
)

/**
 * Action atom: refresh session metadata after a stale reconnect.
 *
 * Unlike initializeSessionsAtom (which resets everything for workspace switches),
 * this preserves messages for already-loaded sessions and only marks overwritten
 * metadata-only sessions as unloaded for lazy re-fetching.
 *
 * All cross-atom mutations happen inside a single write transaction so that
 * React subscribers see one consistent update instead of intermediate states.
 */
export const refreshSessionsMetadataAtom = atom(
  null,
  (
    get,
    set,
    payload: { sessions: Session[]; loadedSessionIds: Set<string>; removeMissing?: boolean; staleReconnectVisible?: ReadonlySet<string> }
  ): Map<string, SessionMeta> => {
    const { removeMissing = true } = payload
    const loadedSessionIds = new Set(payload.loadedSessionIds)
    let { sessions } = payload

    // Remove stale sessions only for authoritative refreshes. Stale reconnect
    // recovery can receive a transient partial list immediately after sleep/wake;
    // treating that as authoritative is what makes the sidebar collapse to the
    // single active session. In non-destructive mode we upsert returned sessions
    // and preserve missing metadata until a confirmed delete/workspace reload.
    const currentIds = get(sessionIdsAtom)
    const latestIds = new Set(sessions.map(s => s.id))
    if (removeMissing) {
      for (const staleId of currentIds) {
        if (!latestIds.has(staleId)) {
          set(removeSessionAtom, staleId)
        }
      }
    }

    // Private sessions (#14): a redacted copy never replaces a name this window already has, and
    // a real copy for a workspace that is locked here (a refresh that was in flight when Private
    // was locked again) is redacted before it is stored.
    const privateUnlocked = get(privateUnlockedWorkspacesAtom)
    const metaBefore = get(sessionMetaMapAtom)
    if (payload.staleReconnectVisible) {
      for (const session of sessions) {
        const old = metaBefore.get(session.id)
        if (!payload.staleReconnectVisible.has(session.id) && loadedSessionIds.has(session.id) && old &&
          !old.isProcessing && !session.isProcessing &&
          (old.lastMessageAt !== session.lastMessageAt || old.messageCount !== session.messageCount ||
            (session.lastFinalMessageId != null && old.lastFinalMessageId !== session.lastFinalMessageId))) {
          loadedSessionIds.delete(session.id)
        }
      }
      set(loadedSessionsAtom, loadedSessionIds)
    }
    sessions = sessions.map(session => {
      if (session.isPrivate !== true) return session
      if (!isPrivateUnlockedFor(privateUnlocked, session.workspaceId)) return redactPrivateSession(session)
      return mergePrivateSessionContent(session, get(sessionAtomFamily(session.id)) ?? metaBefore.get(session.id))
    })

    // Update each session atom, preserving messages for loaded sessions
    const unloadedIds: string[] = []
    for (const session of sessions) {
      const currentSession = get(sessionAtomFamily(session.id))
      const shouldPreserveMessages = !!currentSession && loadedSessionIds.has(session.id)
      const nextSession = shouldPreserveMessages && currentSession
        ? { ...session, messages: currentSession.messages }
        : session

      set(sessionAtomFamily(session.id), nextSession)

      // Track sessions that lost their messages so lazy-loading re-fetches them
      if (!shouldPreserveMessages && loadedSessionIds.has(session.id)) {
        unloadedIds.push(session.id)
      }
    }

    // Remove overwritten sessions from loadedSessionsAtom
    if (unloadedIds.length > 0) {
      const nextLoaded = new Set(get(loadedSessionsAtom))
      for (const id of unloadedIds) nextLoaded.delete(id)
      set(loadedSessionsAtom, nextLoaded)
    }

    // Build and set metadata map. Non-destructive refresh starts from the
    // existing map so sessions omitted by a transient partial response remain
    // visible. Returned sessions are still authoritative for their own fields.
    const nextMetaMap = removeMissing
      ? new Map<string, SessionMeta>()
      : new Map(get(sessionMetaMapAtom))
    for (const session of sessions) {
      nextMetaMap.set(session.id, extractSessionMeta(session))
    }
    set(sessionMetaMapAtom, nextMetaMap)

    // Set ordered IDs from the metadata map we actually exposed to the UI.
    const nextIds = Array.from(nextMetaMap.values())
      .sort((a, b) => (b.lastMessageAt || 0) - (a.lastMessageAt || 0))
      .map(s => s.id)
    set(sessionIdsAtom, nextIds)

    return nextMetaMap
  }
)

/** Keep current rows when an authorization transition overtook a metadata request. */
export function protectConcurrentPrivateMetadata(get: Getter, sessions: Session[], before: ReadonlyMap<string, number>): Session[] {
  const now = get(privateUnlockGenerationsAtom)
  return sessions.map(session => {
    if (!session.isPrivate || (before.get(session.workspaceId) ?? 0) === (now.get(session.workspaceId) ?? 0)) return session
    const existing = get(sessionAtomFamily(session.id))
    if (existing) return existing
    const redacted = redactPrivateSession(session)
    return get(privateUnlockedWorkspacesAtom).has(session.workspaceId)
      ? { ...redacted, privateLocked: undefined }
      : redacted
  })
}

// ---------------------------------------------------------------------------
// Private sessions and the server-side lock (#14)
// ---------------------------------------------------------------------------

/**
 * The server refused a private session because Private is locked for this connection (the unlock
 * expired, or was never made on this connection). Locks the session's workspace in this window too,
 * so the UI shows the locked view / PIN prompt instead of an error, and marks the session private in
 * case this window hadn't heard it was moved into Private.
 */
export const markSessionPrivateLockedAtom = atom(
  null,
  (get, set, sessionId: string) => {
    const meta = get(sessionMetaMapAtom).get(sessionId)
    if (!meta) return
    if (meta.isPrivate !== true) {
      set(setSessionMetaAtom, sessionId, { ...meta, isPrivate: true })
    }
    set(privateUnlockedWorkspacesAtom, prev => withoutWorkspaces(prev, [meta.workspaceId]))
  }
)

/**
 * Private was locked again in this window: drop the name, preview and loaded messages of every
 * private session whose workspace is not unlocked, so they don't stay in memory (readable from
 * devtools) while locked. Sessions that are still running keep their messages, because streaming
 * appends to them; their name and preview go all the same. Opening one again needs the PIN, and
 * the unlock refetches them.
 */
export const redactLockedPrivateSessionsAtom = atom(
  null,
  (get, set, revokedWorkspaceIds?: readonly string[]) => {
    const unlocked = get(privateUnlockedWorkspacesAtom)
    const metaMap = get(sessionMetaMapAtom)
    let nextMetaMap: Map<string, SessionMeta> | null = null
    let nextLoaded: Set<string> | null = null

    for (const meta of metaMap.values()) {
      if (meta.isPrivate !== true || isPrivateUnlockedFor(unlocked, meta.workspaceId) ||
          (revokedWorkspaceIds && !revokedWorkspaceIds.includes(meta.workspaceId))) continue

      if (!isRedactedPrivateSession(meta) || meta.name !== undefined || meta.preview !== undefined) {
        nextMetaMap ??= new Map(metaMap)
        nextMetaMap.set(meta.id, redactPrivateSession(meta))
      }

      const session = get(sessionAtomFamily(meta.id))
      if (session) {
        const keepMessages = !revokedWorkspaceIds && session.isProcessing === true
        set(sessionAtomFamily(meta.id), {
          ...redactPrivateSession(session),
          messages: keepMessages ? session.messages : [],
        })
        if (!keepMessages && get(loadedSessionsAtom).has(meta.id)) {
          nextLoaded ??= new Set(get(loadedSessionsAtom))
          nextLoaded.delete(meta.id)
        }
      }
    }

    if (nextMetaMap) set(sessionMetaMapAtom, nextMetaMap)
    if (nextLoaded) set(loadedSessionsAtom, nextLoaded)
  }
)

/** Revoke and purge before a later PIN success can make the workspace visible again. */
export const revokePrivateMetadataAndEvictAtom = atom(null, (get, set, payload: {
  workspaceIds: readonly string[]
  unlockedBefore: ReadonlySet<string>
  generationsBefore: ReadonlyMap<string, number>
  clearCaches?: () => void
  redactedSession?: Pick<Session, 'id' | 'workspaceId'>
  redactedSessions?: ReadonlyArray<Pick<Session, 'id' | 'workspaceId'>>
}) => {
  const revoked = set(revokePrivateUnlocksFromMetadataAtom, payload)
  const workspacesToEvict = new Set(revoked)
  for (const redacted of [...(payload.redactedSessions ?? []), ...(payload.redactedSession ? [payload.redactedSession] : [])]) {
    if (get(privateUnlockedWorkspacesAtom).has(redacted.workspaceId)) continue
    const meta = get(sessionMetaMapAtom).get(redacted.id)
    if (meta?.workspaceId === redacted.workspaceId) {
      if (!meta.isPrivate) set(setSessionMetaAtom, redacted.id, { ...meta, isPrivate: true })
      workspacesToEvict.add(redacted.workspaceId)
    }
  }
  if (workspacesToEvict.size) {
    set(redactLockedPrivateSessionsAtom, [...workspacesToEvict])
    payload.clearCaches?.()
  }
  return revoked
})

/** Apply a Map snapshot only within the authorization generation that requested it. */
export const applyProjectMapMetadataAtom = atom(null, (get, set, payload: {
  rows: Session[]; workspaceId: string; projectId: string
  before: ReadonlyMap<string, SessionMeta>; touched: ReadonlySet<string>
  unlockedBefore: ReadonlySet<string>; generationsBefore: ReadonlyMap<string, number>
  clearCaches: () => void
}) => {
  const { workspaceId, generationsBefore } = payload
  if ((get(privateUnlockGenerationsAtom).get(workspaceId) ?? 0) !== (generationsBefore.get(workspaceId) ?? 0)) return
  const scoped = selectProjectMapRows(payload.rows, workspaceId, payload.projectId, payload.before, get(sessionMetaMapAtom), payload.touched)
  const locked = scoped.filter(s => s.isPrivate && s.privateLocked)
  set(revokePrivateMetadataAndEvictAtom, {
    workspaceIds: locked.map(s => s.workspaceId), unlockedBefore: payload.unlockedBefore,
    generationsBefore, redactedSessions: locked, clearCaches: payload.clearCaches,
  })
  set(refreshSessionsMetadataAtom, { sessions: scoped, loadedSessionIds: get(loadedSessionsAtom), removeMissing: false })
})

/**
 * After the PIN is accepted: fetch the session list again so private sessions get their real name
 * and preview (a locked connection only received redacted copies). Only private sessions are
 * upserted; nothing is removed. Returns false when the server still sent redacted copies or the
 * workspace was locked again before the answer arrived.
 */
export const refreshPrivateSessionsAfterUnlockAtom = atom(
  null,
  async (get, set, workspaceId: string): Promise<boolean> => {
    const generation = get(privateUnlockGenerationsAtom).get(workspaceId) ?? 0
    const workspaceGeneration = get(windowWorkspaceGenerationAtom)
    const reconnectGeneration = get(reconnectGenerationAtom)
    const sessions = await window.electronAPI.getSessions()
    if (!get(privateUnlockedWorkspacesAtom).has(workspaceId) ||
        (get(privateUnlockGenerationsAtom).get(workspaceId) ?? 0) !== generation ||
        get(windowWorkspaceGenerationAtom) !== workspaceGeneration ||
        get(reconnectGenerationAtom) !== reconnectGeneration) return false
    const privateSessions = sessions.filter(session => session.isPrivate === true && session.workspaceId === workspaceId)
    set(refreshSessionsMetadataAtom, {
      sessions: privateSessions,
      loadedSessionIds: get(loadedSessionsAtom),
      removeMissing: false,
    })
    return !privateSessions.some(isRedactedPrivateSession)
  }
)

/**
 * Action atom: add a new session
 */
export const addSessionAtom = atom(
  null,
  (get, set, session: Session) => {
    // Set session atom
    set(sessionAtomFamily(session.id), session)

    // Add to metadata map
    set(setSessionMetaAtom, session.id, extractSessionMeta(session))

    // Add to beginning of IDs list
    const ids = get(sessionIdsAtom)
    set(sessionIdsAtom, [session.id, ...ids])

    // Mark as loaded (new sessions are complete - no lazy loading needed)
    const loadedSessions = get(loadedSessionsAtom)
    const newLoadedSessions = new Set(loadedSessions)
    newLoadedSessions.add(session.id)
    set(loadedSessionsAtom, newLoadedSessions)
  }
)

/**
 * Action atom: remove a session
 */
export const removeSessionAtom = atom(
  null,
  (get, set, sessionId: string) => {
    // Clear session atom value first
    set(sessionAtomFamily(sessionId), null)
    // Remove atom from family cache to allow GC of the atom and its stored value
    sessionAtomFamily.remove(sessionId)

    // Remove from metadata map
    set(setSessionMetaAtom, sessionId, undefined)

    // Remove from IDs list
    const ids = get(sessionIdsAtom)
    set(sessionIdsAtom, ids.filter(id => id !== sessionId))

    // Remove from loaded sessions tracking
    const loadedSessions = get(loadedSessionsAtom)
    const newLoadedSessions = new Set(loadedSessions)
    newLoadedSessions.delete(sessionId)
    set(loadedSessionsAtom, newLoadedSessions)

    // Clean up additional atom families to prevent memory leaks
    // These store per-session UI state that should be garbage collected
    backgroundTasksAtomFamily.remove(sessionId)
  }
)

/**
 * Action atom: sync React state to per-session atoms
 *
 * This is the key to the hybrid approach:
 * - React state (sessions array) remains the source of truth
 * - This atom syncs changes to per-session atoms automatically
 * - Components using useSession(id) get isolated updates
 * - Jotai's referential equality prevents unnecessary re-renders
 *
 * IMPORTANT: During streaming, the atom is the source of truth.
 * Streaming events (text_delta, tool_start, tool_result) update atoms directly
 * and bypass React state for performance. We must NOT overwrite atoms for
 * sessions that are processing, or we lose streaming data (tool calls, text).
 * Once a "handoff" event (complete, error, etc.) occurs, React state catches up
 * and sync works normally again.
 */
export const syncSessionsToAtomsAtom = atom(
  null,
  (get, set, sessions: Session[]) => {
    const loadedSessions = get(loadedSessionsAtom)

    // Update each session atom
    for (const session of sessions) {
      const sessionAtom = sessionAtomFamily(session.id)
      const atomSession = get(sessionAtom)

      // CRITICAL: If the atom's session is processing, it has streaming updates
      // that React state doesn't know about yet. Don't overwrite - atom is
      // source of truth during streaming. The handoff event will reconcile.
      if (atomSession?.isProcessing) {
        continue
      }

      // CRITICAL: If session messages were lazy-loaded, atom has full messages
      // but React state may have empty array. Only skip if React would lose messages.
      // Allow sync when React has MORE messages (e.g., user just sent a message).
      if (loadedSessions.has(session.id) && atomSession) {
        const atomMessageCount = atomSession.messages?.length ?? 0
        const reactMessageCount = session.messages?.length ?? 0
        // Skip sync only if React has fewer messages (would lose data)
        if (reactMessageCount < atomMessageCount) {
          continue
        }
      }

      // Only update if the session object is different (referential check)
      // This prevents unnecessary re-renders when the session hasn't changed
      if (atomSession !== session) {
        set(sessionAtom, session)
      }
    }

    // Update metadata map for list display
    // Note: We still update metadata from React state, which is fine because
    // metadata doesn't include messages - the streaming content we're protecting
    const metaMap = new Map<string, SessionMeta>()
    for (const session of sessions) {
      const meta = extractSessionMeta(session)
      // Preserve isProcessing from atom if atom is processing
      // React state may have stale isProcessing: false during streaming
      const atomSession = get(sessionAtomFamily(session.id))
      if (atomSession?.isProcessing) {
        meta.isProcessing = true
      }
      metaMap.set(session.id, meta)
    }
    set(sessionMetaMapAtom, metaMap)

    // Update ordered IDs (preserve order from React state)
    set(sessionIdsAtom, sessions.map(s => s.id))
  }
)

// loadedSessionsAtom moved up before sessionsAtom (needed for self-syncing)

/**
 * Action atom: Load session messages if not already loaded
 * Returns the loaded session or current session if already loaded.
 * Uses promise deduplication to prevent redundant IPC calls from concurrent requests.
 *
 * IMPORTANT: This only merges messages into the existing session atom.
 * UI state fields (hasUnread, isFlagged, sessionStatus, etc.) are preserved from
 * the in-memory atom, NOT overwritten with potentially stale disk data.
 * This prevents a race condition where optimistic updates (e.g., clearing the
 * NEW badge on session view) get clobbered by async message loading that reads
 * older state from disk.
 */
async function loadSessionMessages(
  get: Getter,
  set: Setter,
  sessionId: string,
  options?: { force?: boolean; isCurrent?: () => boolean },
): Promise<Session | null> {
  const force = options?.force ?? false

  if (force) {
    const nextLoadedSessions = new Set(get(loadedSessionsAtom))
    nextLoadedSessions.delete(sessionId)
    set(loadedSessionsAtom, nextLoadedSessions)

    // Clear any stale in-flight request so the caller gets a fresh fetch.
    sessionLoadingPromises.delete(sessionId)
  } else {
    const loadedSessions = get(loadedSessionsAtom)

    // Already loaded, return current session
    if (loadedSessions.has(sessionId)) {
      return get(sessionAtomFamily(sessionId))
    }
  }

  // Check if already loading - return existing promise to deduplicate concurrent calls
  const existingPromise = sessionLoadingPromises.get(sessionId)
  if (existingPromise?.valid()) return existingPromise.promise
  const sessionAtRequest = get(sessionAtomFamily(sessionId))
  const requestValid = captureSessionRequest(get, sessionId, true)
  const capturePrivateValid = captureSessionRequest(get, sessionId)
  const initiallyPrivate = get(sessionMetaMapAtom).get(sessionId)?.isPrivate === true
  let entry: { promise: Promise<Session | null>; valid: () => boolean } | undefined
  const valid = () => requestValid() && (options?.isCurrent?.() ?? true) && (!entry || sessionLoadingPromises.get(sessionId) === entry)

  // Create the loading promise with all the fetch and update logic
  const loadPromise = (async (): Promise<Session | null> => {
    // Fetch messages from main process
    let loadedSession: Session | null
    try {
      loadedSession = await window.electronAPI.getSessionMessages(sessionId)
    } catch (error) {
      // The server has Private locked for this connection: show the locked view (#14)
      if (!valid()) return null
      if (isPrivateLockedError(error)) {
        if (!capturePrivateValid()) return null
        set(markSessionPrivateLockedAtom, sessionId)
      }
      throw error
    }
    if (!valid() || (loadedSession?.isPrivate && (!initiallyPrivate || !capturePrivateValid()))) return null
    if (loadedSession?.isPrivate && !get(privateUnlockedWorkspacesAtom).has(loadedSession.workspaceId)) return null
    if (!loadedSession) {
      return get(sessionAtomFamily(sessionId))
    }

    // Merge messages and disk-only fields into existing session, preserving in-memory UI state.
    // The renderer's atom is authoritative for UI fields (hasUnread, isFlagged, etc.)
    // because optimistic updates may have changed them since the disk write.
    // tokenUsage and sessionFolderPath are only returned by getSession() (not getSessions()),
    // so they must be explicitly merged here to be available after app restart.
    const existingSession = get(sessionAtomFamily(sessionId))
    const preservedStaleMessages = !!existingSession
      && existingSession.messages.length > 0
      && (!loadedSession.messages || loadedSession.messages.length === 0)

    const unchanged = existingSession?.messages === sessionAtRequest?.messages &&
      existingSession?.isProcessing === sessionAtRequest?.isProcessing
    const useServerStatus = unchanged && !preservedStaleMessages &&
      typeof loadedSession.isProcessing === 'boolean' &&
      !existingSession?.messages.some(m => m.role === 'user' && m.isPending)
    const mergedSession = existingSession
      ? {
          ...existingSession,
          isProcessing: useServerStatus ? loadedSession.isProcessing : existingSession.isProcessing,
          // Off-screen events can populate a partial transcript before first open.
          messages: preservedStaleMessages
            ? existingSession.messages
            : !unchanged || (existingSession.isProcessing && !(useServerStatus && !loadedSession.isProcessing))
              ? mergeLiveTranscript(loadedSession.messages, existingSession.messages, sessionAtRequest?.messages ?? [])
              : loadedSession.messages,
          tokenUsage: loadedSession.tokenUsage ?? existingSession.tokenUsage,
          sessionFolderPath: loadedSession.sessionFolderPath ?? existingSession.sessionFolderPath,
          // The server sent the full session, so this connection is unlocked: replace a redacted
          // copy's missing name and preview (#14)
          ...(isRedactedPrivateSession(existingSession) && !isRedactedPrivateSession(loadedSession)
            ? { name: loadedSession.name, preview: loadedSession.preview, privateLocked: undefined }
            : {}),
        }
      : loadedSession
    set(sessionAtomFamily(sessionId), mergedSession)

    if (useServerStatus && existingSession && existingSession.isProcessing !== loadedSession.isProcessing) {
      set(updateSessionMetaAtom, sessionId, { isProcessing: loadedSession.isProcessing })
    }

    // Update lastFinalMessageId in metadata (now computable from loaded messages).
    // Don't replace the full meta entry — other fields are maintained through
    // optimistic updates and IPC events, and may be ahead of disk state.
    const existingMetaForPrivate = get(sessionMetaMapAtom).get(sessionId)
    if (existingMetaForPrivate && isRedactedPrivateSession(existingMetaForPrivate) && !isRedactedPrivateSession(loadedSession)) {
      set(setSessionMetaAtom, sessionId, { ...existingMetaForPrivate, name: loadedSession.name, preview: loadedSession.preview, privateLocked: undefined })
    }

    const lastFinalMessageId = findLastFinalMessageId(loadedSession.messages)
    if (lastFinalMessageId) {
      const metaMap = get(sessionMetaMapAtom)
      const existingMeta = metaMap.get(sessionId)
      if (existingMeta && existingMeta.lastFinalMessageId !== lastFinalMessageId) {
        set(setSessionMetaAtom, sessionId, { ...existingMeta, lastFinalMessageId })
      }
    }

    // Mark as loaded only when we received a fresh payload.
    // If we had to preserve stale in-memory messages because the backend returned
    // an empty array during lazy-load recovery, keep the session reloadable.
    if (!preservedStaleMessages) {
      const newLoadedSessions = new Set(get(loadedSessionsAtom))
      newLoadedSessions.add(sessionId)
      set(loadedSessionsAtom, newLoadedSessions)
    }

    return mergedSession
  })()

  // Cache the promise before awaiting
  entry = { promise: loadPromise, valid }
  sessionLoadingPromises.set(sessionId, entry)

  try {
    return await loadPromise
  } finally {
    // Always clean up the cache, whether success or failure
    if (sessionLoadingPromises.get(sessionId) === entry) sessionLoadingPromises.delete(sessionId)
  }
}

export const ensureSessionMessagesLoadedAtom = atom(
  null,
  async (get, set, sessionId: string): Promise<Session | null> => {
    return loadSessionMessages(get, set, sessionId)
  }
)

/**
 * Force-refresh session messages even if the session is currently marked as loaded.
 * Used by reconnect recovery when a session atom is stuck in an empty-but-loaded state.
 */
export const forceSessionMessagesReloadAtom = atom(
  null,
  async (get, set, sessionId: string, isCurrent?: () => boolean): Promise<Session | null> => {
    return loadSessionMessages(get, set, sessionId, { force: true, isCurrent })
  }
)

/**
 * Background task for ActiveTasksBar display
 */
/**
 * Lifecycle status of a background task chip.
 * - `running`  — backgrounded, no terminal signal yet (chip shows a spinner + live elapsed).
 * - `stale` — no lifecycle signal arrived within the renderer timeout. The task may
 *   still be running, so the chip shows an unknown state and remains recoverable.
 * - `completed`/`failed`/`stopped` — a real task_completed notification arrived.
 * - `orphaned` — the turn that owned the task ended before it finished, so it was
 *   terminated with that turn's subprocess. Shown distinctly instead of a false
 *   "running". Not produced once WS2 keep-alive is enabled.
 */
export type BackgroundTaskStatus = 'running' | 'stale' | 'completed' | 'failed' | 'stopped' | 'orphaned'

export interface BackgroundTask {
  /** Task or shell ID */
  id: string
  /** Task type. 'workflow' = a fan-out Workflow launch (many sub-agents). */
  type: 'agent' | 'shell' | 'workflow'
  /** Tool use ID for correlation with messages */
  toolUseId: string
  /** Workflow run id (wf_...) — set for type 'workflow'; correlates agent-completed updates. */
  workflowId?: string
  /** Count of sub-agents that have completed so far (type 'workflow' only). */
  agentsCompleted?: number
  /** When the task started */
  startTime: number
  /** Elapsed seconds (from progress events; the chip also derives it from startTime) */
  elapsedSeconds: number
  /** Last renderer-observed lifecycle/progress signal; falls back to startTime. */
  lastSignalAt?: number
  /** Task intent/description */
  intent?: string
  /** Lifecycle status; defaults to 'running' when added */
  status: BackgroundTaskStatus
  /** ms timestamp when the task reached a terminal/orphaned status */
  completedAt?: number
  /** Output file for click-through, set when task_completed arrives */
  outputFile?: string
  /** Short summary, set when task_completed arrives */
  summary?: string
  /** What a running task is doing (task_activity): the agent's one-line summary, its last tool, its step count */
  activity?: { summary?: string; lastToolName?: string; toolUses?: number }
  /** A stop was requested; the stopped status arrives as task_completed */
  stopping?: boolean
}

/**
 * Atom family for tracking active background tasks per session
 * Updated on task_backgrounded, shell_backgrounded, task_progress events
 * Cleared when tasks complete or are killed
 */
export const backgroundTasksAtomFamily = atomFamily(
  (_sessionId: string) => atom<BackgroundTask[]>([]),
  (a, b) => a === b
)

/**
 * Window's current workspace ID — shared between Root (ThemeProvider) and App.
 * Written by App on workspace switch, read by Root to keep the theme in sync.
 */
const windowWorkspaceValueAtom = atom<string | null>(null)
export const windowWorkspaceGenerationAtom = atom(0)
export const reconnectGenerationAtom = atom(0)
export const windowWorkspaceIdAtom = atom(
  get => get(windowWorkspaceValueAtom),
  (get, set, value: string | null) => {
    if (get(windowWorkspaceValueAtom) !== value) {
      set(windowWorkspaceGenerationAtom, n => n + 1)
      set(windowWorkspaceValueAtom, value)
    }
  },
)

/** Snapshot request authority before the first await, including ABA workspace changes. */
export function captureSessionRequest(get: Getter, sessionId: string, allowPublicGrantChange = false): () => boolean {
  const workspace = get(windowWorkspaceIdAtom)
  const workspaceGeneration = get(windowWorkspaceGenerationAtom)
  const reconnectGeneration = get(reconnectGenerationAtom)
  const meta = get(sessionMetaMapAtom).get(sessionId)
  const owner = meta?.workspaceId
  const generation = owner ? get(privateUnlockGenerationsAtom).get(owner) ?? 0 : 0
  const unlocked = owner ? get(privateUnlockedWorkspacesAtom).has(owner) : false
  return () => {
    const current = get(sessionMetaMapAtom).get(sessionId)
    return get(windowWorkspaceIdAtom) === workspace && get(windowWorkspaceGenerationAtom) === workspaceGeneration &&
      get(reconnectGenerationAtom) === reconnectGeneration && current?.workspaceId === owner &&
      (!allowPublicGrantChange || !!meta?.isPrivate || !current?.isPrivate) &&
      ((!meta?.isPrivate && !current?.isPrivate && allowPublicGrantChange) || !owner || ((get(privateUnlockGenerationsAtom).get(owner) ?? 0) === generation &&
        get(privateUnlockedWorkspacesAtom).has(owner) === unlocked))
  }
}

/** Authority for a reconnect transcript, captured before the request is sent. */
export function captureRecoverySessionRequest(get: Getter, sessionId: string) {
  const valid = captureSessionRequest(get, sessionId, true)
  const privateValid = captureSessionRequest(get, sessionId)
  const initiallyPrivate = get(sessionMetaMapAtom).get(sessionId)?.isPrivate === true
  return {
    valid,
    privateValid,
    permitsPrivate: () => initiallyPrivate && privateValid(),
  }
}

/**
 * State for "Send to Workspace" dialog.
 * Set session IDs to open; clear to close.
 */
export const sendToWorkspaceAtom = atom<string[]>([])
