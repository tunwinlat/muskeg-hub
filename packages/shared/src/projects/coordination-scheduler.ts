import type { CoordinationBudget, CoordinationRun, PeerBrief } from './coordination-contract'

/** This adapter must be backed by an independently qualified isolation boundary. */
export interface IsolatedReplyAdapter {
  reply(input: {
    projectId: string
    brief: string
    signal: AbortSignal
    binding?: string
    deadline?: number
    beforeDispatch?: () => void
  }): Promise<string>
}

export function validateCoordinationInput(briefs: PeerBrief[], budget: Partial<CoordinationBudget> = {}): CoordinationBudget {
  const durationMinutes = budget.durationMinutes ?? 10
  const maxAttempts = budget.maxAttempts ?? 12
  if (!Array.isArray(briefs) || briefs.length < 1 || briefs.length > 8 ||
      briefs.some(b => !b || typeof b.projectId !== 'string' || !b.projectId.trim() ||
        typeof b.text !== 'string' || !b.text.trim() || b.text.length > 16000) ||
      new Set(briefs.map(b => b.projectId)).size !== briefs.length ||
      !Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 60 ||
      !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 32) throw new Error('COORDINATION_INVALID')
  return { durationMinutes, maxAttempts }
}

/** One explicit peer at a time; the caller persists the attempt before invoking the adapter.
 * No provider, context, retries, or routing is selected here. */
export async function isolatedAttempt(
  adapter: IsolatedReplyAdapter, brief: PeerBrief, signal: AbortSignal,
  admission?: { binding: string; deadline: number; beforeDispatch: () => void },
): Promise<string> {
  if (signal.aborted) throw new Error('COORDINATION_STOPPED')
  const result = await adapter.reply({ projectId: brief.projectId, brief: brief.text, signal, ...admission })
  if (signal.aborted) throw new Error('COORDINATION_STOPPED')
  if (typeof result !== 'string' || result.length > 16000) throw new Error('COORDINATION_INVALID_REPLY')
  return result
}

/** Restart recovery never repeats an in-flight operation without a fresh user decision. */
export function recoverCoordinationRun(run: CoordinationRun, now: number): CoordinationRun {
  if (run.status !== 'running') return run
  return { ...run, status: now >= run.deadline ? 'expired' : 'needs_review' }
}
