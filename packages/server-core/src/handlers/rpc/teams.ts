import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { getWorkspaceByNameOrId } from '@craft-agent/shared/config'
import { PERMISSION_MODE_ORDER } from '@craft-agent/shared/agent/modes'
import type {
  AgentTeam, AgentTeamUpdate, MemberWorkersInfo, TeamProfileUpdate, TeamSetupInfo, TeamWorker, TeamWorkersInfo, TeamWorkerUserUpdate,
  TeamMessageInfo, TeamMutationResult, WorkerTierCheck,
} from '@craft-agent/shared/teams'
import type { RequestContext, RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { recordTeamsPush } from '../../sessions/teams-broadcast'

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.teams.LIST,
  RPC_CHANNELS.teams.SETUP_INFO,
  RPC_CHANNELS.teams.SAVE_TEAM,
  RPC_CHANNELS.teams.DELETE_TEAM,
  RPC_CHANNELS.teams.ADD_PROFILE,
  RPC_CHANNELS.teams.SAVE_PROFILE,
  RPC_CHANNELS.teams.DELETE_PROFILE,
  RPC_CHANNELS.teams.LIST_WORKERS,
  RPC_CHANNELS.teams.SAVE_WORKER,
  RPC_CHANNELS.teams.DELETE_WORKER,
  RPC_CHANNELS.teams.PRUNE_WORKERS,
] as const

type MutationResult = TeamMutationResult
type FailedWorkerMutation = TeamMutationResult & { success: false; error: string }

function workerFailure(error: string, errorCode: string, errorParams?: TeamMessageInfo['params']): FailedWorkerMutation {
  return { success: false, error, errorCode, ...(errorParams ? { errorParams } : {}) }
}

/** Worker storage, tiers and connections the worker RPCs use; tests pass fakes. */
export interface TeamsWorkersApi {
  loadTeam(root: string, teamSlug: string): AgentTeam | null
  listTeamWorkers(root: string, teamSlug: string): { byMember: Record<string, TeamWorker[]>; issues: string[]; issueCodes?: Array<TeamMessageInfo | null> }
  readWorkerStats(root: string, teamSlug: string, memberId: string): { stats: Record<string, import('@craft-agent/shared/teams').WorkerStats>; corrupt: boolean }
  updateWorker(
    root: string, teamSlug: string, memberId: string, workerId: string, revision: string,
    patch: import('@craft-agent/shared/teams').WorkerPatch, change: { by: 'owner' | 'user'; note: string },
  ): TeamWorker
  deleteWorker(root: string, teamSlug: string, memberId: string, workerId: string): void
  /** The tier rule for a member's configured model under the team's workers config. */
  checkTier(root: string, team: AgentTeam, member: { connection?: string; model?: string }): WorkerTierCheck
}

async function defaultWorkersApi(): Promise<TeamsWorkersApi> {
  const teams = await import('@craft-agent/shared/teams')
  const { getLlmConnections, getDefaultLlmConnection } = await import('@craft-agent/shared/config')
  return {
    loadTeam: teams.loadTeam,
    listTeamWorkers: teams.listTeamWorkers,
    readWorkerStats: teams.readWorkerStats,
    updateWorker: teams.updateWorker,
    deleteWorker: teams.deleteWorker,
    checkTier: (root, team, member) => {
      const connections = getLlmConnections()
      return teams.resolveWorkerModel({
        config: team.workers ?? teams.WORKERS_DEFAULTS,
        member,
        connections,
        defaultConnection: teams.getEffectiveDefaultConnection(root, connections, getDefaultLlmConnection()),
      })
    },
  }
}

const USER_UPDATE_KEYS = ['name', 'scope', 'instructions', 'permissionMode', 'sources', 'returns', 'status'] as const
const WORKER_ID = /^[a-z0-9][a-z0-9-]{0,63}$/

/**
 * What a user may change from settings: only the known fields, bounded. Anything else a client
 * sends (owner, id, createdAt, changes, revision, path) is dropped, never applied.
 */
export function sanitizeWorkerUserUpdate(raw: unknown, limits: { name: number; scope: number; instructions: number }): { patch: TeamWorkerUserUpdate; error?: undefined } | { error: string; patch?: undefined } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'Update is required' }
  const input = raw as Record<string, unknown>
  const patch: TeamWorkerUserUpdate = {}
  const text = (key: 'name' | 'scope' | 'instructions'): string | undefined => {
    const value = input[key]
    if (value === undefined) return undefined
    if (typeof value !== 'string') throw new Error(`${key} must be text`)
    const trimmed = value.trim()
    if (!trimmed) throw new Error(`${key} can't be empty`)
    if (trimmed.length > limits[key]) throw new Error(`${key} is too long (${trimmed.length} characters; the limit is ${limits[key]})`)
    return trimmed
  }
  try {
    for (const key of ['name', 'scope', 'instructions'] as const) {
      const value = text(key)
      if (value !== undefined) patch[key] = value
    }
    if (input.permissionMode !== undefined) {
      if (typeof input.permissionMode !== 'string' || !(PERMISSION_MODE_ORDER as readonly string[]).includes(input.permissionMode)) {
        throw new Error(`permissionMode must be one of: ${PERMISSION_MODE_ORDER.join(', ')}`)
      }
      patch.permissionMode = input.permissionMode as TeamWorker['permissionMode']
    }
    if (input.sources !== undefined) {
      if (!Array.isArray(input.sources) || input.sources.some(v => typeof v !== 'string')) throw new Error('sources must be a list of source slugs')
      patch.sources = [...new Set((input.sources as string[]).map(v => v.trim()).filter(Boolean))]
    }
    if (input.returns !== undefined) {
      if (input.returns !== 'data' && input.returns !== 'diff' && input.returns !== 'pass_fail') throw new Error('returns must be data, diff or pass_fail')
      patch.returns = input.returns
    }
    if (input.status !== undefined) {
      if (input.status !== 'active' && input.status !== 'archived') throw new Error('status must be active or archived')
      patch.status = input.status
    }
  } catch (error) {
    return { error: (error as Error).message }
  }
  if (Object.keys(patch).length === 0) return { error: 'Nothing to change' }
  return { patch }
}

/** The change-log note for a settings edit: which fields changed (archive and restore named). */
export function describeWorkerUserChange(patch: TeamWorkerUserUpdate): string {
  const parts: string[] = []
  if (patch.status === 'archived') parts.push('archived in settings')
  if (patch.status === 'active') parts.push('restored in settings')
  const fields = Object.keys(patch).filter(k => k !== 'status')
  if (fields.length) parts.push(`edited in settings: ${fields.join(', ')}`)
  return parts.join('; ').slice(0, 200)
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && WORKER_ID.test(value)
}

export function registerTeamsHandlers(
  server: RpcServer,
  deps: HandlerDeps,
  /** Workspace lookup (tests pass their own instead of reading the config). */
  resolveWorkspace: (workspaceId: string) => { id: string; rootPath: string } | null = getWorkspaceByNameOrId,
  /** Worker storage and tier rule (tests pass fakes). */
  workersApiOverride?: Partial<TeamsWorkersApi>,
): void {
  const log = deps.platform.logger

  /**
   * The workspace a request acts on: the one the client is bound to (`ctx.workspaceId`), else the
   * one it named. A client bound to one workspace can't read or change another workspace's teams
   * by naming it in the arguments (#39); null = unknown workspace or a mismatch.
   */
  function scoped(ctx: RequestContext, requested: string | undefined): { id: string; rootPath: string } | null {
    const named = typeof requested === 'string' && requested ? resolveWorkspace(requested) : null
    if (!ctx.workspaceId) return named
    const bound = resolveWorkspace(ctx.workspaceId)
    if (!bound) return null
    if (requested !== undefined && requested !== null && requested !== '' && (!named || named.id !== bound.id)) {
      log?.warn(`TEAMS: refused a request for workspace "${String(requested)}" from a client bound to "${bound.id}"`)
      return null
    }
    return bound
  }

  /** Push the fresh team list to every client of the workspace (payload: workspaceId, teams). */
  async function pushTeamsChanged(workspaceId: string, rootPath: string): Promise<void> {
    try {
      const { loadTeamsCached, invalidateTeamsCache } = await import('@craft-agent/shared/teams')
      // A write just happened: drop what was cached (the signature check would catch it too)
      invalidateTeamsCache(rootPath)
      const teams: AgentTeam[] = loadTeamsCached(rootPath)
      // teams.CHANGED isn't in BroadcastEventMap yet, so use the untyped push.
      server.push(RPC_CHANNELS.teams.CHANGED, { to: 'workspace', workspaceId }, workspaceId, teams)
      // The ConfigWatcher will see this write too: its push is skipped when it adds nothing
      recordTeamsPush(workspaceId, teams)
    } catch (error) {
      log?.error(`TEAMS_CHANGED: failed to broadcast for ${workspaceId}: ${(error as Error).message}`)
    }
  }

  /** Run a mutation; expected failures come back as { success: false, error }. */
  async function mutate(
    tag: string,
    ctx: RequestContext,
    workspaceId: string,
    fn: (rootPath: string, teams: typeof import('@craft-agent/shared/teams')) => void,
  ): Promise<MutationResult> {
    const workspace = scoped(ctx, workspaceId)
    if (!workspace) return { success: false, error: `Workspace not found: ${workspaceId}` }
    const teams = await import('@craft-agent/shared/teams')
    try {
      fn(workspace.rootPath, teams)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log?.warn(`${tag}: ${message}`)
      // The code lets the client translate the message; the English text stays as the fallback
      const info = teams.teamErrorInfo(error)
      return { success: false, error: message, ...(info ? { errorCode: info.code, ...(info.params ? { errorParams: info.params } : {}) } : {}) }
    }
    await pushTeamsChanged(workspace.id, workspace.rootPath)
    return { success: true }
  }

  server.handle(RPC_CHANNELS.teams.LIST, async (ctx, workspaceId: string): Promise<AgentTeam[]> => {
    const workspace = scoped(ctx, workspaceId)
    if (!workspace) {
      log?.error(`TEAMS_LIST: Workspace not found: ${workspaceId}`)
      return []
    }
    const { loadTeams } = await import('@craft-agent/shared/teams')
    return loadTeams(workspace.rootPath)
  })

  server.handle(RPC_CHANNELS.teams.SETUP_INFO, async (ctx, workspaceId: string): Promise<TeamSetupInfo> => {
    const workspace = scoped(ctx, workspaceId)
    if (!workspace) {
      log?.error(`TEAMS_SETUP_INFO: Workspace not found: ${workspaceId}`)
      return { connections: [], sources: [], skills: [] }
    }
    const { getTeamSetupInfo } = await import('@craft-agent/shared/teams')
    return getTeamSetupInfo(workspace.rootPath)
  })

  server.handle(RPC_CHANNELS.teams.SAVE_TEAM, async (ctx, workspaceId: string, teamSlug: string, update: AgentTeamUpdate) =>
    mutate('TEAMS_SAVE_TEAM', ctx, workspaceId, (root, t) => t.saveTeam(root, teamSlug, update ?? {})))

  server.handle(RPC_CHANNELS.teams.DELETE_TEAM, async (ctx, workspaceId: string, teamSlug: string) => {
    // Members, read before the team goes: their worker tasks are stopped with it
    const memberIds: string[] = []
    try {
      const workspace = scoped(ctx, workspaceId)
      if (workspace) {
        const { loadTeam } = await import('@craft-agent/shared/teams')
        for (const p of loadTeam(workspace.rootPath, teamSlug)?.profiles ?? []) memberIds.push(p.id)
      }
    } catch { /* the delete itself reports a missing team */ }
    const result = await mutate('TEAMS_DELETE_TEAM', ctx, workspaceId, (root, t) => t.deleteTeam(root, teamSlug))
    // Its sessions still working would otherwise run on, and report, for a team that is gone (#23)
    if (result.success) {
      const workspace = scoped(ctx, workspaceId)
      if (workspace) {
        deps.sessionManager.stopTeamSessions(workspace.id, teamSlug)
        for (const memberId of memberIds) deps.sessionManager.stopWorkerTasks(workspace.id, teamSlug, memberId, undefined, 'its team was deleted')
      }
    }
    return result
  })

  server.handle(
    RPC_CHANNELS.teams.ADD_PROFILE,
    async (
      ctx,
      workspaceId: string,
      teamSlug: string,
      profile: TeamProfileUpdate & { id?: string; name: string; role: string },
    ): Promise<TeamMutationResult & { profileId?: string }> => {
      let profileId: string | undefined
      const result = await mutate('TEAMS_ADD_PROFILE', ctx, workspaceId, (root, t) => {
        if (!profile || typeof profile !== 'object') throw new t.TeamStorageError('Profile is required')
        profileId = t.addProfile(root, teamSlug, profile)
      })
      return result.success ? { success: true, profileId } : result
    },
  )

  server.handle(RPC_CHANNELS.teams.SAVE_PROFILE, async (ctx, workspaceId: string, teamSlug: string, profileId: string, update: TeamProfileUpdate) =>
    mutate('TEAMS_SAVE_PROFILE', ctx, workspaceId, (root, t) => t.saveProfile(root, teamSlug, profileId, update ?? {})))

  server.handle(RPC_CHANNELS.teams.DELETE_PROFILE, async (ctx, workspaceId: string, teamSlug: string, profileId: string) => {
    // The shared deleteProfile archives the member's workers; their running tasks are stopped here
    const result = await mutate('TEAMS_DELETE_PROFILE', ctx, workspaceId, (root, t) => t.deleteProfile(root, teamSlug, profileId))
    if (result.success) {
      const workspace = scoped(ctx, workspaceId)
      if (workspace) deps.sessionManager.stopWorkerTasks(workspace.id, teamSlug, profileId, undefined, 'its owner was removed')
    }
    return result
  })

  // ---- Team workers (docs/design/team-workers.md): the user's side of the member-owned worker files ----

  const workersApi = async (): Promise<TeamsWorkersApi> => ({ ...(await defaultWorkersApi()), ...workersApiOverride })

  /** Settings: every member's workers with stats, running counts and the tier check of its configured model. */
  server.handle(RPC_CHANNELS.teams.LIST_WORKERS, async (ctx, workspaceId: string, teamSlug: string): Promise<TeamWorkersInfo> => {
    const empty = (issue: string, info: TeamMessageInfo): TeamWorkersInfo => ({ teamSlug, members: [], issues: [issue], issueCodes: [info] })
    const workspace = scoped(ctx, workspaceId)
    if (!workspace) return empty(`Workspace not found: ${workspaceId}`, { code: 'workspaceNotFound', params: { id: workspaceId } })
    try {
      const api = await workersApi()
      const team = api.loadTeam(workspace.rootPath, teamSlug)
      if (!team) return empty(`Team not found: ${teamSlug}`, { code: 'teamNotFound', params: { slug: teamSlug } })
      const { byMember, issues, issueCodes } = api.listTeamWorkers(workspace.rootPath, teamSlug)
      const profileIds = team.profiles.filter(p => p.id !== team.lead).map(p => p.id)
      // Folders whose owner has no profile any more are listed too, so the user can prune them
      const memberIds = [...new Set([...profileIds, ...Object.keys(byMember)])]
      const members: MemberWorkersInfo[] = memberIds.map(memberId => {
        const profile = team.profiles.find(p => p.id === memberId)
        const stats = api.readWorkerStats(workspace.rootPath, teamSlug, memberId).stats
        const tier: WorkerTierCheck = profile
          ? api.checkTier(workspace.rootPath, team, { connection: profile.llmConnection, model: profile.model })
          : { ok: false, reason: 'member-tier-unknown', message: 'This member no longer exists.' }
        return {
          memberId,
          tier,
          workers: (byMember[memberId] ?? []).map(w => ({
            ...w,
            ...(stats[w.id] ? { stats: stats[w.id] } : {}),
            running: deps.sessionManager.countRunningWorkerTasks(workspace.id, teamSlug, memberId, w.id),
          })),
        }
      })
      return { teamSlug, ...(team.workers ? { config: team.workers } : {}), members, issues, issueCodes }
    } catch (error) {
      log?.warn(`TEAMS_LIST_WORKERS: ${(error as Error).message}`)
      return empty((error as Error).message, { code: 'workerPathUnreadable', params: { file: 'workers/' } })
    }
  })

  /** Run one worker file change for the user; expected failures come back as { success: false, error }. */
  async function workerMutation<T extends object>(
    tag: string,
    ctx: RequestContext,
    workspaceId: string,
    ids: { teamSlug: string; memberId: string; workerId?: string },
    fn: (root: string, api: TeamsWorkersApi) => T,
  ): Promise<({ success: true } & T) | FailedWorkerMutation> {
    const workspace = scoped(ctx, workspaceId)
    if (!workspace) return workerFailure(`Workspace not found: ${workspaceId}`, 'workspaceNotFound', { id: workspaceId })
    if (!isId(ids.memberId) || (ids.workerId !== undefined && !isId(ids.workerId))) {
      return workerFailure('Invalid worker', 'workerIdInvalid', { id: `${ids.memberId}/${ids.workerId ?? ''}` })
    }
    try {
      const api = await workersApi()
      if (!api.loadTeam(workspace.rootPath, ids.teamSlug)) {
        return workerFailure(`Team not found: ${ids.teamSlug}`, 'teamNotFound', { slug: ids.teamSlug })
      }
      const out = fn(workspace.rootPath, api)
      await pushTeamsChanged(workspace.id, workspace.rootPath)
      return { success: true, ...out }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log?.warn(`${tag}: ${message}`)
      // Whatever half-happened may still have changed a file
      await pushTeamsChanged(workspace.id, workspace.rootPath)
      const { teamErrorInfo } = await import('@craft-agent/shared/teams')
      const info = teamErrorInfo(error)
      return workerFailure(message, info?.code ?? 'workerOperationFailed', info?.params)
    }
  }

  server.handle(
    RPC_CHANNELS.teams.SAVE_WORKER,
    async (
      ctx, workspaceId: string, teamSlug: string, memberId: string, workerId: string, update: TeamWorkerUserUpdate, revision: string,
    ): Promise<TeamMutationResult & { revision?: string }> => {
      const { WORKER_LIMITS } = await import('@craft-agent/shared/teams')
      const clean = sanitizeWorkerUserUpdate(update, WORKER_LIMITS)
      if (clean.error !== undefined) return workerFailure(clean.error, 'workerUpdateInvalid')
      if (typeof revision !== 'string' || !revision) return workerFailure('Revision is required', 'workerChanged', { id: workerId })
      const result = await workerMutation('TEAMS_SAVE_WORKER', ctx, workspaceId, { teamSlug, memberId, workerId }, (root, api) => {
        const saved = api.updateWorker(root, teamSlug, memberId, workerId, revision, clean.patch, { by: 'user', note: describeWorkerUserChange(clean.patch) })
        return { revision: saved.revision }
      })
      if (result.success && clean.patch.status === 'archived') {
        const workspace = scoped(ctx, workspaceId)
        if (workspace) deps.sessionManager.stopWorkerTasks(workspace.id, teamSlug, memberId, workerId, 'the worker was archived')
      }
      return result
    },
  )

  server.handle(
    RPC_CHANNELS.teams.DELETE_WORKER,
    async (ctx, workspaceId: string, teamSlug: string, memberId: string, workerId: string): Promise<TeamMutationResult> => {
      const workspace = scoped(ctx, workspaceId)
      if (!workspace) return workerFailure(`Workspace not found: ${workspaceId}`, 'workspaceNotFound', { id: workspaceId })
      if (!isId(memberId) || !isId(workerId)) return workerFailure('Invalid worker', 'workerIdInvalid', { id: `${memberId}/${workerId}` })
      // Stopped first: a task of a deleted worker would report for a profile that is gone
      deps.sessionManager.stopWorkerTasks(workspace.id, teamSlug, memberId, workerId, 'the worker was deleted')
      return workerMutation('TEAMS_DELETE_WORKER', ctx, workspaceId, { teamSlug, memberId, workerId }, (root, api) => {
        api.deleteWorker(root, teamSlug, memberId, workerId)
        return {}
      })
    },
  )

  server.handle(
    RPC_CHANNELS.teams.PRUNE_WORKERS,
    async (
      ctx, workspaceId: string, teamSlug: string, items: Array<{ memberId: string; workerId: string }>, opts: { delete: boolean },
    ): Promise<TeamMutationResult & { archived: number; deleted: number }> => {
      const fail = (error: string, code: string, params?: TeamMessageInfo['params']) =>
        ({ ...workerFailure(error, code, params), archived: 0, deleted: 0 })
      const workspace = scoped(ctx, workspaceId)
      if (!workspace) return fail(`Workspace not found: ${workspaceId}`, 'workspaceNotFound', { id: workspaceId })
      if (!Array.isArray(items) || items.some(i => !i || !isId(i.memberId) || !isId(i.workerId))) {
        return fail('Invalid worker list', 'workerUpdateInvalid')
      }
      const permanently = opts?.delete === true
      let archived = 0
      let deleted = 0
      const errors: string[] = []
      const failedIds: string[] = []
      let api: TeamsWorkersApi
      let byMember: Record<string, TeamWorker[]>
      try {
        api = await workersApi()
        if (!api.loadTeam(workspace.rootPath, teamSlug)) return fail(`Team not found: ${teamSlug}`, 'teamNotFound', { slug: teamSlug })
        byMember = api.listTeamWorkers(workspace.rootPath, teamSlug).byMember
      } catch (error) {
        return fail((error as Error).message, 'workerOperationFailed')
      }
      for (const { memberId, workerId } of items) {
        try {
          deps.sessionManager.stopWorkerTasks(workspace.id, teamSlug, memberId, workerId, permanently ? 'the worker was deleted' : 'the worker was archived')
          if (permanently) {
            api.deleteWorker(workspace.rootPath, teamSlug, memberId, workerId)
            deleted++
          } else {
            // The revision is read now: the user confirmed this exact list, not a particular file version
            const current = byMember[memberId]?.find(w => w.id === workerId)
            if (!current) throw new Error(`Worker not found: ${memberId}/${workerId}`)
            if (current.status === 'archived') continue
            api.updateWorker(workspace.rootPath, teamSlug, memberId, workerId, current.revision, { status: 'archived' }, { by: 'user', note: 'pruned' })
            archived++
          }
        } catch (error) {
          failedIds.push(`${memberId}/${workerId}`)
          errors.push(`${memberId}/${workerId}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (archived || deleted) await pushTeamsChanged(workspace.id, workspace.rootPath)
      if (errors.length) log?.warn(`TEAMS_PRUNE_WORKERS: ${errors.join('; ')}`)
      return errors.length
        ? { ...workerFailure(errors.slice(0, 3).join('; '), 'workerPruneIncomplete', { ids: failedIds.slice(0, 3).join(', ') }), archived, deleted }
        : { success: true, archived, deleted }
    },
  )
}
