import type { FailedMetaInput } from '@craft-agent/shared/sessions/failed-dismissal'
import { isSessionFailed } from '@/lib/failed-status'

export type SessionRunState = 'needs-you' | 'working' | 'failed' | 'plan' | null

/**
 * The run state a session row shows on its subtitle line; attention states win (spec §2.4).
 * "Failed" is an error as the last message that the user has not dismissed: a dismissed error no
 * longer shows as failed or counts as needing attention, and a newer error shows as failed again.
 */
export function getSessionRunState(
  item: FailedMetaInput,
  state: { hasPendingPrompt: boolean; isProcessing: boolean },
): SessionRunState {
  if (state.hasPendingPrompt) return 'needs-you'
  if (state.isProcessing) return 'working'
  if (isSessionFailed(item)) return 'failed'
  if (item.lastMessageRole === 'plan') return 'plan'
  return null
}

/** The run states that ask for the user's attention (the sidebar's "needs attention"). */
export const runStateNeedsAttention = (runState: SessionRunState): boolean => runState === 'needs-you' || runState === 'failed'
