import { afterAll, expect, it, mock } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HandlerDeps } from '../handlers/handler-deps'
import type { HandlerFn, RpcServer } from '../transport/types'

// Project RPCs and agent session tools on a real SessionManager: orchestrator creation, mode
// switching, validation, the delete guard, the unread rule and the cross-project session tools.
// Isolated so the workspace and config live in a throwaway directory.

const configDir = mkdtempSync(join(tmpdir(), 'project-orchestration-'))
process.env.CRAFT_CONFIG_DIR = configDir
// create_project binds folders under the home directory: use a throwaway one
const fakeHome = mkdtempSync(join(tmpdir(), 'project-orchestration-home-'))
afterAll(() => { rmSync(configDir, { recursive: true, force: true }); rmSync(fakeHome, { recursive: true, force: true }) })

const backend = await import('@craft-agent/shared/agent/backend')
mock.module('@craft-agent/shared/agent/backend', () => ({
  ...backend,
  createBackendFromResolvedContext: () => ({
    supportsBranching: false,
    postInit: async () => ({}),
    getSummarizeCallback: () => undefined,
    setPermissionMode: () => {},
    destroy: () => {},
  }),
}))

const { addWorkspace, saveConfig } = await import('@craft-agent/shared/config')
const { RPC_CHANNELS } = await import('@craft-agent/shared/protocol')
const { loadProject } = await import('@craft-agent/shared/projects')
const { getSessionScopedToolCallbacks } = await import('../../../shared/src/agent/session-scoped-tool-callback-registry')
const { SessionManager, setSessionPlatform } = await import('./SessionManager')
const { registerProjectsHandlers } = await import('../handlers/rpc/projects')

saveConfig({ workspaces: [], activeWorkspaceId: null, activeSessionId: null })
const logger = { info() {}, warn() {}, error() {}, debug() {} }
const platform = { logger, appRootPath: configDir, resourcesPath: configDir, isPackaged: false }
setSessionPlatform(platform as Parameters<typeof setSessionPlatform>[0])

type Runtime = {
  sessions: Map<string, ReturnType<typeof import('./SessionManager').createManagedSession>>
  getOrCreateAgent(session: unknown): Promise<unknown>
}

function harness(name: string) {
  const workspace = addWorkspace({ name, rootPath: join(configDir, name) })
  const manager = new SessionManager()
  ;(manager as unknown as { homeDirectory: () => string }).homeDirectory = () => fakeHome
  manager.waitForSessionsLoaded = async () => {}
  const handlers = new Map<string, HandlerFn>()
  const pushed: Array<{ channel: string; args: unknown[] }> = []
  const server = {
    handle(channel: string, handler: HandlerFn) { handlers.set(channel, handler) },
    push(channel: string, _target: unknown, ...args: unknown[]) { pushed.push({ channel, args }) },
  } as unknown as RpcServer
  const events: Array<{ channel: string; args: unknown[] }> = []
  manager.setEventSink(((channel: string, _target: unknown, ...args: unknown[]) => { events.push({ channel, args }) }) as never)
  registerProjectsHandlers(server, { sessionManager: manager, platform } as unknown as HandlerDeps)
  const call = (channel: string, ...args: unknown[]) =>
    handlers.get(channel)!({ clientId: 'c', workspaceId: workspace.id, webContentsId: null }, ...args)
  const runtime = manager as unknown as Runtime
  const start = async (sessionId: string) => {
    await runtime.getOrCreateAgent(runtime.sessions.get(sessionId))
    return getSessionScopedToolCallbacks(sessionId)!
  }
  return { workspace, manager, call, runtime, start, events, pushed }
}

const { projects } = RPC_CHANNELS

it('setMode creates a default-profile orchestrator bound to the project, reuses it, and keeps it when leaving', async () => {
  const { workspace, manager, call, runtime } = harness('setmode')
  const project = await call(projects.CREATE, workspace.id, { name: 'Atlas', workingDirectory: configDir, color: '#336699' })
  expect(project.color).toBe('#336699') // projects:create keeps color

  const entered = await call(projects.SET_MODE, workspace.id, project.slug, 'orchestration')
  expect(entered).toMatchObject({ mode: 'orchestration', slug: project.slug })
  const orchestrator = runtime.sessions.get(entered.orchestratorSessionId)!
  expect(orchestrator).toMatchObject({ name: 'Atlas · Orchestrator', projectId: project.id, workingDirectory: configDir })
  expect(orchestrator.parentSessionId).toBeUndefined()
  expect(orchestrator.codingMode).not.toBe(true)
  expect(manager.getSessions(workspace.id)).toHaveLength(1)

  // Concurrent double click: still one orchestrator
  const [a, b] = await Promise.all([
    call(projects.SET_MODE, workspace.id, project.slug, 'orchestration'),
    call(projects.SET_MODE, workspace.id, project.slug, 'orchestration'),
  ])
  expect(a.orchestratorSessionId).toBe(entered.orchestratorSessionId)
  expect(b.orchestratorSessionId).toBe(entered.orchestratorSessionId)
  expect(manager.getSessions(workspace.id)).toHaveLength(1)

  const left = await call(projects.SET_MODE, workspace.id, project.slug, 'standard')
  expect(left).toMatchObject({ mode: 'standard', orchestratorSessionId: entered.orchestratorSessionId })
  expect(loadProject(workspace.rootPath, project.slug)!.config.mode).toBe('standard')

  // Archiving the orchestrator makes re-entering create a new one
  await manager.archiveSession(entered.orchestratorSessionId)
  const again = await call(projects.SET_MODE, workspace.id, project.slug, 'orchestration')
  expect(again.orchestratorSessionId).not.toBe(entered.orchestratorSessionId)

  await expect(call(projects.SET_MODE, workspace.id, project.slug, 'swarm')).rejects.toThrow(/Unknown project mode/)
  await expect(call(projects.SET_MODE, workspace.id, 'missing', 'orchestration')).rejects.toThrow(/Project not found/)
  await expect(call(projects.SET_MODE, 'no-such-workspace', project.slug, 'orchestration')).rejects.toThrow(/Workspace not found/)
  await manager.flushAllSessions()
})

it('setMode broadcasts projects:changed with the updated project, and refuses an archived project', async () => {
  const { workspace, call, pushed } = harness('broadcast')
  const project = await call(projects.CREATE, workspace.id, { name: 'Fresh' })
  pushed.length = 0
  await call(projects.SET_MODE, workspace.id, project.slug, 'orchestration')
  const changed = pushed.filter(p => p.channel === projects.CHANGED)
  expect(changed).toHaveLength(1)
  const list = changed[0]!.args.at(-1) as Array<{ config: { slug: string; mode?: string } }>
  expect(list.find(p => p.config.slug === project.slug)!.config.mode).toBe('orchestration')

  const old = await call(projects.CREATE, workspace.id, { name: 'Old' })
  await call(projects.UPDATE, workspace.id, old.slug, { archivedAt: 1 })
  pushed.length = 0
  await expect(call(projects.SET_MODE, workspace.id, old.slug, 'orchestration')).rejects.toThrow(/archived/)
  expect(pushed.filter(p => p.channel === projects.CHANGED)).toEqual([])
})

it('setMode refuses a project whose orchestrator chat can not be loaded, unless the user asks to replace it (#185)', async () => {
  const { workspace, manager, call, runtime } = harness('lostorch')
  const project = await call(projects.CREATE, workspace.id, { name: 'Lost' })
  const entered = await call(projects.SET_MODE, workspace.id, project.slug, 'orchestration')
  await call(projects.SET_MODE, workspace.id, project.slug, 'standard')
  runtime.sessions.delete(entered.orchestratorSessionId) // its transcript could not be loaded

  await expect(call(projects.SET_MODE, workspace.id, project.slug, 'orchestration')).rejects.toThrow(/could not be loaded/)
  // Anything but a literal true is a refusal too
  await expect(call(projects.SET_MODE, workspace.id, project.slug, 'orchestration', { replaceMissingOrchestrator: 'yes' })).rejects.toThrow(/could not be loaded/)
  expect(loadProject(workspace.rootPath, project.slug)!.config.orchestratorSessionId).toBe(entered.orchestratorSessionId)

  const replaced = await call(projects.SET_MODE, workspace.id, project.slug, 'orchestration', { replaceMissingOrchestrator: true })
  expect(replaced.mode).toBe('orchestration')
  expect(replaced.orchestratorSessionId).not.toBe(entered.orchestratorSessionId)
  expect(runtime.sessions.has(replaced.orchestratorSessionId)).toBe(true)
  await manager.flushAllSessions()
})

it('projects:update validates the patch; the server owns mode and orchestratorSessionId', async () => {
  const { workspace, manager, call } = harness('update')
  const project = await call(projects.CREATE, workspace.id, { name: 'Docs' })
  const other = await call(projects.CREATE, workspace.id, { name: 'Other' })
  const entered = await call(projects.SET_MODE, workspace.id, project.slug, 'orchestration')

  await expect(call(projects.UPDATE, workspace.id, project.slug, { mode: 'swarm' })).rejects.toThrow(/Unknown project mode/)
  await expect(call(projects.UPDATE, workspace.id, project.slug, { mode: 'standard' })).rejects.toThrow(/projects:setMode/)
  await expect(call(projects.UPDATE, workspace.id, project.slug, { orchestratorSessionId: 'sess_other' })).rejects.toThrow(/set by the server/)
  // A session of another project is no orchestrator either
  const stray = await manager.createSession(workspace.id, { projectId: other.id })
  await expect(call(projects.UPDATE, workspace.id, project.slug, { orchestratorSessionId: stray.id })).rejects.toThrow(/set by the server/)
  await expect(call(projects.UPDATE, workspace.id, project.slug, { orchestration: { compactWindow: 5 } })).rejects.toThrow(/compactWindow/)
  await expect(call(projects.UPDATE, workspace.id, 'missing', { name: 'x' })).rejects.toThrow(/Project not found/)

  // Echoing the server-owned fields back is rejected too: a client sends only what it edits
  await expect(call(projects.UPDATE, workspace.id, project.slug, { name: 'x', mode: 'orchestration' })).rejects.toThrow(/projects:setMode/)
  await expect(call(projects.UPDATE, workspace.id, project.slug, { orchestratorSessionId: entered.orchestratorSessionId })).rejects.toThrow(/set by the server/)
  await expect(call(projects.UPDATE, workspace.id, project.slug, { isAdmin: true })).rejects.toThrow(/Cannot update isAdmin/)
  // A traversal slug is refused (S18): nothing outside the workspace is read or changed
  await expect(call(projects.UPDATE, workspace.id, '../../other/projects/x', { name: 'x' })).rejects.toThrow(/Project not found/)
  await expect(call(projects.DELETE, workspace.id, '../../other/projects/x')).resolves.toBeUndefined()

  const ok = await call(projects.UPDATE, workspace.id, project.slug, { name: 'Docs 2', orchestration: { reportMaxChars: 800 } })
  expect(ok).toMatchObject({ name: 'Docs 2', mode: 'orchestration', orchestratorSessionId: entered.orchestratorSessionId, orchestration: { reportMaxChars: 800 } })
  expect(loadProject(workspace.rootPath, project.slug)!.config.orchestration).toEqual({ reportMaxChars: 800 })
  await manager.flushAllSessions()
})

it('projects:delete refuses while a delegation in the project is running', async () => {
  const { workspace, manager, call, runtime } = harness('delete')
  const project = await call(projects.CREATE, workspace.id, { name: 'Busy' })
  const entered = await call(projects.SET_MODE, workspace.id, project.slug, 'orchestration')
  const child = await manager.createSession(workspace.id, { parentSessionId: entered.orchestratorSessionId, name: 'Team lead' })
  const managed = runtime.sessions.get(child.id)!
  expect(managed.projectId).toBe(project.id) // team sessions inherit the project
  managed.delegation = { kind: 'team', title: 't', task: 't', status: 'running', startedAt: 1, updatedAt: 1, depth: 1, rounds: 0 }

  await expect(call(projects.DELETE, workspace.id, project.slug)).rejects.toThrow(/running delegation/)
  expect(loadProject(workspace.rootPath, project.slug)).not.toBeNull()
  expect(manager.getSessions(workspace.id).every(s => s.projectId === project.id)).toBe(true)

  managed.delegation = { ...managed.delegation, status: 'delivered' }
  await call(projects.DELETE, workspace.id, project.slug)
  expect(loadProject(workspace.rootPath, project.slug)).toBeNull()
  await manager.flushAllSessions()
})

it('unread: delegated sessions of an orchestration project do not count; their orchestrator does', async () => {
  const { workspace, manager, call, runtime } = harness('unread')
  const standard = await call(projects.CREATE, workspace.id, { name: 'Std' })
  const orch = await call(projects.CREATE, workspace.id, { name: 'Orch' })
  const entered = await call(projects.SET_MODE, workspace.id, orch.slug, 'orchestration')

  const delegated = async (parentId: string) => {
    const s = await manager.createSession(workspace.id, { parentSessionId: parentId })
    const m = runtime.sessions.get(s.id)!
    m.delegation = { kind: 'member', title: 't', task: 't', status: 'delivered', startedAt: 1, updatedAt: 1, depth: 1, rounds: 0 }
    m.hasUnread = true
    return m
  }
  const stdParent = await manager.createSession(workspace.id, { projectId: standard.id })
  await delegated(stdParent.id)
  await delegated(entered.orchestratorSessionId)
  const orchestrator = runtime.sessions.get(entered.orchestratorSessionId)!
  const total = () => manager.getUnreadSummary().byWorkspace[workspace.id]

  expect(total()).toBe(1) // only the delegated session of the standard project
  orchestrator.hasUnread = true
  expect(total()).toBe(2)
  // A plain (non-delegated) project session still counts in an orchestration project
  const plain = await manager.createSession(workspace.id, { projectId: orch.id })
  runtime.sessions.get(plain.id)!.hasUnread = true
  expect(total()).toBe(3)
  // Leaving orchestration: delegated sessions count again
  await call(projects.SET_MODE, workspace.id, orch.slug, 'standard')
  expect(total()).toBe(4)
  await manager.flushAllSessions()
})

it('list_sessions / get_session_info / read_session: project scope, private checks, bounded reads', async () => {
  const { workspace, manager, call, runtime, start } = harness('tools')
  const other = harness('tools-other')
  const atlas = await call(projects.CREATE, workspace.id, { name: 'Atlas' })
  const entered = await call(projects.SET_MODE, workspace.id, atlas.slug, 'orchestration')
  const plain = await manager.createSession(workspace.id, { name: 'Plain chat' })
  const inProject = await manager.createSession(workspace.id, { name: 'Atlas notes', projectId: atlas.id })
  const privatePlain = await manager.createSession(workspace.id, { name: 'Secret plain' })
  const privateAtlas = await manager.createSession(workspace.id, { name: 'Secret atlas', projectId: atlas.id })
  runtime.sessions.get(privatePlain.id)!.isPrivate = true
  runtime.sessions.get(privateAtlas.id)!.isPrivate = true
  const foreign = await other.manager.createSession(other.workspace.id, { name: 'Foreign' })
  // sessions share one registry per process, so a foreign id must also be visible to this manager's lookup
  runtime.sessions.set(foreign.id, other.runtime.sessions.get(foreign.id)!)

  const child = await manager.createSession(workspace.id, { name: 'Team lead', parentSessionId: entered.orchestratorSessionId })
  const childManaged = runtime.sessions.get(child.id)!
  childManaged.team = { teamSlug: 'sec', profileId: 'lead' }
  childManaged.delegation = { kind: 'team', title: 't', task: 't', status: 'running', startedAt: 1, updatedAt: 5, depth: 1, rounds: 0 }

  const outside = await start(plain.id)
  const names = (r: { sessions: Array<{ name: string }> }) => r.sessions.map(s => s.name).sort()

  // Outside a project: only non-project sessions, plus how many are hidden (private ones are not counted)
  const def = outside.listSessionsFn!()
  expect(names(def)).toEqual(['Plain chat'])
  expect(def.projectSessionsHidden).toBe(3) // orchestrator, Atlas notes, Team lead
  expect(def.hint).toBeDefined()

  const forAtlas = outside.listSessionsFn!({ project: 'atlas' })
  expect(names(forAtlas)).toEqual(['Atlas notes', 'Atlas · Orchestrator', 'Team lead'])
  expect(forAtlas.sessions.find(s => s.name === 'Team lead')).toMatchObject({
    projectSlug: 'atlas', parentSessionId: entered.orchestratorSessionId,
    team: { teamSlug: 'sec', profileId: 'lead' }, delegation: { kind: 'team', status: 'running', updatedAt: 5 },
  })
  expect(names(outside.listSessionsFn!({ parentSessionId: entered.orchestratorSessionId }))).toEqual(['Team lead'])
  const everything = names(outside.listSessionsFn!({ project: '*' }))
  expect(everything).toContain('Plain chat')
  expect(everything).toContain('Atlas notes')
  expect(everything).not.toContain('Secret plain')
  expect(everything).not.toContain('Secret atlas')
  expect(() => outside.listSessionsFn!({ project: 'nope' })).toThrow(/Project not found/)

  // Inside a project the default is the project itself
  const inside = await start(inProject.id)
  expect(names(inside.listSessionsFn!())).toEqual(['Atlas notes', 'Atlas · Orchestrator', 'Team lead'])

  // get_session_info: extras, and the missing checks
  expect(outside.getSessionInfoFn!(child.id)).toMatchObject({
    projectSlug: 'atlas', team: { teamSlug: 'sec', profileId: 'lead' }, delegation: { kind: 'team', status: 'running' },
  })
  expect(outside.getSessionInfoFn!()).toMatchObject({ id: plain.id })
  expect(outside.getSessionInfoFn!(privatePlain.id)).toBeNull()
  expect(outside.getSessionInfoFn!(privateAtlas.id)).toBeNull()
  expect(outside.getSessionInfoFn!(foreign.id)).toBeNull()
  expect(outside.getSessionInfoFn!('does-not-exist')).toBeNull()
  const privateCaller = await start(privatePlain.id)
  expect(privateCaller.getSessionInfoFn!(privatePlain.id)).toMatchObject({ id: privatePlain.id })
  expect(privateCaller.getSessionInfoFn!(privateAtlas.id)).toMatchObject({ id: privateAtlas.id })

  // read_session: private and cross-workspace refused, long messages bounded
  const target = runtime.sessions.get(inProject.id)!
  target.messagesLoaded = true
  target.messages = [{ id: 'm1', role: 'assistant', content: 'y'.repeat(4000), timestamp: 1 }] as never
  const reader = outside.teamsFns!
  expect(await reader.readSession({ sessionId: inProject.id })).toContain('[cut at 1500 of 4000')
  expect(await reader.readSession({ sessionId: inProject.id, maxCharsPerMessage: 4000 })).not.toContain('[cut at')
  await expect(reader.readSession({ sessionId: privateAtlas.id })).rejects.toThrow(/private/)
  await expect(reader.readSession({ sessionId: foreign.id })).rejects.toThrow(/not found in this workspace/)
  await manager.flushAllSessions()
  await other.manager.flushAllSessions()
})


it('create_project through the session tool: caller gates, folder binding, orchestrator mode', async () => {
  const { workspace, manager, runtime, start, events } = harness('create')
  mkdirSync(join(fakeHome, 'src', 'atlas'), { recursive: true })
  const wsConfigPath = join(workspace.rootPath, 'config.json')
  const wsConfig = JSON.parse(readFileSync(wsConfigPath, 'utf-8'))
  writeFileSync(wsConfigPath, JSON.stringify({ ...wsConfig, defaults: { ...wsConfig.defaults, permissionMode: 'allow-all' } }))
  const { getPermissionMode } = await import('@craft-agent/shared/agent')

  const caller = await manager.createSession(workspace.id, { name: 'Planner', permissionMode: 'ask' })
  const tools = await start(caller.id)
  expect(tools.createProjectFn).toBeDefined()
  events.length = 0

  // Standard project bound to an existing folder; the list changed event goes out
  const made = await tools.createProjectFn!({ name: 'Atlas', workingDirectory: '~/src/atlas', details: 'See AGENTS.md' })
  expect(made).toMatchObject({ slug: 'atlas', mode: 'standard', workingDirectory: join(fakeHome, 'src', 'atlas'), warnings: [] })
  expect(loadProject(workspace.rootPath, 'atlas')!.config.details).toBe('See AGENTS.md')
  const changed = events.filter(e => e.channel === projects.CHANGED)
  expect(changed).toHaveLength(1)
  expect((changed[0]!.args.at(-1) as Array<{ config: { slug: string } }>).map(p => p.config.slug)).toContain('atlas')
  // The same name again is refused and names the project
  await expect(tools.createProjectFn!({ name: 'atlas' })).rejects.toThrow(/already exists \(slug: atlas/)
  // A folder it may not bind
  await expect(tools.createProjectFn!({ name: 'Keys', workingDirectory: '~/.ssh', createWorkingDirectory: true })).rejects.toThrow(/Hidden folders/)
  await expect(tools.createProjectFn!({ name: 'Elsewhere', workingDirectory: '/etc' })).rejects.toThrow(/inside your home/)
  expect(existsSync(join(workspace.rootPath, 'projects', 'keys'))).toBe(false)

  // Orchestration: Ask caller + Execute workspace default → an idle Ask orchestrator, no messages sent
  const orch = await tools.createProjectFn!({ name: 'Hub', mode: 'orchestration', workingDirectory: '~/src/atlas' })
  expect(orch).toMatchObject({ mode: 'orchestration' })
  const orchestrator = runtime.sessions.get(orch.orchestratorSessionId!)!
  expect(orchestrator).toMatchObject({ name: 'Hub · Orchestrator', projectId: orch.id })
  expect(orchestrator.parentSessionId).toBeUndefined()
  expect(getPermissionMode(orchestrator.id)).toBe('ask')
  expect(orchestrator.messages).toHaveLength(0)
  expect(orchestrator.isProcessing).toBe(false)
  // ...and the RPC path (a user action) uses the workspace default, as "New chat" does
  const viaRpc = await manager.setProjectMode(workspace.id, 'atlas', 'orchestration')
  expect(getPermissionMode(viaRpc.orchestratorSessionId!)).toBe('allow-all')

  // Execute caller + Ask workspace default → Ask
  writeFileSync(wsConfigPath, JSON.stringify({ ...wsConfig, defaults: { ...wsConfig.defaults, permissionMode: 'ask' } }))
  const exec = await manager.createSession(workspace.id, { name: 'Executor', permissionMode: 'allow-all' })
  const execTools = await start(exec.id)
  const strict = await execTools.createProjectFn!({ name: 'Strict', mode: 'orchestration' })
  expect(getPermissionMode(strict.orchestratorSessionId!)).toBe('ask')

  await manager.flushAllSessions()
})

it('create_project is refused from private, delegated and unattended callers, and creates nothing', async () => {
  const { workspace, manager, runtime, start } = harness('create-refused')
  mkdirSync(join(fakeHome, 'src', 'x'), { recursive: true })
  const names = () => manager.getSessions(workspace.id).length // sessions, not projects
  const projectCount = () => (loadWorkspaceProjectsSafe(workspace.rootPath)).length

  const priv = await manager.createSession(workspace.id, { name: 'Private chat' })
  runtime.sessions.get(priv.id)!.isPrivate = true
  const privateTools = await start(priv.id)
  for (const mode of ['standard', 'orchestration'] as const) {
    await expect(privateTools.createProjectFn!({ name: 'Leak', mode, details: 'private' })).rejects.toThrow(/private session cannot create a project/)
  }

  const lead = await manager.createSession(workspace.id, { name: 'Lead' })
  runtime.sessions.get(lead.id)!.delegation = { kind: 'team', title: 't', task: 't', status: 'running', startedAt: 1, updatedAt: 1, depth: 1, rounds: 0 }
  const leadTools = await start(lead.id)
  await expect(leadTools.createProjectFn!({ name: 'FromTeam' })).rejects.toThrow(/Team and member sessions/)
  // a child the delegated session spawned inherits the restriction through its lineage
  const spawned = await manager.createSession(workspace.id, { name: 'Helper', parentSessionId: lead.id })
  const spawnedTools = await start(spawned.id)
  await expect(spawnedTools.createProjectFn!({ name: 'FromHelper' })).rejects.toThrow(/Team and member sessions/)

  const auto = await manager.createSession(workspace.id, { name: 'Automation run' })
  runtime.sessions.get(auto.id)!.triggeredBy = { automationName: 'nightly', event: 'SchedulerTick' } as never
  const autoTools = await start(auto.id)
  await expect(autoTools.createProjectFn!({ name: 'AutoOrch', mode: 'orchestration' })).rejects.toThrow(/unattended/)
  expect((await autoTools.createProjectFn!({ name: 'AutoStd' })).mode).toBe('standard')

  expect(projectCount()).toBe(1) // only AutoStd
  expect(names()).toBe(4) // the four callers; no orchestrator session appeared
  await manager.flushAllSessions()
})

function loadWorkspaceProjectsSafe(rootPath: string) {
  const { loadWorkspaceProjects } = require('@craft-agent/shared/projects') as typeof import('@craft-agent/shared/projects')
  return loadWorkspaceProjects(rootPath)
}

it('project_memory_append is refused from a private session and writes nothing', async () => {
  const { workspace, manager, call, runtime, start } = harness('memory-private')
  const project = await call(projects.CREATE, workspace.id, { name: 'Notes' })
  const normal = await manager.createSession(workspace.id, { name: 'Normal', projectId: project.id })
  const secret = await manager.createSession(workspace.id, { name: 'Secret', projectId: project.id })
  runtime.sessions.get(secret.id)!.isPrivate = true
  const memoryPath = join(workspace.rootPath, 'projects', project.slug, 'MEMORY.md')

  const privateTools = await start(secret.id)
  await expect(privateTools.appendProjectMemoryFn!({ note: 'private thought' })).rejects.toThrow(/private session cannot add to the project memory/)
  expect(existsSync(memoryPath)).toBe(false)

  const tools = await start(normal.id)
  await tools.appendProjectMemoryFn!({ note: 'public note' })
  expect(readFileSync(memoryPath, 'utf-8')).toContain('public note')
  expect(readFileSync(memoryPath, 'utf-8')).not.toContain('private thought')
  await manager.flushAllSessions()
})

it('projects:update refuses a symlinked project folder and never writes config.json through it', async () => {
  const { workspace, call } = harness('update-symlink')
  const project = await call(projects.CREATE, workspace.id, { name: 'Linked' })
  const folder = loadProject(workspace.rootPath, project.slug)!.folderPath
  // Move the real folder away and plant a symlink to it in projects/
  const elsewhere = join(fakeHome, 'elsewhere-linked')
  renameSync(folder, elsewhere)
  symlinkSync(elsewhere, folder)
  const configBefore = readFileSync(join(elsewhere, 'config.json'), 'utf-8')

  await expect(call(projects.UPDATE, workspace.id, project.slug, { name: 'Hijacked' })).rejects.toThrow(/Project not found/)
  expect(readFileSync(join(elsewhere, 'config.json'), 'utf-8')).toBe(configBefore)
})
