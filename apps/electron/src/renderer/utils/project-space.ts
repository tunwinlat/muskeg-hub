/**
 * Pure selectors for project spaces (see docs/design/project-orchestration.md §4, §5).
 * No React, no window: unit-tested in __tests__/project-space.test.ts.
 *
 * A project space shows the sessions whose `projectId` is the project's id. Private sessions
 * never belong to one (private wins), so a locked private session can't leak into a project.
 */
import type { ProjectConfig } from '@craft-agent/shared/projects/types'
import { isProjectScoped } from '@craft-agent/shared/projects/visibility'
import { fixedOrchestratorName } from '@craft-agent/shared/projects/orchestrator-name'
import type { SessionMeta } from '@/atoms/sessions'

type ProjectLike = Pick<ProjectConfig, 'id' | 'slug'> & Partial<Pick<ProjectConfig, 'mode' | 'orchestratorSessionId'>>

/** The project space a session belongs to, or undefined (main list, Private, unknown project). */
export function projectOfSession<P extends ProjectLike>(
  session: Pick<SessionMeta, 'projectId' | 'isPrivate'> | undefined,
  projects: readonly P[],
): P | undefined {
  if (!session || !isProjectScoped(session)) return undefined
  return projects.find(p => p.id === session.projectId)
}

/** Sessions of one project space (newest activity first). Hidden sessions never show. */
export function selectProjectSessions(
  metas: Iterable<SessionMeta>,
  projectId: string,
  opts: { includeArchived?: boolean } = {},
): SessionMeta[] {
  const out: SessionMeta[] = []
  for (const s of metas) {
    if (s.hidden || s.projectId !== projectId || !isProjectScoped(s)) continue
    if (s.isArchived && !opts.includeArchived) continue
    out.push(s)
  }
  return out.sort(byActivityDesc)
}

export const lastActivityOf = (s: Pick<SessionMeta, 'lastMessageAt' | 'createdAt' | 'delegation'>): number =>
  Math.max(s.lastMessageAt ?? 0, s.delegation?.updatedAt ?? 0, s.createdAt ?? 0)

export const byActivityDesc = (a: SessionMeta, b: SessionMeta): number =>
  (lastActivityOf(b) - lastActivityOf(a)) || a.id.localeCompare(b.id)

export const isOrchestrationProject = (p: Pick<ProjectConfig, 'mode'> | undefined): boolean => p?.mode === 'orchestration'

/**
 * The orchestrator session of an orchestration project, or undefined when it is missing,
 * archived, private or bound to another project (the space then shows "Start orchestrator").
 */
export function findOrchestrator(
  project: ProjectLike,
  metaById: ReadonlyMap<string, SessionMeta>,
): SessionMeta | undefined {
  if (!project.orchestratorSessionId) return undefined
  const s = metaById.get(project.orchestratorSessionId)
  if (!s || s.hidden || s.isArchived || s.projectId !== project.id || !isProjectScoped(s)) return undefined
  return s
}

/**
 * True when the project names an orchestrator session that is not among the loaded sessions at
 * all (its transcript could not be loaded, e.g. after a crash). An archived, hidden or private
 * orchestrator is loaded, so it does not count: only the server may replace a lost one, and only
 * after the user asks (setProjectMode with `replaceMissingOrchestrator`).
 */
export function isOrchestratorMissing(
  project: Pick<ProjectConfig, 'orchestratorSessionId'>,
  metaById: ReadonlyMap<string, SessionMeta>,
): boolean {
  return !!project.orchestratorSessionId && !metaById.has(project.orchestratorSessionId)
}

/**
 * The sessions a project's list shows. Standard mode: every project session (active, or only the
 * archived ones with the archive toggle). Orchestration mode: only the orchestrator chat, which the
 * space itself shows (there is no list). Nothing is hidden or deleted by a mode change: switching back
 * and forth shows the same sessions.
 */
export function selectProjectListSessions(
  metas: Iterable<SessionMeta>,
  project: ProjectLike,
  showArchived: boolean,
): SessionMeta[] {
  return selectProjectSessions(metas, project.id, { includeArchived: showArchived })
    .filter(s => (isOrchestrationProject(project as ProjectConfig) ? s.id === project.orchestratorSessionId : showArchived ? s.isArchived === true : true))
}

/**
 * The derived title of a session ("<Project> · Orchestrator") when it is the orchestrator of an
 * orchestration-mode project, else undefined: in standard mode it is a normal, renamable session
 * with its stored name. The title is derived at render time from the project's current name, so it
 * survives a project rename and does not depend on the stored session name.
 */
export function orchestratorTitleFor(
  projects: readonly (Pick<ProjectConfig, 'id' | 'name'> & ProjectLike)[],
  session: Pick<SessionMeta, 'id' | 'projectId'> | undefined,
): string | undefined {
  if (!session?.projectId) return undefined
  const project = projects.find(p => p.id === session.projectId)
  return project ? fixedOrchestratorName(project as ProjectConfig, session.id) : undefined
}

export interface SessionDrawerTeamGroup {
  teamSlug: string
  /** Newest first */
  sessions: SessionMeta[]
  lastActivityAt: number
}

export interface SessionDrawerData {
  teams: SessionDrawerTeamGroup[]
  /** Everything else in the project (earlier chats, sessions without a team binding), newest first */
  earlier: SessionMeta[]
  /** Archived sessions of the project, newest first (project sessions are in no main Archived list) */
  archived: SessionMeta[]
}

/**
 * The Sessions drawer of an orchestration space: team/member sessions grouped by team slug and the
 * rest as "Earlier sessions". The orchestrator itself is excluded. A session is a team session when
 * it carries a team binding or a delegation.
 */
export function buildSessionDrawer(sessions: readonly SessionMeta[], orchestratorId: string | undefined): SessionDrawerData {
  const groups = new Map<string, SessionMeta[]>()
  const earlier: SessionMeta[] = []
  const archived: SessionMeta[] = []
  for (const s of sessions) {
    // Private sessions never show in a project space, whatever the unlock state (design review S9)
    if (s.id === orchestratorId || s.hidden || !isProjectScoped(s)) continue
    if (s.isArchived) { archived.push(s); continue }
    const slug = s.team?.teamSlug
    if (slug) {
      const g = groups.get(slug)
      if (g) g.push(s)
      else groups.set(slug, [s])
    } else {
      earlier.push(s)
    }
  }
  const teams = [...groups.entries()].map(([teamSlug, list]): SessionDrawerTeamGroup => {
    const sorted = [...list].sort(byActivityDesc)
    return { teamSlug, sessions: sorted, lastActivityAt: lastActivityOf(sorted[0]!) }
  }).sort((a, b) => (b.lastActivityAt - a.lastActivityAt) || a.teamSlug.localeCompare(b.teamSlug))
  return { teams, earlier: earlier.sort(byActivityDesc), archived: archived.sort(byActivityDesc) }
}

/**
 * Whether a session counts toward its project's unread dot. In an orchestration project, a session
 * started by another session of the same project (`parentSessionId` in the project) is background
 * work and does not count: the delegation tools' reports wake the orchestrator, which does count,
 * and sessions the orchestrator spawned itself (`spawn_session`, no `delegation`) are summarised in
 * its messages. Gating on `delegation` alone left such a child's NEW state lighting a dot that the
 * user clears only by finding that session in the Sessions drawer (design §4).
 * Sessions the user started (no parent) and orphaned children (parent elsewhere) still count, and
 * the "needs your input" signal is separate (`projectNeedsInputMap`).
 */
export function countsAsProjectUnread(
  s: SessionMeta,
  project: ProjectLike | undefined,
  metaById: ReadonlyMap<string, SessionMeta>,
): boolean {
  if (!s.hasUnread || s.isArchived || s.hidden) return false
  if (!isOrchestrationProject(project as ProjectConfig | undefined)) return true
  const parent = s.parentSessionId ? metaById.get(s.parentSessionId) : undefined
  return !(parent && parent.projectId === s.projectId)
}

/** projectId → whether any of its sessions has an unread/attention marker (for the sidebar dot). */
export function projectUnreadMap(
  metas: Iterable<SessionMeta>,
  projects: readonly ProjectLike[],
  metaById: ReadonlyMap<string, SessionMeta>,
): Map<string, boolean> {
  const byId = new Map(projects.map(p => [p.id, p]))
  const out = new Map<string, boolean>()
  for (const s of metas) {
    if (out.get(s.projectId ?? '') || !s.projectId || !isProjectScoped(s)) continue
    const p = byId.get(s.projectId)
    if (p && countsAsProjectUnread(s, p, metaById)) out.set(s.projectId, true)
  }
  return out
}

/**
 * Sessions of a project (never private ones, even when Private is unlocked) that are blocked on a
 * permission or approval prompt. A hidden team or member session waiting on one is otherwise
 * invisible, which pushes users toward looser permission modes (design review S15).
 */
export function sessionsNeedingInput(
  sessions: Iterable<SessionMeta>,
  projectId: string,
  hasPendingPrompt: (sessionId: string) => boolean,
): SessionMeta[] {
  const out: SessionMeta[] = []
  for (const s of sessions) {
    if (s.hidden || s.isArchived || s.projectId !== projectId || !isProjectScoped(s)) continue
    if (hasPendingPrompt(s.id)) out.push(s)
  }
  return out.sort(byActivityDesc)
}

/** projectId → whether any of its sessions waits on a permission prompt (sidebar attention marker). */
export function projectNeedsInputMap(
  metas: Iterable<SessionMeta>,
  projects: readonly ProjectLike[],
  hasPendingPrompt: (sessionId: string) => boolean,
): Map<string, boolean> {
  const known = new Set(projects.map(p => p.id))
  const out = new Map<string, boolean>()
  for (const s of metas) {
    if (!s.projectId || out.get(s.projectId) || !known.has(s.projectId)) continue
    if (s.hidden || s.isArchived || !isProjectScoped(s)) continue
    if (hasPendingPrompt(s.id)) out.set(s.projectId, true)
  }
  return out
}

/** Ids of the project's sessions whose delegation is still working (the server refuses "Switch provider" while any run). */
export function runningDelegationIds(metas: Iterable<SessionMeta>, projectId: string): string[] {
  const ids: string[] = []
  for (const s of metas) {
    if (s.projectId === projectId && s.delegation?.status === 'running') ids.push(s.id)
  }
  return ids
}

/** "Switch provider…" is offered only for an orchestration project whose orchestrator chat is loaded. */
export const canSwitchProvider = (project: ProjectLike, metaById: ReadonlyMap<string, SessionMeta>): boolean =>
  isOrchestrationProject(project as ProjectConfig) && !!findOrchestrator(project, metaById)

export interface ProviderChoice { llmConnection: string; model: string; thinkingLevel: string }

/** True when `next` names a complete choice that differs from the orchestrator's current one. */
export function providerChoiceChanged(current: ProviderChoice, next: ProviderChoice): boolean {
  if (!next.llmConnection || !next.model || !next.thinkingLevel) return false
  return next.llmConnection !== current.llmConnection || next.model !== current.model || next.thinkingLevel !== current.thinkingLevel
}
