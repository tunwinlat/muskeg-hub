/**
 * Pure helpers for team reports (#21): messages the team runtime injects into the parent session when
 * delegated work finishes. They carry `role: 'user'` (they drive a turn) but are not user-authored,
 * so the transcript renders them as a distinct card and user-only affordances skip them.
 * No React: unit-tested in __tests__/team-report.test.ts.
 */
import type { Message } from '../../../../shared/types'

type TeamReportMeta = NonNullable<Message['teamReport']>

/** A user-role message injected by the team runtime (not typed by the user). */
export function isTeamReport(message: Pick<Message, 'role'> & { teamReport?: unknown }): message is Pick<Message, 'role'> & { teamReport: TeamReportMeta } {
  return message.role === 'user' && !!message.teamReport && typeof message.teamReport === 'object'
}

/**
 * The most recent message the user actually wrote: skips team reports. Used wherever a user prompt
 * is reused (restore on Stop, retry/resend, title, preview).
 */
export function findLastUserAuthored<T extends Pick<Message, 'role'> & { teamReport?: unknown }>(
  messages: readonly T[],
  predicate: (m: T) => boolean = () => true,
): T | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    if (m.role === 'user' && !isTeamReport(m) && predicate(m)) return m
  }
  return undefined
}

/** The first message the user actually wrote (skips team reports). */
export function findFirstUserAuthored<T extends Pick<Message, 'role'> & { teamReport?: unknown }>(messages: readonly T[]): T | undefined {
  return messages.find(m => m.role === 'user' && !isTeamReport(m))
}

/**
 * Whether an error offers "Retry" (resend the user message that preceded it). Not when that message
 * is a team report: resending it would post another agent's text as if the user wrote it.
 */
export function canRetryError<T extends Pick<Message, 'id' | 'role'> & { teamReport?: unknown }>(
  messages: readonly T[] | undefined,
  errorId: string,
): boolean {
  if (!messages) return false
  const idx = messages.findIndex(m => m.id === errorId)
  if (idx < 0) return false
  for (let i = idx - 1; i >= 0; i--) {
    if (messages[i]!.role === 'user') return !isTeamReport(messages[i]!)
  }
  return false
}

export {
  parseTeamReport, parseTagAttributes, unescapeReportText, shouldCollapseTeamReport,
  TEAM_REPORT_COLLAPSE_CHARS, TEAM_REPORT_COLLAPSE_LINES, teamReportLabel,
  type ParsedTeamReport,
} from '@craft-agent/ui/chat/team-report'
