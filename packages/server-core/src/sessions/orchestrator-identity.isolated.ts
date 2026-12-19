import { afterAll, expect, it, mock } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HandlerDeps } from '../handlers/handler-deps'
import type { HandlerFn, RpcServer } from '../transport/types'

// The orchestrator's fixed identity on a real SessionManager: "<Project> · Orchestrator" on create,
// adopt and Start fresh; never auto-titled (first prompt, regenerate, drift refresh); no rename in
// orchestration mode; lossless mode switch; the load-time fix-up; projects:getState.
// Isolated so the workspace and config live in a throwaway directory.

const configDir = mkdtempSync(join(tmpdir(), 'orchestrator-identity-'))
process.env.CRAFT_CONFIG_DIR = configDir
afterAll(() => { rmSync(configDir, { recursive: true, force: true }) })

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
const { loadProject, updateProject, writeProjectState } = await import('@craft-agent/shared/projects')
const { loadSession: loadStoredSession, getSessionFilePath, readSessionHeader } = await import('@craft-agent/shared/sessions')
const { SessionManager, setSessionPlatform } = await import('./SessionManager')
const { registerProjectsHandlers } = await import('../handlers/rpc/projects')
const { ORCHESTRATOR_NAME_FIXED_ERROR } = await import('./orchestration')

saveConfig({ workspaces: [], activeWorkspaceId: null, activeSessionId: null })
const logger = { info() {}, warn() {}, error() {}, debug() {} }
const platform = { logger, appRootPath: configDir, resourcesPath: configDir, isPackaged: false }
setSessionPlatform(platform as Parameters<typeof setSessionPlatform>[0])

type Managed = ReturnType<typeof import('./SessionManager').createManagedSession>
type Runtime = {
  sessions: Map<string, Managed>
  generateTitle(managed: Managed, message: string): Promise<void>
  refreshTitleIfDrifted(managed: Managed): Promise<void>
}

function harness(name: string) {
  const workspace = addWorkspace({ name, rootPath: join(configDir, name) })
  const manager = new SessionManager()
  manager.waitForSessionsLoaded = async () => {}
  ;(manager as unknown as { decisionFeatureActive: () => boolean }).decisionFeatureActive = () => false
  const handlers = new Map<string, HandlerFn>()
  const server = {
    handle(channel: string, handler: HandlerFn) { handlers.set(channel, handler) },
    push() {},
  } as unknown as RpcServer
  const events: Array<{ channel: string; args: unknown[] }> = []
  manager.setEventSink(((channel: string, _target: unknown, ...args: unknown[]) => { events.push({ channel, args }) }) as never)
  registerProjectsHandlers(server, { sessionManager: manager, platform } as unknown as HandlerDeps)
  const call = (channel: string, ...args: unknown[]) =>
    handlers.get(channel)!({ clientId: 'c', workspaceId: workspace.id, webContentsId: null }, ...args)
  const runtime = manager as unknown as Runtime
  // A title agent that counts its calls: the exemption means it must never be asked about an orchestrator
  const agent = {
    generateTitle: mock(async () => 'AI title'),
    regenerateTitle: mock(async () => 'AI title'),
    destroy: () => {},
  }
  const give = (id: string) => { (runtime.sessions.get(id) as unknown as { agent: unknown }).agent = agent }
  return { workspace, manager, call, runtime, agent, give }
}

const { projects } = RPC_CHANNELS

async function enter(h: ReturnType<typeof harness>, projectName: string) {
  const project = await h.call(projects.CREATE, h.workspace.id, { name: projectName, workingDirectory: configDir })
  const entered = await h.call(projects.SET_MODE, h.workspace.id, project.slug, 'orchestration')
  return { project, orchestratorId: entered.orchestratorSessionId as string }
}

it('creates the orchestrator with the fixed name, also for Start fresh, and persists it', async () => {
  const h = harness('create')
  const { project, orchestratorId } = await enter(h, 'Atlas')
  expect(h.runtime.sessions.get(orchestratorId)!.name).toBe('Atlas · Orchestrator')
  await h.manager.flushAllSessions()
  expect(loadStoredSession(h.workspace.rootPath, orchestratorId)!.name).toBe('Atlas · Orchestrator')

  // Start fresh: archive the current orchestrator, enter orchestration again
  await h.manager.archiveSession(orchestratorId)
  const again = await h.call(projects.SET_MODE, h.workspace.id, project.slug, 'orchestration')
  expect(again.orchestratorSessionId).not.toBe(orchestratorId)
  expect(h.runtime.sessions.get(again.orchestratorSessionId)!.name).toBe('Atlas · Orchestrator')
})

it('is never auto-titled: no AI title, no regenerate, no drift refresh', async () => {
  const h = harness('title')
  const { orchestratorId } = await enter(h, 'Atlas')
  h.give(orchestratorId)
  const managed = h.runtime.sessions.get(orchestratorId)!
  managed.messages = [{ id: 'u1', role: 'user', content: 'Plan the release', timestamp: 1 }]

  await h.runtime.generateTitle(managed, 'Plan the release')
  expect(h.agent.generateTitle).not.toHaveBeenCalled()
  expect(managed.name).toBe('Atlas · Orchestrator')

  await expect(h.manager.refreshTitle(orchestratorId)).resolves.toEqual({ success: false, error: ORCHESTRATOR_NAME_FIXED_ERROR })
  expect(h.agent.regenerateTitle).not.toHaveBeenCalled()
  expect(managed.name).toBe('Atlas · Orchestrator')

  // an automatic-looking name would qualify for a drift refresh on any other session
  managed.autoTitle = managed.name
  await h.runtime.refreshTitleIfDrifted(managed)
  expect(h.agent.regenerateTitle).not.toHaveBeenCalled()
})

it('the first prompt does not name the orchestrator (an unnamed one gets its fixed name instead)', async () => {
  const h = harness('firstprompt')
  const { orchestratorId } = await enter(h, 'Atlas')
  const managed = h.runtime.sessions.get(orchestratorId)!
  h.give(orchestratorId)
  // the legacy shape that made the first prompt win: no name when the first message arrives
  managed.name = undefined
  await h.manager.sendMessage(orchestratorId, 'Please summarise the whole backlog and plan the next release').catch(() => {})
  expect(managed.name as string | undefined).toBe('Atlas · Orchestrator')
  expect(managed.autoTitle).toBeUndefined()
  expect(h.agent.generateTitle).not.toHaveBeenCalled()
  await h.manager.flushAllSessions()
})

it('a non-orchestrator session still auto-titles', async () => {
  const h = harness('normal')
  const { project } = await enter(h, 'Atlas')
  const session = await h.manager.createSession(h.workspace.id, { projectId: project.id, name: undefined })
  h.give(session.id)
  const managed = h.runtime.sessions.get(session.id)!
  expect(managed.name).toBeFalsy()
  await h.manager.sendMessage(session.id, 'Fix the flaky login test').catch(() => {})
  expect(managed.name).toBeTruthy()
  expect(managed.name).not.toContain('Orchestrator')
  await h.runtime.generateTitle(managed, 'Fix the flaky login test')
  expect(h.agent.generateTitle).toHaveBeenCalled()
  expect(managed.name).toBe('AI title')
  await expect(h.manager.refreshTitle(session.id)).resolves.toMatchObject({ success: true })
  await h.manager.flushAllSessions()
})

it('rename: refused in orchestration mode, allowed in standard mode, and auto-titling never overwrites it', async () => {
  const h = harness('rename')
  const { project, orchestratorId } = await enter(h, 'Atlas')
  const managed = h.runtime.sessions.get(orchestratorId)!
  h.give(orchestratorId)
  await expect(h.manager.renameSession(orchestratorId, 'Mine')).rejects.toThrow(/fixed/)
  expect(managed.name).toBe('Atlas · Orchestrator')

  // Mode switch is lossless: same session, same name, same messages
  managed.messages = [{ id: 'u1', role: 'user', content: 'Plan the release', timestamp: 1 }]
  const left = await h.call(projects.SET_MODE, h.workspace.id, project.slug, 'standard')
  expect(left.orchestratorSessionId).toBe(orchestratorId)
  expect(managed.name).toBe('Atlas · Orchestrator')
  expect(managed.messages).toHaveLength(1)

  // Standard mode: a normal session. It renames, and the rename is not auto-titled away
  await h.manager.renameSession(orchestratorId, 'Release planning')
  expect(managed.name).toBe('Release planning')
  await h.manager.sendMessage(orchestratorId, 'another message').catch(() => {})
  await h.runtime.refreshTitleIfDrifted(managed)
  expect(managed.name).toBe('Release planning')
  expect(h.agent.regenerateTitle).not.toHaveBeenCalled()

  // Back to orchestration: same session, nothing recreated, and the name the user chose is theirs
  // (the renderer shows "<Project> · Orchestrator" in orchestration mode regardless)
  const back = await h.call(projects.SET_MODE, h.workspace.id, project.slug, 'orchestration')
  expect(back.orchestratorSessionId).toBe(orchestratorId)
  expect(managed.name).toBe('Release planning')
  expect([...h.runtime.sessions.values()].filter(s => s.projectId === project.id)).toHaveLength(1)

  // A name the app gave (the legacy creation name) is replaced when entering again
  await h.call(projects.SET_MODE, h.workspace.id, project.slug, 'standard')
  await h.manager.renameSession(orchestratorId, 'atlas orchestrator')
  await h.call(projects.SET_MODE, h.workspace.id, project.slug, 'orchestration')
  expect(managed.name).toBe('Atlas · Orchestrator')
  await h.manager.flushAllSessions()
})

it('a project rename carries over; nothing else is renamed; a name the user chose is kept', async () => {
  const h = harness('projectrename')
  const { project, orchestratorId } = await enter(h, 'Atlas')
  const other = await h.manager.createSession(h.workspace.id, { projectId: project.id, name: 'Atlas notes' })
  await h.call(projects.UPDATE, h.workspace.id, project.slug, { name: 'Atlas Prime' })
  expect(h.runtime.sessions.get(orchestratorId)!.name).toBe('Atlas Prime · Orchestrator')
  expect(h.runtime.sessions.get(other.id)!.name).toBe('Atlas notes')
  await h.manager.flushAllSessions()
  expect(loadStoredSession(h.workspace.rootPath, orchestratorId)!.name).toBe('Atlas Prime · Orchestrator')
  // an update that isn't a rename writes no name
  const before = h.runtime.sessions.get(orchestratorId)!.name
  await h.call(projects.UPDATE, h.workspace.id, project.slug, { description: 'x' })
  expect(h.runtime.sessions.get(orchestratorId)!.name).toBe(before)

  // The user named it while the project was standard: a later rename never overwrites that
  await h.call(projects.SET_MODE, h.workspace.id, project.slug, 'standard')
  await h.manager.renameSession(orchestratorId, 'Release planning')
  await h.call(projects.SET_MODE, h.workspace.id, project.slug, 'orchestration')
  await h.call(projects.UPDATE, h.workspace.id, project.slug, { name: 'Atlas Final' })
  expect(h.runtime.sessions.get(orchestratorId)!.name).toBe('Release planning')
  await h.manager.flushAllSessions()
})

type Restarted = Runtime & Pick<InstanceType<typeof SessionManager>, 'syncOrchestratorNames' | 'flushAllSessions' | 'getSession'>
const reload = async () => {
  const restarted = new SessionManager()
  await (restarted as unknown as { loadSessionsFromDiskAsync(): Promise<void> }).loadSessionsFromDiskAsync()
  return restarted as unknown as Restarted
}

it('fixes an orchestrator that was named from its first prompt (in memory) and one with the legacy name (after a restart), once', async () => {
  const h = harness('fixup')
  const { orchestratorId } = await enter(h, 'Atlas')
  const plain = await h.manager.createSession(h.workspace.id, { name: 'Please summarise the backlog' })
  const managed = h.runtime.sessions.get(orchestratorId)!
  const persist = (m: Managed) => (h.manager as unknown as { persistSession(m: unknown): void }).persistSession(m)

  // legacy name on disk: "<Project> orchestrator". A fresh server start fixes it (the real load path)
  managed.name = 'Atlas orchestrator'
  persist(managed)
  await h.manager.flushAllSessions()
  const restarted = await reload()
  expect(restarted.sessions.get(orchestratorId)!.name).toBe('Atlas · Orchestrator')
  expect(restarted.sessions.get(plain.id)!.name).toBe('Please summarise the backlog')
  await restarted.flushAllSessions()
  expect(loadStoredSession(h.workspace.rootPath, orchestratorId)!.name).toBe('Atlas · Orchestrator')
  // and a second start changes nothing
  expect((await reload()).syncOrchestratorNames(h.workspace.id)).toEqual([])

  // A prompt-derived name is replaced while the app still knows it is its own title (autoTitle is
  // runtime only): the running manager holds the legacy name in memory, its sync fixes that
  managed.name = 'Please summarise the backlog and plan the rele…'
  managed.autoTitle = managed.name
  expect(h.manager.syncOrchestratorNames(h.workspace.id)).toEqual([orchestratorId])
  expect(managed.name).toBe('Atlas · Orchestrator')
  expect(managed.autoTitle).toBeUndefined()
  await h.manager.flushAllSessions()
  expect(loadStoredSession(h.workspace.rootPath, orchestratorId)!.name).toBe('Atlas · Orchestrator')
  // idempotent, and no other session touched
  expect(h.manager.syncOrchestratorNames(h.workspace.id)).toEqual([])
  expect(h.runtime.sessions.get(plain.id)!.name).toBe('Please summarise the backlog')

  // a name the user chose is never replaced, by the fix-up either (no autoTitle: it is the user's)
  managed.name = 'Release planning'
  managed.autoTitle = undefined
  expect(h.manager.syncOrchestratorNames(h.workspace.id)).toEqual([])
  expect(managed.name).toBe('Release planning')

  // standard mode: the former orchestrator is a normal session and keeps whatever name it has
  await h.call(projects.SET_MODE, h.workspace.id, loadProject(h.workspace.rootPath, 'atlas')!.config.slug, 'standard')
  managed.name = 'Kept'
  expect(h.manager.syncOrchestratorNames(h.workspace.id)).toEqual([])
  expect(managed.name).toBe('Kept')
})

// Security review #1: the fix-up and the rename sync must not load a cold session's transcript. Loading
// re-queues an orphaned queued message and schedules its turn: at server boot, unattended.
async function coldOrchestratorWithQueuedMessage(h: ReturnType<typeof harness>, name: string) {
  const { project, orchestratorId } = await enter(h, 'Atlas')
  const managed = h.runtime.sessions.get(orchestratorId)!
  managed.name = name
  managed.messages = [
    { id: 'u1', role: 'user', content: 'Plan the release', timestamp: 1 },
    { id: 'a1', role: 'assistant', content: 'Working on it', timestamp: 2 },
    { id: 'u2', role: 'user', content: 'Then ship it', timestamp: 3, isQueued: true },
  ]
  ;(h.manager as unknown as { persistSession(m: unknown): void }).persistSession(managed)
  await h.manager.flushAllSessions()
  const file = getSessionFilePath(h.workspace.rootPath, orchestratorId)
  expect(readFileSync(file, 'utf-8')).toContain('"isQueued":true')
  return { project, orchestratorId, file }
}

const messageLines = (file: string) => readFileSync(file, 'utf-8').split('\n').filter(Boolean).slice(1)

function trapTurns(restarted: Restarted) {
  const turns = mock((..._args: unknown[]) => Promise.resolve())
  ;(restarted as unknown as { processNextQueuedMessage: unknown }).processNextQueuedMessage = turns
  return turns
}

it('the startup fix-up of a cold orchestrator with a queued message renames it without loading it or starting a turn', async () => {
  const h = harness('coldfixup')
  const { orchestratorId, file } = await coldOrchestratorWithQueuedMessage(h, 'Atlas orchestrator')
  const before = messageLines(file)
  const headerBefore = readSessionHeader(file)!

  // The server boots: the fix-up runs inside the real load path. Count turns from the very start.
  const turns = mock((..._args: unknown[]) => Promise.resolve())
  const proto = SessionManager.prototype as unknown as { processNextQueuedMessage: unknown }
  const original = proto.processNextQueuedMessage
  proto.processNextQueuedMessage = turns
  try {
    const restarted = await reload()
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setTimeout(resolve, 20))
    await restarted.flushAllSessions()

    const cold = restarted.sessions.get(orchestratorId)!
    expect(cold.name).toBe('Atlas · Orchestrator')
    // never hydrated: nothing re-queued, no turn scheduled
    expect(cold.messagesLoaded).toBe(false)
    expect(cold.messageQueue).toHaveLength(0)
    expect(turns).not.toHaveBeenCalled()
  } finally {
    proto.processNextQueuedMessage = original
  }

  // On disk: the name changed in the header; every message line is byte-identical and still queued
  expect(messageLines(file)).toEqual(before)
  expect(messageLines(file).join('\n')).toContain('"isQueued":true')
  const header = readSessionHeader(file)!
  expect(header.name).toBe('Atlas · Orchestrator')
  expect(header.messageCount).toBe(headerBefore.messageCount)
  expect(header.lastUsedAt).toBe(headerBefore.lastUsedAt)
  expect(loadStoredSession(h.workspace.rootPath, orchestratorId)!.messages).toHaveLength(3)
})

it('a project rename renames a cold orchestrator the same way: header only, no turn', async () => {
  const h = harness('coldrename')
  const { project, orchestratorId, file } = await coldOrchestratorWithQueuedMessage(h, 'Atlas · Orchestrator')
  const before = messageLines(file)
  const restarted = await reload()
  const turns = trapTurns(restarted)
  const cold = restarted.sessions.get(orchestratorId)!
  expect(cold.name).toBe('Atlas · Orchestrator')

  updateProject(h.workspace.rootPath, project.slug, { name: 'Atlas Prime' })
  expect(restarted.syncOrchestratorNames(h.workspace.id, { projectId: project.id, previousName: 'Atlas' })).toEqual([orchestratorId])
  await new Promise(resolve => setTimeout(resolve, 20))
  await restarted.flushAllSessions()

  expect(cold.name).toBe('Atlas Prime · Orchestrator')
  expect(cold.messagesLoaded).toBe(false)
  expect(cold.messageQueue).toHaveLength(0)
  expect(turns).not.toHaveBeenCalled()
  expect(messageLines(file)).toEqual(before)
  expect(readSessionHeader(file)!.name).toBe('Atlas Prime · Orchestrator')

  // Opening it later is what loads the transcript (and recovers the queue, as before)
  await restarted.getSession(orchestratorId)
  expect(cold.messagesLoaded).toBe(true)
  expect(cold.name).toBe('Atlas Prime · Orchestrator')
  expect(cold.messages).toHaveLength(3)
  await new Promise(resolve => setImmediate(resolve))
  expect(turns).toHaveBeenCalled()
  cold.messageQueue.length = 0
})

// Security review #2: a read error must not turn into an empty snapshot written over the history
it('never writes over a session file that exists but cannot be read', async () => {
  if (process.getuid?.() === 0) return // root reads a 000 file
  const h = harness('unreadable')
  // Saved with the fixed name, so the startup fix-up has nothing to patch. A legacy name would start
  // an async header patch (read, temp file, rename) in reload() that races the chmod below: a patch
  // that lands after it replaces the file, and the replacement is readable again.
  const { orchestratorId, file } = await coldOrchestratorWithQueuedMessage(h, 'Atlas · Orchestrator')
  const bytes = readFileSync(file)
  const restarted = await reload()
  const cold = restarted.sessions.get(orchestratorId)!
  const persist = (m: Managed) => (restarted as unknown as { persistSession(m: unknown): void }).persistSession(m)

  chmodSync(file, 0o000) // EACCES: loadStoredSession returns null although the file is there
  try {
    // a cold persist (any metadata change) refuses instead of writing `messages: []`
    cold.name = 'Renamed while unreadable'
    persist(cold)
    await restarted.flushAllSessions()
    expect(cold.messagesLoaded).toBe(false)
    // a lazy load leaves it unloaded (retried later), not loaded-and-empty
    await restarted.getSession(orchestratorId)
    expect(cold.messagesLoaded).toBe(false)
    // the header-only write can't read it either and leaves the file alone
    cold.name = 'Atlas orchestrator'
    expect(restarted.syncOrchestratorNames(h.workspace.id)).toEqual([orchestratorId])
    await restarted.flushAllSessions()
    await new Promise(resolve => setTimeout(resolve, 20))
  } finally {
    chmodSync(file, 0o600)
  }
  expect(readFileSync(file).equals(bytes)).toBe(true)

  // Readable again: the next load gets the whole history, and a persist keeps it
  const turns = trapTurns(restarted)
  await restarted.getSession(orchestratorId)
  expect(cold.messagesLoaded).toBe(true)
  expect(cold.messages).toHaveLength(3)
  cold.messageQueue.length = 0
  persist(cold)
  await restarted.flushAllSessions()
  expect(loadStoredSession(h.workspace.rootPath, orchestratorId)!.messages).toHaveLength(3)
  void turns
})

it('a brand-new session whose file is not written yet still persists (no file is not an unreadable file)', async () => {
  const h = harness('newfile')
  const session = await h.manager.createSession(h.workspace.id, { name: 'Fresh' })
  await h.manager.flushAllSessions()
  const managed = h.runtime.sessions.get(session.id)!
  managed.name = 'Fresh 2'
  ;(h.manager as unknown as { persistSession(m: unknown): void }).persistSession(managed)
  await h.manager.flushAllSessions()
  expect(loadStoredSession(h.workspace.rootPath, session.id)!.name).toBe('Fresh 2')
})

it('a private session is never an orchestrator, so it keeps normal naming (S9)', async () => {
  const h = harness('private')
  const { project, orchestratorId } = await enter(h, 'Atlas')
  const orchestrator = h.runtime.sessions.get(orchestratorId)!
  // Even if config named it, a private session is not an orchestrator (the project would carry private context)
  orchestrator.isPrivate = true
  orchestrator.name = 'Private chat'
  expect(h.manager.syncOrchestratorNames(h.workspace.id)).toEqual([])
  expect(orchestrator.name).toBe('Private chat')
  await h.manager.renameSession(orchestratorId, 'Still renamable')
  expect(orchestrator.name).toBe('Still renamable')
  expect(loadProject(h.workspace.rootPath, project.slug)!.config.orchestratorSessionId).toBe(orchestratorId)
})

it('projects:getState returns the ledger from the project folder, or null', async () => {
  const h = harness('getstate')
  const { project } = await enter(h, 'Atlas')
  await expect(h.call(projects.GET_STATE, h.workspace.id, project.slug)).resolves.toEqual({ markdown: null })
  const loaded = loadProject(h.workspace.rootPath, project.slug)!
  writeProjectState(loaded.folderPath, '# State\n\nShipping the thing.\n')
  const byId = await h.call(projects.GET_STATE, h.workspace.id, project.id) as { markdown: string }
  expect(byId.markdown).toContain('Shipping the thing.')
  expect((await h.call(projects.GET_STATE, h.workspace.id, project.slug) as { markdown: string }).markdown).toBe(byId.markdown)
  // unknown project / workspace / junk id: null, never a path read
  await expect(h.call(projects.GET_STATE, h.workspace.id, 'nope')).resolves.toEqual({ markdown: null })
  await expect(h.call(projects.GET_STATE, h.workspace.id, '../../etc')).resolves.toEqual({ markdown: null })
  await expect(h.call(projects.GET_STATE, h.workspace.id, 42)).resolves.toEqual({ markdown: null })
  await expect(h.call(projects.GET_STATE, 'no-such-workspace', project.slug)).resolves.toEqual({ markdown: null })
})

// Race regressions (security re-check): the rename patch for a cold orchestrator is queued, not yet
// applied, when something else touches the session. None of these may lose the name, drop history or
// start a turn.
it('RACE: a lazy load started right after a cold rename sees the new name and the full history', async () => {
  const h = harness('race1')
  const { project, orchestratorId, file } = await coldOrchestratorWithQueuedMessage(h, 'Atlas · Orchestrator')
  const before = messageLines(file)
  const restarted = await reload()
  trapTurns(restarted)
  const cold = restarted.sessions.get(orchestratorId)!
  updateProject(h.workspace.rootPath, project.slug, { name: 'Atlas Prime' })
  restarted.syncOrchestratorNames(h.workspace.id, { projectId: project.id, previousName: 'Atlas' })
  await restarted.getSession(orchestratorId) // no delay: the patch is still in flight
  expect(cold.name).toBe('Atlas Prime · Orchestrator')
  expect(cold.messages).toHaveLength(3)
  await restarted.flushAllSessions()
  expect(messageLines(file)).toHaveLength(before.length)
  expect(readSessionHeader(file)!.name).toBe('Atlas Prime · Orchestrator')
  cold.messageQueue.length = 0
})

it('RACE: a cold persist right after a rename is queued keeps the new name and every message', async () => {
  const h = harness('race2')
  const { project, orchestratorId, file } = await coldOrchestratorWithQueuedMessage(h, 'Atlas · Orchestrator')
  const before = messageLines(file)
  const restarted = await reload()
  trapTurns(restarted)
  const cold = restarted.sessions.get(orchestratorId)!
  updateProject(h.workspace.rootPath, project.slug, { name: 'Atlas Prime' })
  restarted.syncOrchestratorNames(h.workspace.id, { projectId: project.id, previousName: 'Atlas' })
  ;(restarted as unknown as { persistSession(m: unknown): void }).persistSession(cold) // another metadata change
  await new Promise(resolve => setTimeout(resolve, 50))
  await restarted.flushAllSessions()
  expect(readSessionHeader(file)!.name).toBe('Atlas Prime · Orchestrator')
  expect(messageLines(file)).toHaveLength(before.length)
  cold.messageQueue.length = 0
})

it('RACE: two renames back to back with a load in between end on the last name, in memory and on disk', async () => {
  const h = harness('race3')
  const { project, orchestratorId, file } = await coldOrchestratorWithQueuedMessage(h, 'Atlas · Orchestrator')
  const restarted = await reload()
  trapTurns(restarted)
  const cold = restarted.sessions.get(orchestratorId)!
  updateProject(h.workspace.rootPath, project.slug, { name: 'B' })
  restarted.syncOrchestratorNames(h.workspace.id, { projectId: project.id, previousName: 'Atlas' })
  updateProject(h.workspace.rootPath, project.slug, { name: 'C' })
  restarted.syncOrchestratorNames(h.workspace.id, { projectId: project.id, previousName: 'B' })
  await restarted.getSession(orchestratorId)
  await restarted.flushAllSessions()
  expect(cold.name).toBe('C · Orchestrator')
  expect(readSessionHeader(file)!.name).toBe('C · Orchestrator')
  cold.messageQueue.length = 0
})
