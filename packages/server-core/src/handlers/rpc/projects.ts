import { CodedError, RPC_CHANNELS, isErrorCode } from '@craft-agent/shared/protocol'
import { getWorkspaceByNameOrId } from '@craft-agent/shared/config'
import { pushTyped, type RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { unbindProjectFromAutomations } from './automations'

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.projects.GET,
  RPC_CHANNELS.projects.GET_ONE,
  RPC_CHANNELS.projects.CREATE,
  RPC_CHANNELS.projects.UPDATE,
  RPC_CHANNELS.projects.DELETE,
  RPC_CHANNELS.projects.LIST_ASSETS,
  RPC_CHANNELS.projects.UPLOAD_ASSET,
  RPC_CHANNELS.projects.DELETE_ASSET,
  RPC_CHANNELS.projects.SET_MODE,
  RPC_CHANNELS.projects.REPLACE_ORCHESTRATOR,
  RPC_CHANNELS.projects.ADOPT_RECOVERED_ORCHESTRATOR,
  RPC_CHANNELS.projects.GET_STATE,
  RPC_CHANNELS.projects.GET_LINKS,
  RPC_CHANNELS.projects.SET_LINK,
  RPC_CHANNELS.projects.COORDINATION_GET,
  RPC_CHANNELS.projects.COORDINATION_SETPOLICY,
  RPC_CHANNELS.projects.COORDINATION_START,
  RPC_CHANNELS.projects.COORDINATION_STOP,
  RPC_CHANNELS.projects.COORDINATION_SUBMITREPLY,
  RPC_CHANNELS.projects.COORDINATION_COMPLETE,
  RPC_CHANNELS.projects.COORDINATION_SETTASK,
  RPC_CHANNELS.projects.COORDINATION_DRAFTCONTRACT,
  RPC_CHANNELS.projects.COORDINATION_APPROVECONTRACT,
] as const

export function registerProjectsHandlers(server: RpcServer, deps: HandlerDeps): void {
  const log = deps.platform.logger

  async function broadcastChanged(workspaceId: string, workspaceRootPath: string): Promise<void> {
    const { loadWorkspaceProjects } = await import('@craft-agent/shared/projects')
    const projects = loadWorkspaceProjects(workspaceRootPath)
    pushTyped(server, RPC_CHANNELS.projects.CHANGED, { to: 'workspace', workspaceId }, workspaceId, projects)
  }

  function scopedWorkspace(ctx: import('@craft-agent/server-core/transport').RequestContext, requested: unknown) {
    const current = ctx.workspaceId ?? (ctx.webContentsId != null ? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId) : undefined)
    if (typeof requested !== 'string' || !current || requested !== current) throw new Error('Workspace unavailable')
    const workspace = getWorkspaceByNameOrId(current)
    if (!workspace || workspace.id !== current) throw new Error('Workspace unavailable')
    return workspace
  }

  async function linkErrors<T>(run: () => Promise<T>): Promise<T> {
    try { return await run() } catch (error) {
      const message = error instanceof Error ? error.message : ''
      if (message === 'PROJECT_LINK_BUSY' || message === 'PROJECT_LINK_UNAVAILABLE' || message === 'PROJECT_LINK_INVALID') throw new CodedError(message, message)
      throw error
    }
  }

  // The runtime is the authorization boundary for project identities, links and live state.
  // Do not fall back to caller-supplied identities when it is absent.
  const coordinationOperations = [
    [RPC_CHANNELS.projects.COORDINATION_GET, 'get'],
    [RPC_CHANNELS.projects.COORDINATION_SETPOLICY, 'setPolicy'],
    [RPC_CHANNELS.projects.COORDINATION_START, 'start'],
    [RPC_CHANNELS.projects.COORDINATION_STOP, 'stop'],
    [RPC_CHANNELS.projects.COORDINATION_SUBMITREPLY, 'submitReply'],
    [RPC_CHANNELS.projects.COORDINATION_COMPLETE, 'complete'],
    [RPC_CHANNELS.projects.COORDINATION_SETTASK, 'setTask'],
    [RPC_CHANNELS.projects.COORDINATION_DRAFTCONTRACT, 'draftContract'],
    [RPC_CHANNELS.projects.COORDINATION_APPROVECONTRACT, 'approveContract'],
  ] as const
  for (const [channel, operation] of coordinationOperations) {
    server.handle(channel, async (ctx, workspaceId: string, ...args: unknown[]) => {
      const workspace = scopedWorkspace(ctx, workspaceId)
      const api = deps.sessionManager.coordinationApi
      if (!api) throw new CodedError('COORDINATION_UNAVAILABLE', 'COORDINATION_UNAVAILABLE')
      try {
        const invoke = api[operation] as (workspaceId: string, ...args: unknown[]) => Promise<unknown>
        return await invoke.call(api, workspace.id, ...args)
      } catch (error) {
        const code = error instanceof Error ? error.message : ''
        if (code.startsWith('COORDINATION_') && isErrorCode(code)) throw new CodedError(code, code)
        throw new CodedError('COORDINATION_UNAVAILABLE', 'COORDINATION_UNAVAILABLE')
      }
    })
  }

  server.handle(RPC_CHANNELS.projects.GET_LINKS, async (ctx, workspaceId: string, projectId: string) => {
    const workspace = scopedWorkspace(ctx, workspaceId)
    return linkErrors(() => deps.sessionManager.getProjectLinks(workspace.id, projectId))
  })

  server.handle(RPC_CHANNELS.projects.SET_LINK, async (ctx, workspaceId: string, projectId: string, otherProjectId: string, linked: boolean) => {
    const workspace = scopedWorkspace(ctx, workspaceId)
    const result = await linkErrors(() => deps.sessionManager.setProjectLink(workspace.id, projectId, otherProjectId, linked))
    await broadcastChanged(workspace.id, workspace.rootPath)
    return result
  })

  server.handle(RPC_CHANNELS.projects.ADOPT_RECOVERED_ORCHESTRATOR, async (ctx, projectSlug: string, expectedOriginalId: string, targetId: string) => {
    const workspaceId = ctx.workspaceId ?? (ctx.webContentsId != null ? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId) : undefined)
    if (!workspaceId) throw new Error('Workspace unavailable')
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) throw new Error('Workspace unavailable')
    if (![projectSlug, expectedOriginalId, targetId].every(value => typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\u0000-\u001f\u007f]/.test(value))) throw new Error('Invalid adoption request')
    const updated = await deps.sessionManager.adoptRecoveredProjectOrchestrator(workspace.id, projectSlug, expectedOriginalId, targetId)
    await broadcastChanged(workspace.id, workspace.rootPath)
    return updated
  })

  // List all projects for a workspace
  server.handle(RPC_CHANNELS.projects.GET, async (_ctx, workspaceId: string) => {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) {
      log.error(`PROJECTS_GET: Workspace not found: ${workspaceId}`)
      return []
    }
    const { loadWorkspaceProjects } = await import('@craft-agent/shared/projects')
    return loadWorkspaceProjects(workspace.rootPath)
  })

  // Get one project (by id or slug)
  server.handle(RPC_CHANNELS.projects.GET_ONE, async (_ctx, workspaceId: string, projectIdOrSlug: string) => {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) return null
    const { loadProject, loadProjectById } = await import('@craft-agent/shared/projects')
    return loadProject(workspace.rootPath, projectIdOrSlug)
      ?? loadProjectById(workspace.rootPath, projectIdOrSlug)
  })

  // Create a new project
  server.handle(RPC_CHANNELS.projects.CREATE, async (_ctx, workspaceId: string, input: import('@craft-agent/shared/projects').CreateProjectInput) => {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`)
    const { createProject } = await import('@craft-agent/shared/projects')
    const project = createProject(workspace.rootPath, {
      name: input.name?.trim() || 'New Project',
      description: input.description,
      workingDirectory: input.workingDirectory,
      details: input.details,
      colorTheme: input.colorTheme,
      color: input.color,
    })
    await broadcastChanged(workspaceId, workspace.rootPath)
    log.info(`Created project: ${project.slug}`)
    return project
  })

  // Update project (partial patch). Slug stays stable.
  server.handle(RPC_CHANNELS.projects.UPDATE, async (
    _ctx,
    workspaceId: string,
    projectSlug: string,
    patch: Partial<Omit<import('@craft-agent/shared/projects').ProjectConfig, 'id' | 'slug' | 'createdAt'>>,
  ) => {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`)
    const { updateProject, loadProject, validateProjectPatch } = await import('@craft-agent/shared/projects')
    // loadProject refuses a project folder that is a symlink or outside projects/, so config.json is never written through one
    const existing = loadProject(workspace.rootPath, projectSlug)?.config
    if (!existing) throw new Error(`Project not found: ${projectSlug}`)
    // Mode and orchestrator are server-owned (see projects:setMode); the rest is checked here
    const updated = updateProject(workspace.rootPath, projectSlug, validateProjectPatch(patch, existing))
    // A rename carries over to the orchestrator's fixed name ("<Project> · Orchestrator")
    if (updated.name !== existing.name) deps.sessionManager.syncOrchestratorNames(workspace.id, { projectId: existing.id, previousName: existing.name })
    await broadcastChanged(workspaceId, workspace.rootPath)
    return updated
  })

  // The project's STATE.md ledger, read-only. The folder comes from the project config (by id or slug),
  // never from the caller, and readProjectState refuses symlinks and oversized files.
  server.handle(RPC_CHANNELS.projects.GET_STATE, async (_ctx, workspaceId: string, projectIdOrSlug: string): Promise<{ markdown: string | null }> => {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) return { markdown: null }
    const { loadProject, loadProjectById, readProjectState } = await import('@craft-agent/shared/projects')
    if (typeof projectIdOrSlug !== 'string') return { markdown: null }
    const project = loadProject(workspace.rootPath, projectIdOrSlug) ?? loadProjectById(workspace.rootPath, projectIdOrSlug)
    if (!project) return { markdown: null }
    return { markdown: readProjectState(project.folderPath).state }
  })

  // Switch a project between standard and orchestration mode. Entering orchestration makes sure the
  // orchestrator session exists (workspace defaults: this is a user action). A project whose orchestrator
  // chat can't be loaded is not given a new one unless `opts.replaceMissingOrchestrator` is true.
  server.handle(RPC_CHANNELS.projects.SET_MODE, async (
    _ctx,
    workspaceId: string,
    projectSlug: string,
    mode: import('@craft-agent/shared/projects').ProjectMode,
    opts?: { replaceMissingOrchestrator?: boolean },
  ) => {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`)
    // Untrusted input: only a literal `true` counts
    const replaceMissingOrchestrator = opts?.replaceMissingOrchestrator === true
    const updated = await deps.sessionManager.setProjectMode(
      workspace.id,
      projectSlug,
      mode,
      undefined,
      replaceMissingOrchestrator ? { replaceMissingOrchestrator: true } : undefined,
    )
    await broadcastChanged(workspaceId, workspace.rootPath)
    log.info(`Project ${projectSlug} mode → ${updated.mode ?? 'standard'}`)
    return updated
  })

  // Move the project's orchestrator to a new chat: "Switch provider…" (a connection is chosen) or "Start
  // fresh orchestrator" (none: the previous connection, model and thinking level carry over). The old chat is
  // archived. User action only (no agent tool reaches this). Every field is untrusted input.
  server.handle(RPC_CHANNELS.projects.REPLACE_ORCHESTRATOR, async (
    _ctx,
    workspaceId: string,
    projectSlug: string,
    opts?: import('@craft-agent/shared/projects').ReplaceOrchestratorOptions,
  ) => {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`)
    if (typeof projectSlug !== 'string' || !projectSlug) throw new Error('Project not found')
    if (opts !== undefined && opts !== null && (typeof opts !== 'object' || Array.isArray(opts))) throw new Error('Invalid options.')
    const text = (value: unknown, label: string): string | undefined => {
      if (value === undefined || value === null) return undefined
      if (typeof value !== 'string') throw new Error(`Invalid ${label}.`)
      return value
    }
    // Only a literal `true` asks for the handoff note; a thinking level is checked by the server against the known levels
    const updated = await deps.sessionManager.replaceProjectOrchestrator(workspace.id, projectSlug, {
      llmConnection: text(opts?.llmConnection, 'LLM connection'),
      model: text(opts?.model, 'model'),
      thinkingLevel: (opts?.thinkingLevel ?? undefined) as import('@craft-agent/shared/projects').ReplaceOrchestratorOptions['thinkingLevel'],
      handoff: opts?.handoff === true,
    })
    await broadcastChanged(workspaceId, workspace.rootPath)
    log.info(`Project ${projectSlug} orchestrator → ${updated.orchestratorSessionId}`)
    return updated
  })

  // Delete a project; unbinds projectId from any sessions, pages and automations that referenced it.
  server.handle(RPC_CHANNELS.projects.DELETE, async (_ctx, workspaceId: string, projectSlug: string) => {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`)

    const release = deps.sessionManager.beginProjectLinkLifecycle(workspace.id)
    try {
      const { loadProject, deleteProject } = await import('@craft-agent/shared/projects')
      const project = loadProject(workspace.rootPath, projectSlug)
      if (!project) {
        log.warn(`PROJECTS_DELETE: project ${projectSlug} not found`)
        return
      }

      // Unbinding would flood the main list with team sessions and orphan work in progress
      const running = deps.sessionManager.getRunningProjectDelegations?.(workspace.id, project.config.id) ?? []
      if (running.length > 0) {
        const { deleteBlockedByDelegationsMessage } = await import('../../sessions/orchestration')
        throw new Error(deleteBlockedByDelegationsMessage(project.config.name, running))
      }

      const { unbindProjectFromSessions } = await import('@craft-agent/shared/sessions')
      const touched = await unbindProjectFromSessions(workspace.rootPath, project.config.id)
      const { unbindProjectFromPages } = await import('@craft-agent/shared/pages')
      const touchedPages = unbindProjectFromPages(workspace.rootPath, project.config.id)
      const touchedAutomations = await unbindProjectFromAutomations(workspace.rootPath, project.config.id)
      deps.sessionManager.removeProjectLinks(workspace.id, project.config.id)
      deleteProject(workspace.rootPath, projectSlug)
      await broadcastChanged(workspaceId, workspace.rootPath)
      log.info(`Deleted project ${projectSlug} (unbound ${touched} sessions, ${touchedPages} pages, ${touchedAutomations} automations)`)
    } finally { release() }
  })

  // List assets in a project
  server.handle(RPC_CHANNELS.projects.LIST_ASSETS, async (_ctx, workspaceId: string, projectSlug: string) => {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) return []
    const { listProjectAssets } = await import('@craft-agent/shared/projects')
    return listProjectAssets(workspace.rootPath, projectSlug)
  })

  // Upload an asset (base64 / text / sourcePath)
  server.handle(RPC_CHANNELS.projects.UPLOAD_ASSET, async (
    _ctx,
    workspaceId: string,
    projectSlug: string,
    input: import('@craft-agent/shared/projects').UploadProjectAssetInput,
  ) => {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`)
    const { uploadProjectAsset } = await import('@craft-agent/shared/projects')
    const asset = uploadProjectAsset(workspace.rootPath, projectSlug, input)
    await broadcastChanged(workspaceId, workspace.rootPath)
    log.info(`Uploaded asset ${asset.filename} to project ${projectSlug}`)
    return asset
  })

  // Delete an asset by filename
  server.handle(RPC_CHANNELS.projects.DELETE_ASSET, async (
    _ctx,
    workspaceId: string,
    projectSlug: string,
    filename: string,
  ) => {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`)
    const { deleteProjectAsset } = await import('@craft-agent/shared/projects')
    deleteProjectAsset(workspace.rootPath, projectSlug, filename)
    await broadcastChanged(workspaceId, workspace.rootPath)
  })
}
