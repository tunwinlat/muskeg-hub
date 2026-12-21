/**
 * Background refresh of sessions the user isn't looking at (#104).
 *
 * A full `getSessionMessages` carries the whole transcript, including every inline attachment as
 * base64: several MB for an image-heavy session. The stale-session watchdog and the `session_created`
 * handler used to fetch it for any session, open or not. For a session no panel shows, metadata is all
 * the sidebar needs (status, processing flag, name, preview); messages are fetched when it is opened.
 */

import type { getDefaultStore } from 'jotai'
import type { Session } from '../../shared/types'
import {
  captureSessionRequest,
  loadedSessionsAtom,
  revokePrivateMetadataAndEvictAtom,
  refreshSessionsMetadataAtom,
  sessionAtomFamily,
  sessionMetaMapAtom,
} from '@/atoms/sessions'
import { focusedSessionIdAtom, visibleSessionIdsAtom } from '@/atoms/panel-stack'
import { isRedactedPrivateSession, privateUnlockedWorkspacesAtom, privateUnlockGenerationsAtom } from '@/atoms/private-sessions'
import type { SessionRefreshResult } from '@/lib/reconnect-recovery'

type JotaiStore = ReturnType<typeof getDefaultStore>

/** Whether any open panel (the focused one or a split sibling) shows the session. */
export function isSessionOnScreen(store: JotaiStore, sessionId: string): boolean {
  return store.get(visibleSessionIdsAtom).has(sessionId) || store.get(focusedSessionIdAtom) === sessionId
}

function dropLoadedFlag(store: JotaiStore, sessionId: string): void {
  const loaded = store.get(loadedSessionsAtom)
  if (!loaded.has(sessionId)) return
  const next = new Set(loaded)
  next.delete(sessionId)
  store.set(loadedSessionsAtom, next)
}

/**
 * Refresh a session that no panel shows, from its metadata only (`sessions:getMetadata`, no messages).
 *
 * - Server says it is no longer processing: the stuck "running" state is cleared. Any messages held
 *   here are stale, so they are dropped and the session is marked unloaded: opening it fetches the
 *   transcript then (and the memory is freed meanwhile).
 * - Still processing: only the metadata is applied. The messages already held keep receiving stream
 *   events, and replacing them would leave a partial transcript behind for the next open.
 * - Private and locked for this connection: the server answers with a redacted copy. That is the
 *   same signal as a refused `getSessionMessages`. Revoke locally and clear cached content.
 */
export async function refreshOffScreenSessionMetadata(
  store: JotaiStore,
  sessionId: string,
  options: {
    fetchMetadata: (sessionId: string) => Promise<Session | null>
    /** Called when the server reports the session finished, to drop streaming buffers held for it. */
    onNoLongerProcessing?: (sessionId: string) => void
    clearPrivateCaches?: () => void
  },
): Promise<SessionRefreshResult> {
  const valid = captureSessionRequest(store.get, sessionId)
  const workspaceId = store.get(sessionMetaMapAtom).get(sessionId)?.workspaceId
  const unlockedBefore = store.get(privateUnlockedWorkspacesAtom)
  const generationsBefore = store.get(privateUnlockGenerationsAtom)
  try {
    const metadata = await options.fetchMetadata(sessionId)
    if (!valid() || !metadata || metadata.id !== sessionId || metadata.workspaceId !== workspaceId) return 'failed'

    if (isRedactedPrivateSession(metadata)) {
      store.set(revokePrivateMetadataAndEvictAtom, {
        workspaceIds: [metadata.workspaceId],
        unlockedBefore,
        generationsBefore,
        redactedSession: metadata,
        clearCaches: options.clearPrivateCaches,
      })
      return 'private_locked'
    }

    // The user may have opened the session while the request was in flight: then the panel's own
    // load owns its messages, and this response must not clear them.
    if (isSessionOnScreen(store, sessionId)) return 'failed'

    const stillProcessing = metadata.isProcessing === true
    store.set(refreshSessionsMetadataAtom, {
      sessions: [{ ...metadata, messages: [] }],
      // Keep messages for a running session; replace them (with none) for a finished one
      loadedSessionIds: stillProcessing ? store.get(loadedSessionsAtom) : new Set<string>(),
      removeMissing: false,
    })
    if (!stillProcessing) {
      dropLoadedFlag(store, sessionId)
      options.onNoLongerProcessing?.(sessionId)
    }
    return 'refreshed'
  } catch (error) {
    console.error(`[App] Failed to refresh off-screen session ${sessionId}:`, error)
    return 'failed'
  }
}

/**
 * `session_created` for a session this window didn't create. Adds it from its metadata. A session
 * that already has messages (a branch, an import, a copy) is left unloaded, so its transcript is
 * fetched only if the user opens it; a brand-new empty one is marked loaded, as before, because
 * there is nothing to fetch. The client that created the session is excluded from the event and
 * uses the RPC reply instead.
 */
export async function addCreatedSessionFromMetadata(
  store: JotaiStore,
  sessionId: string,
  fetchMetadata: (sessionId: string) => Promise<Session | null>,
): Promise<Session | null> {
  const metadata = await fetchMetadata(sessionId)
  if (!metadata) return null
  applyCreatedSessionMetadata(store, metadata)
  return metadata
}

/** The store half of {@link addCreatedSessionFromMetadata}, for a caller that already has the metadata. */
export function applyCreatedSessionMetadata(store: JotaiStore, metadata: Session): void {
  const sessionId = metadata.id
  // A redacted copy (Private is locked here) carries no messages and no count that matters. A session
  // that is already running and whose stream events this window has not kept (they were dropped while
  // it was unknown) is left unloaded, so its transcript is fetched on open rather than shown partial.
  const keptStreamEvents = (store.get(sessionAtomFamily(sessionId))?.messages.length ?? 0) > 0
  const startsEmpty = metadata.messageCount === 0
    && (metadata.isProcessing !== true || keptStreamEvents)
    && !isRedactedPrivateSession(metadata)
  store.set(refreshSessionsMetadataAtom, {
    sessions: [{ ...metadata, messages: [] }],
    // An empty session keeps whatever stream events already reached its atom; one with history
    // is stored without messages and fetched on open
    loadedSessionIds: startsEmpty ? new Set([sessionId]) : new Set<string>(),
    removeMissing: false,
  })
  if (startsEmpty) {
    const next = new Set(store.get(loadedSessionsAtom))
    next.add(sessionId)
    store.set(loadedSessionsAtom, next)
  } else {
    dropLoadedFlag(store, sessionId)
  }
}
