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
import { normalizeThinkingLevel } from '@craft-agent/shared/agent/thinking-levels'

/** The session fields orchestration looks at. */
export interface OrchestrationSessionLike {
  id: string
  name?: string
  /** Last title the app derived (runtime only, not stored: unknown for a session loaded from disk). */
  autoTitle?: string
  workspaceId: string
  projectId?: string | null
  parentSessionId?: string
  recoveredFrom?: { sessionId: string }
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
  recoveredFrom?: { sessionId: string }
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
    recoveredFrom: m.recoveredFrom,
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
  /** What replacing an orchestrator needs from the session store (`replaceOrchestrator`). Absent in hosts that don't support it. */
  adoption?: {
    verifyReceipt(root: string, originalId: string, targetId: string): Promise<boolean>
    privacyGuard(workspaceId: string, root: string, originalId: string, targetId: string): () => boolean
    busyReason(sessionId: string): string | null
    setProjectId(sessionId: string, projectId: string | undefined): Promise<void>
    setReplacing(sessionId: string, on: boolean): void
  }
  replacement?: OrchestratorReplacementHost
}

/** The settings an orchestrator was created with, which a replacement can inherit. */
export interface OrchestratorSettings {
  permissionMode?: PermissionMode
  llmConnection?: string
  model?: string
  thinkingLevel?: CreateSessionOptions['thinkingLevel']
}

export interface OrchestratorReplacementHost {
  /** Every session of the store (the running-delegation checks look at all of them). */
  listSessions(): Iterable<OrchestrationSessionLike>
  /** The old orchestrator's own settings, to inherit. */
  settingsOf(sessionId: string): OrchestratorSettings
  /**
   * Check a user's choice before anything is changed: the connection exists, the model is one it
   * offers, the thinking level is known. `llmConnection` is the connection the model is for (the
   * inherited one when the user chose none). Throws `OrchestrationError` with a message for the user.
   */
  validateChoice(workspaceId: string, choice: { llmConnection?: string; model?: unknown; thinkingLevel?: unknown }): void
  /** Why the session can't be replaced right now (a turn running or queued, delegations running), or null. */
  busyReason(sessionId: string): string | null
  archiveSession(sessionId: string): Promise<void>
  unarchiveSession(sessionId: string): Promise<void>
  /**
   * The old orchestrator is replaced and the project points at `newId`: sessions that reported to it
   * (idle leads, helpers, anything it started) report to the new one, and reports it still held go along.
   * Returns the ids moved.
   */
  adoptChildren(workspaceId: string, oldId: string, newId: string, projectId: string): Promise<string[]>
  /** Put the handoff note into the new chat without starting a turn (see `orchestrator-handoff.ts`). */
  recordHandoff(oldId: string, newId: string, projectName: string): Promise<boolean>
  messagingPlatforms?(workspaceId: string, oldId: string): string[]
  moveMessagingBindings?(workspaceId: string, oldId: string, newId: string | null): { unmovedPlatforms: string[] } | Promise<{ unmovedPlatforms: string[] }>
  /**
   * While `on`, the old orchestrator takes no new turn (a message from the app or a messaging channel is
   * refused) and reports to it are held instead of waking it, so nothing can start work the switch would miss.
   */
  setReplacing(sessionId: string, on: boolean): void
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

/** What a user asks for when replacing an orchestrator (`projects:replaceOrchestrator`). */
export interface ReplaceOrchestratorChoice {
  /** Set: Switch provider (that connection; the model is only inherited when it is the same connection). Absent: Start fresh on the previous connection. */
  llmConnection?: string
  model?: string
  thinkingLevel?: unknown
  handoff?: boolean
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

    return this.exclusive(key, mode, runKey, () => this.applyMode(workspaceId, workspaceRootPath, project.config.slug, mode, requester, replaceMissing), config => {
      // The mode is saved: the orchestrator's role (and what the UI offers it) may have changed
      if (config.orchestratorSessionId) this.host.orchestratorRoleChanged?.(config.orchestratorSessionId)
    })
  }

  /**
   * Run one change of a project at a time. A call with the same mode and key as the one in flight
   * shares its run (a double click); any other waits for it and then runs on what it left.
   */
  private async exclusive(
    key: string,
    mode: ProjectMode,
    runKey: string,
    run: () => Promise<ProjectConfig>,
    saved: (config: ProjectConfig) => void,
  ): Promise<ProjectConfig> {
    for (;;) {
      const running = this.pending.get(key)
      if (!running) break
      if (running.mode === mode && running.requester === runKey) return running.promise
      await running.promise.catch(() => undefined)
    }

    const promise = run()
    this.pending.set(key, { mode, requester: runKey, promise })
    try {
      const config = await promise
      saved(config)
      return config
    } finally {
      if (this.pending.get(key)?.promise === promise) this.pending.delete(key)
    }
  }

  /**
   * Move a project's orchestrator to a new chat in one step (#192): "Switch provider…" (a connection
   * is chosen) and "Start fresh orchestrator" (none: the previous connection, model and thinking
   * level carry over). User action only (the RPC); agent tools can't reach it. Serialized with
   * `setMode` per project, and identical concurrent calls share one run, so a double click replaces
   * the orchestrator once.
   *
   * Refused, with nothing changed, unless the project exists, isn't archived, is in orchestration mode
   * with a loadable, usable orchestrator that is idle, no delegation of the project is running (their
   * reports would go to an archived chat), and the choice is valid. Then the old orchestrator is
   * archived (it stays readable), the new one is created like `applyMode` does, the project is pointed
   * at it and the sessions that reported to the old one now report to the new one. If creating fails
   * the old orchestrator is restored.
   */
  async replaceOrchestrator(
    workspaceId: string,
    workspaceRootPath: string,
    projectIdOrSlug: string,
    choice: ReplaceOrchestratorChoice = {},
  ): Promise<import('@craft-agent/shared/projects').ReplaceOrchestratorResult> {
    const project = findProject(workspaceRootPath, projectIdOrSlug)
    if (!project) throw new OrchestrationError(`Project not found: ${projectIdOrSlug}`)
    const key = `${workspaceRootPath}\n${project.config.id}`
    const runKey = `replace\n${JSON.stringify([choice.llmConnection ?? null, choice.model ?? null, choice.thinkingLevel ?? null, choice.handoff === true])}`
    return this.exclusive(key, 'orchestration', runKey, () => this.applyReplace(workspaceId, workspaceRootPath, project.config.slug, choice), config => {
      if (config.orchestratorSessionId) this.host.orchestratorRoleChanged?.(config.orchestratorSessionId)
    })
  }

  /** The project pointer is the commit point. After a crash during staging, retry accepts the staged chat. */
  async adoptRecoveredOrchestrator(workspaceId: string, root: string, projectIdOrSlug: string, expectedOriginalId: string, targetId: string): Promise<ProjectConfig> {
    const project = findProject(root, projectIdOrSlug)
    if (!project) throw new OrchestrationError('Project not found.')
    const key = `${root}\n${project.config.id}`
    const runKey = `adopt\n${JSON.stringify([expectedOriginalId, targetId])}`
    return this.exclusive(key, 'orchestration', runKey, async () => {
      const host = this.host.adoption
      if (!host) throw new OrchestrationError('Recovery adoption is not supported here.')
      const validate = () => {
        const current = loadProject(root, project.config.slug)?.config
        const target = this.host.getSession(targetId)
        if (!current || current.id !== project.config.id || current.archivedAt || current.mode !== 'orchestration' || current.orchestratorSessionId !== expectedOriginalId || this.host.getSession(expectedOriginalId)) throw new OrchestrationError('The project or missing orchestrator has changed.')
        if (!target || target.id === expectedOriginalId || target.workspaceId !== workspaceId || target.recoveredFrom?.sessionId !== expectedOriginalId || target.isPrivate || target.isArchived || target.hidden || target.parentSessionId || target.delegation || (target.projectId && target.projectId !== current.id)) throw new OrchestrationError('The recovered chat is not eligible for adoption.')
        const busy = host.busyReason(targetId)
        if (busy) throw new OrchestrationError(busy)
        return { current, target }
      }
      const privacyGuard = host.privacyGuard(workspaceId, root, expectedOriginalId, targetId)
      if (!await host.verifyReceipt(root, expectedOriginalId, targetId) || !privacyGuard()) throw new OrchestrationError('The recovered chat is not eligible for adoption.')
      const { current, target } = validate()
      const staged = target.projectId === current.id
      host.setReplacing(targetId, true)
      try {
        if (!staged) await host.setProjectId(targetId, current.id)
        try {
          if (!await host.verifyReceipt(root, expectedOriginalId, targetId) || !privacyGuard()) throw new OrchestrationError('The recovered chat is not eligible for adoption.')
          const checked = validate()
          if (checked.target.projectId !== checked.current.id) throw new OrchestrationError('The recovered chat changed during adoption.')
          return updateProject(root, project.config.slug, { orchestratorSessionId: targetId })
        } catch (error) {
          if (!staged && this.host.getSession(targetId)?.projectId === current.id) {
            try { await host.setProjectId(targetId, undefined) } catch (rollbackError) { console.warn('[orchestration] Could not restore recovered chat project:', rollbackError) }
          }
          throw error
        }
      } finally { host.setReplacing(targetId, false) }
    }, config => { if (config.orchestratorSessionId) this.host.orchestratorRoleChanged?.(config.orchestratorSessionId) })
  }

  private async applyReplace(
    workspaceId: string,
    workspaceRootPath: string,
    slug: string,
    choice: ReplaceOrchestratorChoice,
  ): Promise<ProjectConfig> {
    const replacement = this.host.replacement
    if (!replacement) throw new OrchestrationError('Replacing the orchestrator is not supported here.')
    // Read again inside the run: the config may have changed while this call waited
    const project = loadProject(workspaceRootPath, slug)
    if (!project) throw new OrchestrationError(`Project not found: ${slug}`)
    const config = project.config
    if (config.archivedAt) {
      throw new OrchestrationError(`Project "${config.name}" is archived. Restore it before switching its orchestrator.`)
    }
    if (config.mode !== 'orchestration' || !config.orchestratorSessionId) {
      throw new OrchestrationError(`Project "${config.name}" is not in orchestration mode. Turn orchestration on first.`)
    }
    const oldId = config.orchestratorSessionId
    if (!this.host.getSession(oldId)) {
      throw new OrchestrationError(
        `The orchestrator chat for project "${config.name}" (id ${oldId}) could not be loaded. Its files may be damaged. Start a new orchestrator from the project menu to replace it.`,
      )
    }
    if (!isUsableOrchestrator(this.host, config, workspaceId)) {
      throw new OrchestrationError(`The orchestrator chat of project "${config.name}" is archived or is not this project's main chat. Turn orchestration off and on again to start a new one.`)
    }

    // From here the chat takes no new turn until the switch is done or undone (checked once more after archiving)
    replacement.setReplacing(oldId, true)
    try {
      return await this.replaceChecked(replacement, workspaceId, workspaceRootPath, slug, config, choice)
    } finally {
      replacement.setReplacing(oldId, false)
    }
  }

  private async replaceChecked(
    replacement: OrchestratorReplacementHost,
    workspaceId: string,
    workspaceRootPath: string,
    slug: string,
    config: ProjectConfig,
    choice: ReplaceOrchestratorChoice,
  ): Promise<ProjectConfig> {
    const oldId = config.orchestratorSessionId!
    // Nothing may be reporting to the chat that is about to be archived
    const running = runningDelegationsInProject(replacement.listSessions(), workspaceId, config.id)
    if (running.length > 0) {
      throw new OrchestrationError(replaceBlockedByDelegationsMessage(config.name, running))
    }
    const busy = replacement.busyReason(oldId)
    if (busy) throw new OrchestrationError(busy)

    // Switch: the chosen connection, and a model only if it is for that connection. Start fresh:
    // everything the previous orchestrator ran with. Untrusted input is checked before anything changes.
    const previous = replacement.settingsOf(oldId)
    const switching = choice.llmConnection !== undefined
    const sameConnection = !switching || choice.llmConnection === previous.llmConnection
    const llmConnection = switching ? choice.llmConnection : previous.llmConnection
    const model = choice.model !== undefined ? choice.model : sameConnection ? previous.model : undefined
    const thinkingLevel = choice.thinkingLevel !== undefined ? choice.thinkingLevel : previous.thinkingLevel
    replacement.validateChoice(workspaceId, {
      llmConnection,
      // A connection or model that was only inherited is not the user's input: only the connection must still exist
      model: choice.model,
      thinkingLevel: choice.thinkingLevel,
    })

    await replacement.archiveSession(oldId)
    const restoreOld = async () => {
      try {
        await replacement.unarchiveSession(oldId)
      } catch (error) {
        console.warn(`[orchestration] Project "${config.slug}": could not restore the orchestrator ${oldId} after a failed switch:`, error)
      }
    }
    // A message could have reached the old chat while it was being archived
    const busyNow = replacement.busyReason(oldId)
    if (busyNow) {
      await restoreOld()
      throw new OrchestrationError(busyNow)
    }

    let created: { id: string }
    try {
      created = await this.host.createSession(workspaceId, {
        name: orchestratorSessionName(config.name),
        projectId: config.id,
        codingMode: false,
        ...(previous.permissionMode ? { permissionMode: previous.permissionMode } : {}),
        ...(llmConnection ? { llmConnection } : {}),
        ...(typeof model === 'string' && model ? { model } : {}),
        ...(normalizeThinkingLevel(thinkingLevel) ? { thinkingLevel: normalizeThinkingLevel(thinkingLevel) } : {}),
      })
    } catch (error) {
      await restoreOld()
      throw error
    }

    let updated: ProjectConfig
    try {
      updated = updateProject(workspaceRootPath, slug, { orchestratorSessionId: created.id })
    } catch (error) {
      // The project still names the old chat: keep it, and put the unused new one away
      await restoreOld()
      await replacement.archiveSession(created.id).catch(() => undefined)
      throw error
    }
    // The old chat is no longer the orchestrator: its role-dependent capabilities (Branch) change too
    this.host.orchestratorRoleChanged?.(oldId)

    // Past this point the switch is done: what follows is best effort and never undoes it
    let unmovedMessagingPlatforms: string[] = []
    let previousPlatforms: string[] = []
    try {
      previousPlatforms = replacement.messagingPlatforms?.(workspaceId, oldId) ?? []
      unmovedMessagingPlatforms = (await replacement.moveMessagingBindings?.(workspaceId, oldId, created.id))?.unmovedPlatforms ?? []
    } catch {
      console.warn('[orchestration] Could not move messaging bindings')
      unmovedMessagingPlatforms = previousPlatforms
      try {
        const cleanup = await replacement.moveMessagingBindings?.(workspaceId, oldId, null)
        unmovedMessagingPlatforms.push(...(cleanup?.unmovedPlatforms ?? []))
      } catch {
        console.warn('[orchestration] Could not remove old messaging bindings')
      }
    }
    try {
      await replacement.adoptChildren(workspaceId, oldId, created.id, config.id)
    } catch (error) {
      console.warn(`[orchestration] Project "${config.slug}": could not move the sessions that reported to ${oldId}:`, error)
    }
    if (choice.handoff === true) {
      try {
        await replacement.recordHandoff(oldId, created.id, config.name)
      } catch (error) {
        console.warn(`[orchestration] Project "${config.slug}": could not write the handoff note:`, error)
      }
    }
    const platforms = [...new Set(unmovedMessagingPlatforms)]
    const result: import('@craft-agent/shared/projects').ReplaceOrchestratorResult = platforms.length
      ? { ...updated, unmovedMessagingPlatforms: platforms }
      : updated
    return result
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

/** Message for `projects:replaceOrchestrator` when delegations are still running. */
export function replaceBlockedByDelegationsMessage(projectName: string, running: string[]): string {
  return `Project "${projectName}" has ${running.length} running delegation${running.length === 1 ? '' : 's'} (${running.slice(0, 5).join(', ')}${running.length > 5 ? ', …' : ''}). Their reports would go to the chat being replaced: stop them or wait until they finish, then switch the orchestrator.`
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
