/**
 * Translating the messages the server sends about teams: mutation errors (`errorCode`) and load
 * issues (`AgentTeam.issueCodes`). Each has a stable code; the client looks up
 * `teams.messages.<code>` and falls back to the server's English text when the code is unknown to
 * this build (an older client, a newer server) or absent. Pure, unit-tested in __tests__/team-messages.test.ts.
 */
import type { AgentTeam, TeamMessageInfo } from '@craft-agent/shared/teams/types'

/** The i18next `t`, narrowed to what this module needs. */
export type Translate = (key: string, options?: Record<string, unknown>) => string

export const TEAM_MESSAGE_KEY_PREFIX = 'teams.messages.'

/** `fallback` (the server's English text) unless this build has a translation for `info.code`. */
export function translateTeamMessage(t: Translate, info: TeamMessageInfo | null | undefined, fallback: string): string {
  if (!info?.code) return fallback
  const key = TEAM_MESSAGE_KEY_PREFIX + info.code
  // i18next returns the key itself when nothing (not even defaultValue) matches; defaultValue keeps the English text
  const text = t(key, { ...info.params, defaultValue: fallback })
  return text && text !== key ? text : fallback
}

/** A mutation result that failed: its error text, translated when it has a code, else `fallback` (never empty). */
export function failureText(
  t: Translate,
  result: { error?: string; errorCode?: string; errorParams?: Record<string, string | number> } | null | undefined,
  fallback: string,
): string {
  const english = result?.error?.trim() ? result.error : fallback
  return translateTeamMessage(t, result?.errorCode ? { code: result.errorCode, params: result.errorParams } : undefined, english)
}

/** The team's load issues as display text (translated where the server sent a code). */
export function teamIssueTexts(t: Translate, team: Pick<AgentTeam, 'issues' | 'issueCodes'>): string[] {
  return (team.issues ?? []).map((issue, i) => translateTeamMessage(t, team.issueCodes?.[i], issue))
}
