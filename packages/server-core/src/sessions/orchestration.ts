/**
 * Orchestration mode of a project (docs/design/project-orchestration.md §5).
 *
 * A project in orchestration mode has one main chat, the orchestrator. This module owns entering
 * and leaving the mode and creating the orchestrator session. It talks to the session store through
 * a small host interface so the rules are testable without a SessionManager; `SessionManager` only
 * holds one instance and forwards.
 */

import {
  loadProject,
  loadProjectById,
  loadWorkspaceProjects,
  isOrchestratorSession,
  isProjectMode,
  orchestratorSessionName,
  isReplaceableOrchestratorName,
  updateProject,
  type LoadedProject,
  type ProjectConfig,
  type ProjectMode,
} from '@craft-agent/shared/projects'
import type { CreateSessionOptions } from '@craft-agent/shared/protocol'
import type { PermissionMode } from '@craft-agent/shared/agent'

/** The session fields orchestration looks at. */
export interface OrchestrationSessionLike {
  id: string
  name?: string
  /** Last title the app derived (runtime only, not stored: unknown for a session loaded from disk). */
  autoTitle?: string
  workspaceId: string
  projectId?: string | null
  parentSessionId?: string
  isPrivate?: boolean
  isArchived?: boolean
  hidden?: boolean
  delegation?: { status: 'running' | 'delivered' | 'failed' | 'stopped' }
}

/** Adapter for the session store's own session type (structural, so no import of it here). */
export function toOrchestrationSession(m: {
  id: string
  name?: string
  autoTitle?: string
  workspace: { id: string }
  projectId?: string | null
  parentSessionId?: string
  isPrivate?: boolean
  isArchived?: boolean
  hidden?: boolean
  delegation?: { status: 'running' | 'delivered' | 'failed' | 'stopped' }
}): OrchestrationSessionLike {
  return {
    id: m.id,
    name: m.name,
    autoTitle: m.autoTitle,
    workspaceId: m.workspace.id,
    projectId: m.projectId,
    parentSessionId: m.parentSessionId,
    isPrivate: m.isPrivate,
    isArchived: m.isArchived,
    hidden: m.hidden,
    delegation: m.delegation ? { status: m.delegation.status } : undefined,
  }
}

export interface OrchestrationHost {
  getSession(sessionId: string): OrchestrationSessionLike | undefined
  createSession(workspaceId: string, options: CreateSessionOptions): Promise<{ id: string }>
  /**
   * Give the orchestrator its fixed name. Not a user rename and not an auto-title: the host writes
   * the name, drops any automatic-title bookkeeping and tells clients. Only called when the name differs.
   */
  setOrchestratorName(sessionId: string, name: string): void
  /**
   * Optional: told after a mode switch with the project's orchestrator session id, so the host can refresh what
   * depends on the role (the session's `supportsBranching`). Not called for a project that has none.
   */
  orchestratorRoleChanged?(sessionId: string): void
  /** Optional: told when a name is kept because it is not one the app gave (see `isReplaceableOrchestratorName`). */
  skippedOrchestratorName?(sessionId: string, keptName: string, fixedName: string): void
}

/** Who asked for the orchestrator. Absent for a user action (the RPC): the workspace defaults apply. It gets no first message: it stays idle until the user opens it. */
export interface OrchestratorRequester {
  /**
   * The orchestrator's mode, already resolved by the caller as the stricter of the requester's mode and
   * the workspace default (never through the team-delegation resolver: an Ask caller must not be able
   * to ask for a looser one).
   */
  permissionMode: PermissionMode
  llmConnection?: string
  model?: string
  thinkingLevel?: CreateSessionOptions['thinkingLevel']
  /** A private session can't create an orchestrator: the project would carry private context. */
  isPrivate?: boolean
}

/**
 * Options of a mode switch that only a user action may set. Agent tools (`create_project`, team
 * tools) never pass them, so they can't replace a project's orchestrator chat.
 */
export interface SetModeOptions {
  /**
   * The project names an orchestrator session that can't be loaded (a damaged or lost transcript):
   * create a new orchestrator instead of refusing. Without it, entering orchestration fails and the
   * project config is left alone, so the lost chat is not silently replaced by an empty one.
   */
  replaceMissingOrchestrator?: boolean
}

export class OrchestrationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OrchestrationError'
  }
}

/** Refusal for a branch whose source is a project's orchestrator (the project has one main chat). */
export const ORCHESTRATOR_BRANCH_ERROR = "The project orchestrator can't be branched."
/** Why a rename or a title refresh of a project's orchestrator is refused. */
export const ORCHESTRATOR_NAME_FIXED_ERROR = "The orchestrator's name is fixed while the project is in orchestration mode."

// The fixed name lives in shared (the renderer displays it too); re-exported for existing callers
export { orchestratorSessionName }

/**
 * Make the project's orchestrator carry its fixed name ("<Project> · Orchestrator"). Idempotent:
 * writes only when the name differs. Touches nothing but the session `config.orchestratorSessionId`
 * names, and only when it belongs to this project in this workspace and is neither private nor a
 * delegation (the same session `isUsableOrchestrator` accepts, archived or not: an archived
 * orchestrator that is still the configured one is renamed too, it costs nothing). A project in
 * standard mode has no orchestrator identity: its former orchestrator is a normal session and is left alone.
 *
 * A name the user chose is never overwritten: only an empty name, the prompt-derived `autoTitle`,
 * the legacy creation name "<Project> orchestrator" and (on a project rename, `previousName`) the
 * previous fixed name are replaced (`isReplaceableOrchestratorName`); any other name is kept and
 * reported through `skippedOrchestratorName`. The renderer shows the fixed name in orchestration
 * mode regardless, so a kept name only shows in lists, search and standard mode.
 * Returns whether a name was written.
 */
export function syncOrchestratorName(
  host: Pick<OrchestrationHost, 'getSession' | 'setOrchestratorName' | 'skippedOrchestratorName'>,
  config: Pick<ProjectConfig, 'id' | 'name' | 'orchestratorSessionId'> & { mode?: ProjectMode },
  workspaceId: string,
  options?: { previousName?: string },
): boolean {
  if (config.mode !== 'orchestration' || !config.orchestratorSessionId) return false
  const session = host.getSession(config.orchestratorSessionId)
  if (!session
    || session.workspaceId !== workspaceId
    || session.projectId !== config.id
    || session.isPrivate
    || session.delegation
    || session.parentSessionId) return false
  const name = orchestratorSessionName(config.name)
  if (session.name === name) return false
  if (!isReplaceableOrchestratorName(session, config.name, options?.previousName)) {
    host.skippedOrchestratorName?.(session.id, session.name ?? '', name)
    return false
  }
  host.setOrchestratorName(session.id, name)
  return true
}

/**
 * Whether `config.orchestratorSessionId` still names a session that can serve as the orchestrator:
 * it exists in this workspace, is bound to this project, is not archived, and is not private.
 */
export function isUsableOrchestrator(
  host: Pick<OrchestrationHost, 'getSession'>,
  config: Pick<ProjectConfig, 'id' | 'orchestratorSessionId'>,
  workspaceId: string,
): boolean {
  if (!config.orchestratorSessionId) return false
  const session = host.getSession(config.orchestratorSessionId)
  return !!session
    && session.workspaceId === workspaceId
    && session.projectId === config.id
    && !session.isArchived
    && !session.isPrivate
    && !session.delegation
    && !session.parentSessionId
}

function findProject(workspaceRootPath: string, projectIdOrSlug: string): LoadedProject | null {
  return loadProject(workspaceRootPath, projectIdOrSlug) ?? loadProjectById(workspaceRootPath, projectIdOrSlug)
}

interface InFlight {
  mode: ProjectMode
  /** Who asked and with what: only identical calls share a run. */
  requester: string
  promise: Promise<ProjectConfig>
}

export class ProjectOrchestration {
  /** One entry per project with a mode change in flight (double clicks, a tool call racing the UI). */
  private readonly pending = new Map<string, InFlight>()

  constructor(private readonly host: OrchestrationHost) {}

  /**
   * Switch a project's mode and return the updated config. Entering 'orchestration' makes sure an
   * orchestrator exists first. Concurrent calls for the same project, mode and requester share one run
   * (a double click). Any other concurrent call waits for the one in flight and then runs its own
   * checks, so it is never answered with a result produced under someone else's permissions.
   */
  async setMode(
    workspaceId: string,
    workspaceRootPath: string,
    projectIdOrSlug: string,
    mode: unknown,
    requester?: OrchestratorRequester,
    opts?: SetModeOptions,
  ): Promise<ProjectConfig> {
    if (!isProjectMode(mode)) {
      throw new OrchestrationError(`Unknown project mode: ${JSON.stringify(mode)}. Use standard or orchestration.`)
    }
    const project = findProject(workspaceRootPath, projectIdOrSlug)
    if (!project) throw new OrchestrationError(`Project not found: ${projectIdOrSlug}`)
    const key = `${workspaceRootPath}\n${project.config.id}`

    const requesterKey = requester
      ? JSON.stringify([requester.permissionMode, requester.llmConnection ?? null, requester.model ?? null, requester.thinkingLevel ?? null, requester.isPrivate === true])
      : 'user'
    // A call that may replace a lost orchestrator must not share the run of one that may not
    const replaceMissing = opts?.replaceMissingOrchestrator === true
    const runKey = replaceMissing ? `${requesterKey}\nreplace-missing` : requesterKey

    for (;;) {
      const running = this.pending.get(key)
      if (!running) break
      if (running.mode === mode && running.requester === runKey) return running.promise
      await running.promise.catch(() => undefined)
    }

    const promise = this.applyMode(workspaceId, workspaceRootPath, project.config.slug, mode, requester, replaceMissing)
    this.pending.set(key, { mode, requester: runKey, promise })
    try {
      const config = await promise
      // The mode is saved: the orchestrator's role (and what the UI offers it) may have changed
      if (config.orchestratorSessionId) this.host.orchestratorRoleChanged?.(config.orchestratorSessionId)
      return config
    } finally {
      if (this.pending.get(key)?.promise === promise) this.pending.delete(key)
    }
  }

  /**
   * Bring the orchestrators of a workspace's orchestration-mode projects to their fixed names: the
   * one-time fix-up of sessions named from their first prompt, and the follow-up after a project
   * rename (`renamed` names the project and its previous name, so a previous fixed name is replaced).
   * Idempotent and best effort (an unreadable project is skipped). Returns the session ids renamed.
   */
  syncNames(
    workspaceId: string,
    workspaceRootPath: string,
    renamed?: { projectId: string; previousName: string },
  ): string[] {
    const written: string[] = []
    let projects: LoadedProject[] = []
    try {
      projects = loadWorkspaceProjects(workspaceRootPath)
    } catch {
      return written
    }
    for (const p of projects) {
      const previousName = renamed?.projectId === p.config.id ? renamed.previousName : undefined
      if (syncOrchestratorName(this.host, p.config, workspaceId, { previousName })) written.push(p.config.orchestratorSessionId!)
    }
    return written
  }

  /**
   * Enter orchestration: the project's orchestrator session id, creating the session if there is
   * none that can serve, with `mode` persisted. Concurrent callers share one creation. Never
   * replaces an orchestrator that is named but can't be loaded: that is a user decision
   * (`setMode` with `replaceMissingOrchestrator`), so this throws an `OrchestrationError` instead.
   */
  async ensureOrchestratorSession(
    workspaceId: string,
    workspaceRootPath: string,
    projectIdOrSlug: string,
    requester?: OrchestratorRequester,
  ): Promise<{ sessionId: string; config: ProjectConfig }> {
    const config = await this.setMode(workspaceId, workspaceRootPath, projectIdOrSlug, 'orchestration', requester)
    return { sessionId: config.orchestratorSessionId!, config }
  }

  private async applyMode(
    workspaceId: string,
    workspaceRootPath: string,
    slug: string,
    mode: ProjectMode,
    requester?: OrchestratorRequester,
    replaceMissing = false,
  ): Promise<ProjectConfig> {
    // Read again inside the run: the config may have changed while this call waited
    const project = loadProject(workspaceRootPath, slug)
    if (!project) throw new OrchestrationError(`Project not found: ${slug}`)
    const config = project.config

    if (mode === 'standard') {
      // The orchestrator id stays, so entering orchestration again resumes the same chat
      if ((config.mode ?? 'standard') === 'standard') return config
      return updateProject(workspaceRootPath, slug, { mode: 'standard' })
    }

    if (config.archivedAt) {
      throw new OrchestrationError(`Project "${config.name}" is archived. Restore it before turning on orchestration.`)
    }
    if (requester?.isPrivate) {
      throw new OrchestrationError('A private session can\'t start an orchestration project: the project would carry private context. Ask from a normal session.')
    }

    if (isUsableOrchestrator(this.host, config, workspaceId)) {
      // Entering again restores the fixed identity (a name given while the project was standard is a normal name)
      syncOrchestratorName(this.host, { ...config, mode: 'orchestration' }, workspaceId)
      // Already this project's orchestrator in orchestration mode: nothing else to write
      if (isOrchestratorSession(config, config.orchestratorSessionId)) return config
      return updateProject(workspaceRootPath, slug, { mode: 'orchestration' })
    }

    // A named orchestrator that is not among the loaded sessions at all is not an archived, private
    // or foreign one (those are replaced on purpose): its transcript could not be loaded, for
    // instance after a crash. Starting a new orchestrator would orphan its delegations and bury the
    // old chat, so only an explicit request does that.
    if (config.orchestratorSessionId && !this.host.getSession(config.orchestratorSessionId)) {
      if (!replaceMissing) {
        console.warn(`[orchestration] Project "${config.slug}": orchestrator session ${config.orchestratorSessionId} could not be loaded; not starting a new one`)
        throw new OrchestrationError(
          `The orchestrator chat for project "${config.name}" (id ${config.orchestratorSessionId}) could not be loaded. Its files may be damaged. Start a new orchestrator explicitly to replace it.`,
        )
      }
      console.warn(`[orchestration] Project "${config.slug}": replacing the orchestrator session ${config.orchestratorSessionId}, which could not be loaded, as the user asked`)
    }

    const created = await this.host.createSession(workspaceId, {
      name: orchestratorSessionName(config.name),
      projectId: config.id,
      // The team tools are not in the coding profile, and a coding default must not leak in
      codingMode: false,
      ...(requester ? {
        permissionMode: requester.permissionMode,
        ...(requester.llmConnection ? { llmConnection: requester.llmConnection } : {}),
        ...(requester.model ? { model: requester.model } : {}),
        ...(requester.thinkingLevel ? { thinkingLevel: requester.thinkingLevel } : {}),
      } : {}),
    })
    return updateProject(workspaceRootPath, slug, { mode: 'orchestration', orchestratorSessionId: created.id })
  }
}

/** Delegations of the project's sessions that are still working. */
export function runningDelegationsInProject(
  sessions: Iterable<OrchestrationSessionLike>,
  workspaceId: string,
  projectId: string,
): string[] {
  const ids: string[] = []
  for (const s of sessions) {
    if (s.workspaceId === workspaceId && s.projectId === projectId && s.delegation?.status === 'running') ids.push(s.id)
  }
  return ids
}

/** Message for `projects:delete` when delegations are still running. */
export function deleteBlockedByDelegationsMessage(projectName: string, running: string[]): string {
  return `Project "${projectName}" has ${running.length} running delegation${running.length === 1 ? '' : 's'} (${running.slice(0, 5).join(', ')}${running.length > 5 ? ', …' : ''}). Stop them or wait until they finish, then delete the project.`
}

/**
 * Unread rule (design §4), mirroring the renderer's `countsAsProjectUnread`: in an orchestration
 * project any session whose parent is in the same project is background work and does not count;
 * its report wakes the orchestrator, which does. `delegation` is deliberately not required: a
 * session the orchestrator spawned with `spawn_session` has a parent but no delegation.
 * Sessions with no parent, orphans (parent in another project or gone) and everything in standard
 * projects still count. `orchestrationProjectIds` are the ids of the workspace's projects in
 * orchestration mode.
 */
export function isBackgroundProjectChild(
  session: OrchestrationSessionLike,
  getSession: (id: string) => OrchestrationSessionLike | undefined,
  orchestrationProjectIds: ReadonlySet<string>,
): boolean {
  if (!session.projectId || !session.parentSessionId) return false
  if (!orchestrationProjectIds.has(session.projectId)) return false
  return getSession(session.parentSessionId)?.projectId === session.projectId
}

/** Ids of a workspace's projects in orchestration mode. Unreadable projects count as standard. */
export function orchestrationProjectIds(workspaceRootPath: string): Set<string> {
  try {
    return new Set(loadWorkspaceProjects(workspaceRootPath).filter(p => p.config.mode === 'orchestration').map(p => p.config.id))
  } catch {
    return new Set()
  }
}
