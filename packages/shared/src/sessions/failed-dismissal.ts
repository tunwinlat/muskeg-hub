/**
 * Dismissing a session's "failed" status.
 *
 * "Failed" is not always a failure of the work: a turn can end with an error message after the work
 * got done. The user can dismiss the failed state; the session then stops showing the red badge and
 * stops counting as "needs attention".
 *
 * Two things can show as failed:
 *  1. The session's last message is an error (`lastMessageRole === 'error'`).
 *  2. The session is a delegated team session whose delegation ended `failed`.
 *
 * A dismissal is KEYED to the failure it covered, never a plain boolean:
 *  - Error: `failedDismissal.errorMessageId === lastErrorMessageId` (equality). Any later error
 *    message has a new id, so it shows as failed again. A meta that has no `lastErrorMessageId`
 *    (an old server, or an event that has not yet carried the id) is never treated as dismissed:
 *    when unsure the session shows as failed.
 *  - Delegation: `delegation.updatedAt <= failedDismissal.delegationFailedAt`. A delegation that
 *    fails again after a retry gets a later `updatedAt` and shows as failed again. `<=` rather than
 *    `===` so a bookkeeping touch that rewrites the same failed record with an equal timestamp
 *    cannot un-dismiss it, while any genuinely later write can.
 *
 * Pure helpers, no I/O: used by the server (commands, delegation reports, views) and the renderer.
 */

import type { SessionDelegation } from '../teams/types.ts';

/** Persisted on the session header as `failedDismissal`. */
export interface FailedStatusDismissal {
  /** Id of the error message that was the session's latest error when dismissed. */
  errorMessageId?: string;
  /** delegation.updatedAt of the failed delegation when it was dismissed. */
  delegationFailedAt?: number;
  /** When the user dismissed it (ms). */
  dismissedAt: number;
}

/** The slice of session metadata the helpers read (SessionMeta, SessionHeader and Session all fit). */
export interface FailedMetaInput {
  lastMessageRole?: string;
  /** Id of the latest error message in the session (server-maintained). */
  lastErrorMessageId?: string;
  failedDismissal?: FailedStatusDismissal;
  delegation?: Pick<SessionDelegation, 'status' | 'updatedAt'>;
}

/** The latest error message is the one the user dismissed. */
export function isSessionErrorDismissed(meta: FailedMetaInput): boolean {
  const d = meta.failedDismissal;
  return !!d
    && d.errorMessageId !== undefined
    && meta.lastErrorMessageId !== undefined
    && d.errorMessageId === meta.lastErrorMessageId;
}

/** The session ended on an error message and the user has not dismissed it. */
export function isSessionFailed(meta: FailedMetaInput): boolean {
  return meta.lastMessageRole === 'error' && !isSessionErrorDismissed(meta);
}

/** The delegation is `failed` and the dismissal covers this failure (or an earlier one). */
export function isDelegationFailureDismissed(meta: FailedMetaInput): boolean {
  const d = meta.failedDismissal;
  return meta.delegation?.status === 'failed'
    && !!d
    && d.delegationFailedAt !== undefined
    && meta.delegation.updatedAt <= d.delegationFailedAt;
}

/** The delegation is `failed` and the user has not dismissed it. */
export function isDelegationFailed(meta: FailedMetaInput): boolean {
  return meta.delegation?.status === 'failed' && !isDelegationFailureDismissed(meta);
}

/** Either kind of failure is showing and not yet dismissed: the "Dismiss" action is offered. */
export function canDismissFailedStatus(meta: FailedMetaInput): boolean {
  return isSessionFailed(meta) || isDelegationFailed(meta);
}
