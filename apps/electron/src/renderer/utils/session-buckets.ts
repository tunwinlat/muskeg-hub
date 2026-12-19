/**
 * Which primary list a session belongs to, shared by the sidebar counts, the session list,
 * navigation (next/first session) and search so they always agree.
 *
 * - Private sessions appear only in the Private list (PIN-guarded), never anywhere else. Private
 *   wins over a project binding.
 * - Project sessions (a `projectId`, not private) live in their project space only. They are in
 *   none of the main lists (All Sessions, statuses, Flagged, Labels, Views, Archived, Automation
 *   runs). An automation run bound to a project belongs to the project, not to Automation runs.
 * - Sessions created by automations live in "Automation runs" instead of All Sessions and its
 *   status items; they still show under Flagged, Labels and Views, which the user chose
 *   explicitly, and under Archived once archived.
 *
 * Separation is presentational only: the session stays reachable by id, search RPCs and tools.
 */

import { isProjectScoped } from '@craft-agent/shared/projects/visibility'

export interface BucketedSession {
  isArchived?: boolean
  isPrivate?: boolean
  triggeredBy?: unknown
  projectId?: string | null
}

export type PrimaryFilterKind =
  | 'allSessions' | 'flagged' | 'archived' | 'state' | 'label' | 'view' | 'automationRuns' | 'private' | 'project'

export const isPrivateSession = (s: BucketedSession): boolean => s.isPrivate === true

export const isAutomationRun = (s: BucketedSession): boolean => !!s.triggeredBy

/**
 * The base membership of a primary filter, before its own criteria (status id, label, view).
 * `'project'` is the membership of *any* project space (archived included, so a space can offer
 * an archived view); callers narrow to one project with `projectId`.
 */
export function inPrimaryFilter(s: BucketedSession, kind: PrimaryFilterKind): boolean {
  if (kind === 'private') return isPrivateSession(s)
  if (isPrivateSession(s)) return false
  if (kind === 'project') return isProjectScoped(s)
  if (isProjectScoped(s)) return false
  const archived = s.isArchived === true
  switch (kind) {
    case 'archived':
      return archived
    case 'automationRuns':
      return !archived && isAutomationRun(s)
    case 'allSessions':
    case 'state':
      return !archived && !isAutomationRun(s)
    default:
      // flagged, label, view
      return !archived
  }
}

/**
 * Sessions as the UI sees them when Private is off for the workspace: `isPrivate` is cleared, so a
 * session the server could not move back (still loading, or `privateSessions` removed from the
 * config by hand) is shown in its regular list instead of staying hidden. `undefined` means the
 * workspace settings have not loaded yet: nothing changes then. Returns the same array when
 * nothing needs clearing.
 */
export function withPrivateOff<T extends { isPrivate?: boolean }>(metas: T[], privateEnabled: boolean | undefined): T[] {
  if (privateEnabled !== false) return metas
  if (!metas.some(isPrivateSession)) return metas
  return metas.map(s => (isPrivateSession(s) ? { ...s, isPrivate: false } : s))
}

/** Every bucket and count the sidebar needs, from one pass over the sessions. Input order is kept. */
export interface SessionPartition<T> {
  /** Not archived, private or project-scoped: what Flagged, Labels, Views and the counts use. */
  active: T[]
  /** `active` without automation runs: All Sessions and its status items. */
  inbox: T[]
  /** `active` created by automations. */
  automationRuns: T[]
  /** Private sessions, active ones first, then archived ones (the list marks those). */
  private: T[]
  /** Archived and not private or project-scoped. */
  archived: T[]
  flaggedCount: number
}

export function partitionSessions<T extends BucketedSession & { isFlagged?: boolean }>(metas: readonly T[]): SessionPartition<T> {
  const active: T[] = []
  const inbox: T[] = []
  const automationRuns: T[] = []
  const privateActive: T[] = []
  const privateArchived: T[] = []
  const archived: T[] = []
  let flaggedCount = 0
  for (const s of metas) {
    if (isPrivateSession(s)) {
      if (s.isArchived === true) privateArchived.push(s)
      else privateActive.push(s)
      continue
    }
    if (isProjectScoped(s)) continue
    if (s.isArchived === true) {
      archived.push(s)
      continue
    }
    active.push(s)
    if (isAutomationRun(s)) automationRuns.push(s)
    else inbox.push(s)
    if (s.isFlagged) flaggedCount++
  }
  return { active, inbox, automationRuns, private: privateActive.concat(privateArchived), archived, flaggedCount }
}
