/**
 * Stale Session Recovery Watchdog
 *
 * Safety net for edge cases the reconnect replay protocol cannot catch:
 * - Events lost during React useEffect re-registration
 * - Single dropped event without a full WS disconnect
 * - Server crash mid-stream where disconnect is never signaled cleanly
 *
 * Periodically checks for sessions stuck in isProcessing=true with no
 * recent events, and refreshes them from server-persisted state.
 *
 * Uses a generous 120s threshold to avoid false positives on long tool
 * executions (some tools legitimately run for 60+ seconds).
 */

import { useCallback, useEffect, useRef } from 'react'
import { getDefaultStore } from 'jotai'
import { sessionMetaMapAtom } from '@/atoms/sessions'
import type { SessionRefreshResult } from '@/lib/reconnect-recovery'

type JotaiStore = ReturnType<typeof getDefaultStore>

const STALE_THRESHOLD_MS = 120_000 // 2 minutes — generous to avoid false positives
const CHECK_INTERVAL_MS = 30_000   // Check every 30s

interface UseStaleSessionRecoveryOptions {
  store: JotaiStore
  /** Full refresh (messages included). Only used for a session a panel is showing. */
  refreshSessionFromServer: (sessionId: string) => Promise<SessionRefreshResult>
  /**
   * Metadata-only refresh, for a session no panel shows. A stuck session that isn't open must not pull
   * its whole transcript (inline attachments included) every few minutes (#104).
   */
  refreshOffScreenSession: (sessionId: string) => Promise<SessionRefreshResult>
  /** Whether a panel shows the session. */
  isSessionOnScreen: (sessionId: string) => boolean
}

interface StaleCheckContext {
  now: number
  allMeta: ReadonlyMap<string, { isProcessing?: boolean }>
  lastEventTimestamps: Map<string, number>
  refreshingSessionIds: Set<string>
  refreshSessionFromServer: UseStaleSessionRecoveryOptions['refreshSessionFromServer']
  refreshOffScreenSession: UseStaleSessionRecoveryOptions['refreshOffScreenSession']
  isSessionOnScreen: UseStaleSessionRecoveryOptions['isSessionOnScreen']
}

/** One watchdog pass. Exported for tests; the hook runs it on a timer. */
export async function checkForStaleSessions(ctx: StaleCheckContext): Promise<void> {
  const { now, allMeta, lastEventTimestamps, refreshingSessionIds } = ctx

  for (const [sessionId, meta] of allMeta) {
    if (!meta.isProcessing) {
      // Not processing — clean up tracking
      lastEventTimestamps.delete(sessionId)
      continue
    }

    const lastEvent = lastEventTimestamps.get(sessionId)
    if (!lastEvent) {
      // Processing but no tracked event yet — start tracking
      lastEventTimestamps.set(sessionId, now)
      continue
    }

    if (now - lastEvent < STALE_THRESHOLD_MS) {
      continue // Still within threshold
    }

    if (refreshingSessionIds.has(sessionId)) {
      continue
    }

    // Stale — refresh from server. Full transcript only for a session someone is looking at.
    const onScreen = ctx.isSessionOnScreen(sessionId)
    console.warn(`[StaleRecovery] Session ${sessionId} stuck in processing for ${Math.round((now - lastEvent) / 1000)}s — refreshing (${onScreen ? 'messages' : 'metadata only'})`)

    refreshingSessionIds.add(sessionId)
    try {
      const refreshed = await (onScreen ? ctx.refreshSessionFromServer(sessionId) : ctx.refreshOffScreenSession(sessionId))
      if (refreshed === 'refreshed' || refreshed === 'private_locked') {
        // Remove from tracking after a true fresh reload. A locked private session can't be
        // refreshed until the PIN is entered: start its 2-minute window over instead of
        // asking (and being refused) every 30 s (#101).
        lastEventTimestamps.delete(sessionId)
      }
    } catch (err) {
      console.error(`[StaleRecovery] Failed to refresh session ${sessionId}:`, err)
    } finally {
      refreshingSessionIds.delete(sessionId)
    }
  }
}

/**
 * Tracks the last time any event was received for each session.
 * If a session has isProcessing=true but no events for STALE_THRESHOLD_MS,
 * it is considered stuck and will be refreshed from the server.
 */
export function useStaleSessionRecovery({
  store,
  refreshSessionFromServer,
  refreshOffScreenSession,
  isSessionOnScreen,
}: UseStaleSessionRecoveryOptions): {
  /** Call this on every received session event to reset the watchdog timer. */
  trackSessionActivity: (sessionId: string) => void
} {
  const lastEventTimestamps = useRef<Map<string, number>>(new Map())
  const refreshingSessionIds = useRef<Set<string>>(new Set())

  const trackSessionActivity = useCallback((sessionId: string) => {
    lastEventTimestamps.current.set(sessionId, Date.now())
  }, [])

  useEffect(() => {
    const timer = setInterval(() => {
      void checkForStaleSessions({
        now: Date.now(),
        allMeta: store.get(sessionMetaMapAtom),
        lastEventTimestamps: lastEventTimestamps.current,
        refreshingSessionIds: refreshingSessionIds.current,
        refreshSessionFromServer,
        refreshOffScreenSession,
        isSessionOnScreen,
      })
    }, CHECK_INTERVAL_MS)

    return () => clearInterval(timer)
  }, [store, refreshSessionFromServer, refreshOffScreenSession, isSessionOnScreen])

  return { trackSessionActivity }
}
