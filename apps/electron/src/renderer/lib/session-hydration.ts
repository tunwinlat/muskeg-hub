/**
 * Hydration of sessions the renderer hears about before it has them (#54).
 *
 * A session is hydrated from its metadata only (name, labels, status, team/delegation, parent,
 * preview, counts), never its transcript (#104/#172): the window may never open it. The row is
 * filled once and the messages load when a panel shows the session.
 *
 * The server emits `session_created` (id only) and then, for a delegated team member,
 * `session_metadata_changed { team, delegation }`. The renderer used to build a blank session from
 * the metadata event, which showed as a top-level "New chat" row if the `session_created` fetch
 * had not landed yet, or never did. This module routes every session event through one gate: an event
 * for an id the window does not have starts a fetch (one per id, shared with `session_created`)
 * instead of being processed against a blank session.
 *
 * What happens to an event that arrives while its session is being fetched:
 * - State-only events (metadata incl. team/delegation, name, labels, status, flags, title, prompts
 *   such as permission/credential/auth requests) are held and replayed in order on top of the loaded
 *   session, so the final state is the latest one even if the fetched copy predates a later event.
 * - Turn-ending events (`complete`, `error`, `typed_error`, `interrupted`) are replayed only if the
 *   fetched copy still says the session is processing, i.e. it predates the event. Otherwise the fetched
 *   copy already reflects it, and replaying `error` would add a second error message.
 * - Streaming events are dropped: the fetched copy is current.
 *
 * Other guarantees:
 * - `session_deleted` cancels the id: held events are cleared and a fetch that resolves afterwards does
 *   not bring the session back.
 * - A failed, empty or timed-out fetch calls `recover` (a non-destructive session-list refresh) and puts
 *   the id on a cooldown, so a chatty session whose fetch keeps failing cannot cause unbounded fetches.
 *   `session_created` always retries.
 * - A fetch that never settles is abandoned after a timeout, and the held events per id are capped.
 */

/** Event types that set state, so they are safe to apply again on top of a freshly loaded session. */
const REPLAY_AFTER_LOAD = new Set([
  'session_metadata_changed',
  'session_status_changed',
  'session_flagged',
  'session_unflagged',
  'name_changed',
  'labels_changed',
  'title_generated',
  // Prompts: without these a member that asks for approval while it is being fetched would wait forever.
  // permission/credential requests only produce a UI effect; auth_request is de-duplicated by message id.
  'permission_request',
  'permission_resolved',
  'credential_request',
  'auth_request',
  'auth_completed',
])

/** Turn-ending events: replayed only if the loaded copy is still processing. */
const REPLAY_IF_PROCESSING = new Set(['complete', 'error', 'typed_error', 'interrupted'])

/** Events that never build a session, so they are not held back for an unknown id. */
const PASS_THROUGH = new Set(['task_activity', 'project_id_changed'])

export function isReplayableWhenUnknown(eventType: string): boolean {
  return REPLAY_AFTER_LOAD.has(eventType) || REPLAY_IF_PROCESSING.has(eventType)
}

export const HYDRATION_FETCH_TIMEOUT_MS = 30_000
export const HYDRATION_FAILURE_COOLDOWN_MS = 30_000
export const HYDRATION_MAX_HELD_EVENTS = 50
const MAX_TRACKED_IDS = 500

type SessionEventLike = { type: string; sessionId?: string }

export interface SessionHydrationDeps<TSession, TEvent extends SessionEventLike> {
  /** Fetch the session from the server. Null when the server has no such session. */
  fetchSession: (sessionId: string) => Promise<TSession | null>
  /** Put a fetched session into the store (add it, or replace a metadata-only copy). */
  applySession: (session: TSession) => void
  /** True while the fetched session is mid-turn (decides whether held turn-ending events replay). */
  isProcessing: (session: TSession) => boolean
  /** Repair the list from the server after a failed or empty fetch. Must not remove sessions. */
  recover: (sessionId: string, error: unknown) => void | Promise<void>
  /** Apply an event that was held back while the session was being fetched. */
  replay: (event: TEvent) => void
  /** True when the window already has the session (in the atom or the metadata map). */
  isKnown: (sessionId: string) => boolean
  /** Called after a fetched session was applied and before held events replay. */
  onLoaded?: (session: TSession) => void
  now?: () => number
  fetchTimeoutMs?: number
  failureCooldownMs?: number
}

export interface SessionEventGate<TEvent extends SessionEventLike> {
  /**
   * Decide what to do with a session event. 'handled' means the gate consumed it (a fetch was started
   * or joined, or the event was dropped); 'process' means the caller handles it as usual.
   */
  route: (event: TEvent) => 'handled' | 'process'
  /** Start (or join) the fetch for a session id. Resolves when it is loaded or recovery has run. */
  hydrate: (sessionId: string, options?: { force?: boolean }) => Promise<void>
  isHydrating: (sessionId: string) => boolean
  /** How many ids currently have held events (bounded; for tests). */
  heldIdCount: () => number
}

function boundedSet<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key)
  map.set(key, value)
  if (map.size > MAX_TRACKED_IDS) {
    const oldest = map.keys().next()
    if (!oldest.done) map.delete(oldest.value)
  }
}

export function createSessionEventGate<TSession, TEvent extends SessionEventLike>(
  deps: SessionHydrationDeps<TSession, TEvent>,
): SessionEventGate<TEvent> {
  const now = deps.now ?? Date.now
  const fetchTimeoutMs = deps.fetchTimeoutMs ?? HYDRATION_FETCH_TIMEOUT_MS
  const failureCooldownMs = deps.failureCooldownMs ?? HYDRATION_FAILURE_COOLDOWN_MS

  const inFlight = new Map<string, Promise<void>>()
  const held = new Map<string, TEvent[]>()
  const deleted = new Map<string, true>()
  const failedAt = new Map<string, number>()

  const fetchWithTimeout = (sessionId: string): Promise<TSession | null> =>
    new Promise<TSession | null>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Timed out loading session ${sessionId}`)),
        fetchTimeoutMs,
      )
      deps.fetchSession(sessionId).then(
        (session) => { clearTimeout(timer); resolve(session) },
        (error) => { clearTimeout(timer); reject(error) },
      )
    })

  const onCooldown = (sessionId: string): boolean => {
    const failed = failedAt.get(sessionId)
    return failed !== undefined && now() - failed < failureCooldownMs
  }

  const hydrate = (sessionId: string, options: { force?: boolean } = {}): Promise<void> => {
    const running = inFlight.get(sessionId)
    if (running) return running
    if (!options.force && onCooldown(sessionId)) return Promise.resolve()

    const run = (async () => {
      let loaded: TSession | null = null
      try {
        const session = await fetchWithTimeout(sessionId)
        if (deleted.has(sessionId)) return // deleted while the fetch was running: do not bring it back
        if (session) {
          failedAt.delete(sessionId)
          // A lookup started by an ordinary event must not overwrite a row that appeared meanwhile
          // (a list refresh, say): its state is newer than this snapshot, and the held events
          // predate it. An explicit session_created always applies.
          if (!options.force && deps.isKnown(sessionId)) return
          deps.applySession(session)
          loaded = session
        } else {
          boundedSet(failedAt, sessionId, now())
          await deps.recover(sessionId, null)
        }
      } catch (error) {
        boundedSet(failedAt, sessionId, now())
        try {
          await deps.recover(sessionId, error)
        } catch (recoverError) {
          console.error('[session-hydration] Recovery after a failed session fetch also failed:', recoverError)
        }
      } finally {
        inFlight.delete(sessionId)
        const events = held.get(sessionId) ?? []
        held.delete(sessionId)
        if (loaded && !deleted.has(sessionId)) {
          deps.onLoaded?.(loaded)
          const processing = deps.isProcessing(loaded)
          for (const event of events) {
            if (REPLAY_AFTER_LOAD.has(event.type) || (processing && REPLAY_IF_PROCESSING.has(event.type))) {
              deps.replay(event)
            }
          }
        }
      }
    })()

    inFlight.set(sessionId, run)
    return run
  }

  return {
    hydrate,
    isHydrating: (sessionId) => inFlight.has(sessionId),
    heldIdCount: () => held.size,
    route(event) {
      const sessionId = event.sessionId
      if (!sessionId) return 'process'

      if (event.type === 'session_created') {
        deleted.delete(sessionId)
        void hydrate(sessionId, { force: true })
        return 'handled'
      }
      if (event.type === 'session_deleted') {
        boundedSet(deleted, sessionId, true)
        held.delete(sessionId)
        failedAt.delete(sessionId)
        return 'process'
      }
      if (PASS_THROUGH.has(event.type) || deps.isKnown(sessionId)) return 'process'

      // Unknown session: never process the event against a blank session
      if (deleted.has(sessionId)) return 'handled'
      // Hold an event only if a lookup is running or about to start. On cooldown nothing would ever
      // replay or clear it, and a later successful lookup would apply it to the wrong turn.
      const willLookUp = inFlight.has(sessionId) || !onCooldown(sessionId)
      if (willLookUp && isReplayableWhenUnknown(event.type)) {
        const events = held.get(sessionId) ?? []
        events.push(event)
        if (events.length > HYDRATION_MAX_HELD_EVENTS) events.shift()
        boundedSet(held, sessionId, events)
      }
      void hydrate(sessionId)
      return 'handled'
    },
  }
}

/** The store operations the session-event gate needs in the renderer. */
export interface SessionStoreHost<TSession extends { id: string; isProcessing?: boolean }, TEvent extends SessionEventLike> {
  /**
   * The session's metadata, without its messages (`sessions:getMetadata`). Never the transcript:
   * a session this window hears about may never be opened here (#104). Null when the server has no
   * such session.
   */
  fetchMetadata: (sessionId: string) => Promise<TSession | null>
  /** The window has the session in its atom or its metadata map. */
  isKnown: (sessionId: string) => boolean
  /** Put the fetched metadata into the store as a row (messages load when a panel opens it). */
  applyMetadata: (session: TSession) => void
  syncSessionOptions: (session: TSession) => void
  /** Pull prompts that may have been missed while the session was unknown. */
  refreshPendingPermissions: () => void
  /** Non-destructive refresh of the session list; the reason names why. */
  refreshSessionList: (reason: 'private-session-created' | 'session-created-recovery') => void | Promise<void>
  isPrivateLockedError: (error: unknown) => boolean
  logError: (message: string, error: unknown) => void
  /** Handle an event through the normal path (used to replay held events). */
  processEvent: (event: TEvent) => void
}

export function createSessionStoreEventGate<TSession extends { id: string; isProcessing?: boolean }, TEvent extends SessionEventLike>(
  host: SessionStoreHost<TSession, TEvent>,
  timing: Pick<SessionHydrationDeps<TSession, TEvent>, 'now' | 'fetchTimeoutMs' | 'failureCooldownMs'> = {},
): SessionEventGate<TEvent> {
  return createSessionEventGate<TSession, TEvent>({
    ...timing,
    fetchSession: host.fetchMetadata,
    isKnown: host.isKnown,
    isProcessing: (session) => session.isProcessing === true,
    applySession: (session) => {
      host.applyMetadata(session)
      host.syncSessionOptions(session)
    },
    onLoaded: () => host.refreshPendingPermissions(),
    recover: async (sessionId, error) => {
      // A private session created while Private is locked for this connection: it comes from the
      // (redacted) session list instead (#14)
      const privateLocked = host.isPrivateLockedError(error)
      if (error && !privateLocked) host.logError(`Failed to load session ${sessionId} from a session event:`, error)
      await host.refreshSessionList(privateLocked ? 'private-session-created' : 'session-created-recovery')
      // Prompts held for this session (permission, credential) are dropped with it: pull them again
      host.refreshPendingPermissions()
    },
    replay: host.processEvent,
  })
}
