/**
 * Pure helpers for the chat-side Agent Teams UI (team picker, activity strip, role badges).
 * No React, no window: unit-tested in __tests__/team-chat-helpers.test.ts.
 */
import type { AgentTeam, SessionDelegation, SessionTeamBinding, TeamProfile } from '@craft-agent/shared/teams/types'
import { isDelegationFailureDismissed } from '@craft-agent/shared/sessions/failed-dismissal'
import type { SessionMeta } from '@/atoms/sessions'

// ── Team / profile lookup ────────────────────────────────────────────────────

export interface ResolvedTeamBinding {
  team?: AgentTeam
  profile?: TeamProfile
  /** The binding's profile is the team's lead */
  isLead: boolean
}

/** The team and profile a session acts as (either may be missing: deleted or not loaded yet). */
export function resolveTeamBinding(teams: readonly AgentTeam[], binding: SessionTeamBinding | undefined): ResolvedTeamBinding | undefined {
  if (!binding) return undefined
  const team = teams.find(t => t.slug === binding.teamSlug)
  const profile = team?.profiles.find(p => p.id === binding.profileId)
  return { team, profile, isLead: !!team && team.lead === binding.profileId }
}

/**
 * The team's lead profile, or undefined when `team.lead` doesn't name a loaded profile. Strict on
 * purpose, like the server's `leadOf`: no fallback to another profile, so the picker and the server
 * agree on whether a team has a usable lead (#24).
 */
export function teamLead(team: AgentTeam): TeamProfile | undefined {
  if (!team.lead) return undefined
  return team.profiles.find(p => p.id === team.lead)
}

/** Whether the team has a usable lead (a session can only be bound to such a team). */
export function teamHasLead(team: AgentTeam): boolean {
  return !!teamLead(team)
}

/**
 * Whether the picker lets the user choose this team. A team without a usable lead can't be bound
 * (the server rejects it), so it is disabled, unless it is already the session's team (stays visible
 * and selected so the binding isn't hidden).
 */
export function canSelectTeam(team: AgentTeam, currentSlug: string | null): boolean {
  return teamHasLead(team) || team.slug === currentSlug
}

/** "security-lead" → "Security lead": a readable fallback when the profile isn't loaded. */
export function humanizeSlug(slug: string): string {
  const words = slug.replace(/[-_]+/g, ' ').trim()
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : slug
}

/** What a role badge shows: the profile's icon and its name (fallbacks for unloaded/deleted profiles). */
export function teamBadgeInfo(teams: readonly AgentTeam[], binding: SessionTeamBinding): { icon?: string; label: string; teamName: string; role?: string } {
  const resolved = resolveTeamBinding(teams, binding)
  return {
    icon: resolved?.profile?.icon ?? resolved?.team?.icon,
    label: resolved?.profile?.name ?? humanizeSlug(binding.profileId),
    teamName: resolved?.team?.name ?? humanizeSlug(binding.teamSlug),
    role: resolved?.profile?.role,
  }
}

/**
 * The team can only be chosen before the conversation starts: no messages yet and not running.
 */
export function canChangeTeam(meta: Pick<SessionMeta, 'messageCount' | 'isProcessing' | 'lastMessageRole' | 'lastFinalMessageId'> | undefined): boolean {
  if (!meta) return false
  return !meta.messageCount && !meta.isProcessing && !meta.lastMessageRole && !meta.lastFinalMessageId
}

/** Whether the header shows the team picker at all. */
export function shouldShowTeamPicker(teamCount: number, binding: SessionTeamBinding | undefined): boolean {
  return teamCount > 0 || !!binding
}

// ── Delegation tree ──────────────────────────────────────────────────────────

export type DelegatedSession = SessionMeta & { delegation: SessionDelegation }

export interface DelegationRow {
  session: DelegatedSession
  /** 0 for direct children of the root session */
  depth: number
}

/** Upper bound on nesting, so a corrupt parent chain can't blow up the strip. */
const MAX_DEPTH = 6

/** Delegated sessions by the session that delegated to them (`parentSessionId`). */
export type DelegationIndex = ReadonlyMap<string, readonly DelegatedSession[]>

/**
 * Index the delegated sessions by parent in one pass. Sessions without a `delegation` (nearly all of
 * them) cost a property check and no allocation, so the pass is cheap enough to run once per
 * session-map update for every strip instead of building a tree per strip.
 */
export function indexDelegations(sessions: Iterable<SessionMeta>): DelegationIndex {
  const byParent = new Map<string, DelegatedSession[]>()
  for (const s of sessions) {
    if (!s.delegation || !s.parentSessionId || s.parentSessionId === s.id) continue
    const list = byParent.get(s.parentSessionId)
    if (list) list.push(s as DelegatedSession)
    else byParent.set(s.parentSessionId, [s as DelegatedSession])
  }
  return byParent
}

/** Whether two indexes hold the very same session objects (nothing a strip shows can differ). */
export function sameDelegationIndex(a: DelegationIndex, b: DelegationIndex): boolean {
  if (a === b) return true
  if (a.size !== b.size) return false
  for (const [parent, list] of a) {
    const other = b.get(parent)
    if (!other || other.length !== list.length) return false
    for (let i = 0; i < list.length; i++) if (list[i] !== other[i]) return false
  }
  return true
}

/**
 * The rows under `rootId` from an index: each delegated session followed by its own delegations,
 * siblings by start time. `skipPrivate` leaves private sessions out (their own delegations drop out
 * with them because the parent link breaks). Loops in parent links are ignored.
 */
export function buildDelegationRowsFromIndex(rootId: string, index: DelegationIndex, skipPrivate = false): DelegationRow[] {
  const rows: DelegationRow[] = []
  const seen = new Set<string>([rootId])
  const visit = (parentId: string, depth: number) => {
    if (depth > MAX_DEPTH) return
    const children = index.get(parentId)
    if (!children) return
    const sorted = [...children].sort((a, b) => (a.delegation.startedAt - b.delegation.startedAt) || a.id.localeCompare(b.id))
    for (const child of sorted) {
      if (seen.has(child.id) || (skipPrivate && child.isPrivate)) continue
      seen.add(child.id)
      rows.push({ session: child, depth })
      visit(child.id, depth + 1)
    }
  }
  visit(rootId, 0)
  return rows
}

/**
 * Sessions `rootId` delegated work to, and recursively the work they delegated in turn, in display
 * order: each session followed by its own delegations, siblings by start time. Only sessions with a
 * `delegation` are included (and descended into). Loops in parent links are ignored.
 */
export function buildDelegationRows(rootId: string, sessions: Iterable<SessionMeta>): DelegationRow[] {
  return buildDelegationRowsFromIndex(rootId, indexDelegations(sessions))
}

/**
 * `buildDelegationRows` for what the chat shows. When `rootId` is a project's orchestrator, private
 * sessions never take part (even with Private unlocked), like every other project-space surface
 * (design review S9); their own delegations drop out with them because the parent link breaks.
 * Anywhere else the rows are unchanged.
 */
export function buildVisibleDelegationRows(
  rootId: string,
  sessions: Iterable<SessionMeta>,
  orchestratorIds: ReadonlySet<string>,
): DelegationRow[] {
  return buildDelegationRowsFromIndex(rootId, indexDelegations(sessions), orchestratorIds.has(rootId))
}

/**
 * Field-wise equality of two row lists, on what the strip renders. Lets a selector skip the
 * re-render when the session map changes for unrelated reasons (streaming deltas elsewhere).
 */
export function sameDelegationRows(a: readonly DelegationRow[], b: readonly DelegationRow[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!, y = b[i]!
    if (x.depth !== y.depth) return false
    const s = x.session, t = y.session
    if (s === t) continue
    if (s.id !== t.id || !!s.isProcessing !== !!t.isProcessing || s.name !== t.name) return false
    if (s.team?.teamSlug !== t.team?.teamSlug || s.team?.profileId !== t.team?.profileId) return false
    const d = s.delegation, e = t.delegation
    if (d.status !== e.status || d.title !== e.title || d.summary !== e.summary || d.updatedAt !== e.updatedAt
      || d.startedAt !== e.startedAt || d.kind !== e.kind) return false
  }
  return true
}

// ── Status ───────────────────────────────────────────────────────────────────

/**
 * What a row shows:
 * needs-approval — active, and the session is blocked on a permission or admin-approval prompt the
 *                  user hasn't answered (shown in that session, which the user usually isn't viewing)
 * working   — running and the session is processing (spinner)
 * waiting   — running but idle (waiting for its parent's reply, or between turns)
 * delivered / failed / stopped — as the delegation says
 * failed-dismissed — failed, and the user dismissed it (it may not be a failure of the work): still
 *                    reads as failed, muted, and counts as nothing that waits on the user
 */
export type DelegationDisplayStatus = 'needs-approval' | 'working' | 'waiting' | 'delivered' | 'failed' | 'failed-dismissed' | 'stopped'

/**
 * Whether a session has an unanswered permission/admin-approval prompt. In the renderer this is the
 * AppShell `pendingPermissions` map, the same source as the sidebar's "Waiting for you".
 */
export type HasPendingPrompt = (sessionId: string) => boolean

export function delegationDisplayStatus(
  session: Pick<DelegatedSession, 'id' | 'delegation' | 'isProcessing' | 'failedDismissal'>,
  hasPendingPrompt?: HasPendingPrompt,
): DelegationDisplayStatus {
  const status = session.delegation.status
  // A delivered session that was messaged again is working on the follow-up
  const active = status === 'running' || (status === 'delivered' && !!session.isProcessing)
  // A prompt only counts while the delegation is active: a stale entry (cleared only on `complete`)
  // must not turn a failed or stopped row back into an attention state
  if (active && hasPendingPrompt?.(session.id)) return 'needs-approval'
  if (status === 'running') return session.isProcessing ? 'working' : 'waiting'
  if (active) return 'working'
  if (status === 'failed' && isDelegationFailureDismissed(session)) return 'failed-dismissed'
  return status
}

/**
 * Whether the row offers Stop: the session is working now, or still on its assignment while idle
 * ("waiting": a lead waiting on its members, or between turns). The server's Stop handles both: an
 * idle running delegation is stopped without a turn to cancel (`cancelProcessing`).
 */
export function canStopDelegation(session: Pick<DelegatedSession, 'delegation' | 'isProcessing'>): boolean {
  return !!session.isProcessing || session.delegation.status === 'running'
}

export interface DelegationCounts {
  /** Blocked on a prompt; not also counted as running */
  needsApproval: number
  running: number
  done: number
  failed: number
  /** Failed and dismissed by the user: shown, but not as needing attention */
  dismissed: number
  stopped: number
}

export function countDelegations(rows: readonly DelegationRow[], hasPendingPrompt?: HasPendingPrompt): DelegationCounts {
  const counts: DelegationCounts = { needsApproval: 0, running: 0, done: 0, failed: 0, dismissed: 0, stopped: 0 }
  for (const { session } of rows) {
    const status = delegationDisplayStatus(session, hasPendingPrompt)
    if (status === 'needs-approval') counts.needsApproval++
    else if (status === 'working' || status === 'waiting') counts.running++
    else if (status === 'delivered') counts.done++
    else if (status === 'failed') counts.failed++
    else if (status === 'failed-dismissed') counts.dismissed++
    else counts.stopped++
  }
  return counts
}

/** Rows still in progress (their elapsed time ticks): running or blocked on a prompt. */
export function activeDelegationCount(counts: DelegationCounts): number {
  return counts.running + counts.needsApproval
}

/** The non-zero parts of a summary line, in display order ("3 running · 2 done"). */
export function summaryParts(counts: DelegationCounts): Array<{ key: keyof DelegationCounts; count: number }> {
  const order: Array<keyof DelegationCounts> = ['needsApproval', 'running', 'done', 'failed', 'dismissed', 'stopped']
  return order.filter(key => counts[key] > 0).map(key => ({ key, count: counts[key] }))
}

/** The strip starts collapsed when it has more rows than this. */
export const STRIP_EXPANDED_MAX_ROWS = 3

/**
 * Whether the strip is expanded: the user's choice if they toggled it, else expanded for a few rows,
 * or whenever a row needs approval (its Open action must be reachable without hunting for it).
 */
export function stripExpanded(override: boolean | null, rowCount: number, counts: Pick<DelegationCounts, 'needsApproval'>): boolean {
  return override ?? (rowCount <= STRIP_EXPANDED_MAX_ROWS || counts.needsApproval > 0)
}

// ── Time ─────────────────────────────────────────────────────────────────────

/** One unit of a duration in `locale` ("4m", "4 Min.", "4分钟"), zero-padded to two digits when asked. */
function unitText(value: number, unit: 'second' | 'minute' | 'hour' | 'day', locale: string, pad = false): string {
  const options: Intl.NumberFormatOptions = { style: 'unit', unit, unitDisplay: 'narrow', ...(pad ? { minimumIntegerDigits: 2 } : {}) }
  try {
    return new Intl.NumberFormat(locale, options).format(value)
  } catch {
    // An unknown locale tag, or a runtime without unit formatting: English short form
    const short = { second: 's', minute: 'm', hour: 'h', day: 'd' }[unit]
    return `${pad ? String(value).padStart(2, '0') : value}${short}`
  }
}

/**
 * Compact duration in the UI language: "12s", "4m 05s", "1h 07m", "2d 3h" in English (units come
 * from Intl, so other languages get their own). Negative durations read as 0s.
 */
export function formatDuration(ms: number, locale = 'en'): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  if (total < 60) return unitText(total, 'second', locale)
  const minutes = Math.floor(total / 60)
  if (minutes < 60) return `${unitText(minutes, 'minute', locale)} ${unitText(total % 60, 'second', locale, true)}`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${unitText(hours, 'hour', locale)} ${unitText(minutes % 60, 'minute', locale, true)}`
  const days = Math.floor(hours / 24)
  return `${unitText(days, 'day', locale)} ${unitText(hours % 24, 'hour', locale)}`
}

/** Short age in the UI language: "4m", "3h", "2d"; null under a minute (the caller says "just now"). */
export function formatAge(ms: number, locale = 'en'): string | null {
  const total = Math.max(0, Math.floor(ms / 1000))
  if (total < 60) return null
  const minutes = Math.floor(total / 60)
  if (minutes < 60) return unitText(minutes, 'minute', locale)
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return unitText(hours, 'hour', locale)
  return unitText(Math.floor(hours / 24), 'day', locale)
}
