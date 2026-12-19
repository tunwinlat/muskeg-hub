/**
 * Renderer side of dismissing a session's "failed" status (helpers in
 * `@craft-agent/shared/sessions/failed-dismissal` decide what is failed and dismissed; the server
 * records the dismissal). The error message stays in the transcript: only the badge and the
 * "needs attention" state change.
 */
import {
  canDismissFailedStatus,
  isDelegationFailed,
  isSessionFailed,
  type FailedMetaInput,
  type FailedStatusDismissal,
} from '@craft-agent/shared/sessions/failed-dismissal'

export { canDismissFailedStatus, isDelegationFailed, isSessionFailed }

/**
 * The dismissal to show at once while the server records it: keyed to the failure on screen, and
 * keeping what an earlier dismissal covered for the failure that is not showing. `undefined` when
 * nothing can be dismissed. The server's `session_metadata_changed` replaces it.
 */
export function optimisticFailedDismissal(meta: FailedMetaInput, now: number): FailedStatusDismissal | undefined {
  if (!canDismissFailedStatus(meta)) return undefined
  const earlier = meta.failedDismissal
  const errorMessageId = isSessionFailed(meta) ? meta.lastErrorMessageId : earlier?.errorMessageId
  const delegationFailedAt = isDelegationFailed(meta) ? meta.delegation?.updatedAt : earlier?.delegationFailedAt
  return {
    ...(errorMessageId !== undefined ? { errorMessageId } : {}),
    ...(delegationFailedAt !== undefined ? { delegationFailedAt } : {}),
    dismissedAt: now,
  }
}

/**
 * Dismiss a session's failed status: show the dismissal at once, then ask the server to record it
 * (it answers with `session_metadata_changed` carrying the stored dismissal). The transcript is
 * never touched; the server no-ops when nothing is failing.
 */
export function dismissFailedStatus(
  sessionId: string,
  deps: {
    update: (sessionId: string, updates: (session: FailedMetaInput) => { failedDismissal?: FailedStatusDismissal }) => void
    send: (sessionId: string, command: { type: 'dismissFailedStatus' }) => unknown
  },
  now: number = Date.now(),
): void {
  deps.update(sessionId, (session) => {
    const failedDismissal = optimisticFailedDismissal(session, now)
    return failedDismissal ? { failedDismissal } : {}
  })
  deps.send(sessionId, { type: 'dismissFailedStatus' })
}
