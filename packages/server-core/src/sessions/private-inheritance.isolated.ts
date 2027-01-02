import { afterAll, expect, it, mock, spyOn } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentTeam } from '@craft-agent/shared/teams/types'
import type { HandlerDeps } from '../handlers/handler-deps'
import type { HandlerFn, RpcServer } from '../transport/types'

const configDir = mkdtempSync(join(tmpdir(), 'private-inheritance-'))
process.env.CRAFT_CONFIG_DIR = configDir
afterAll(() => rmSync(configDir, { recursive: true, force: true }))

// Exercise the actual agent callbacks with an inert backend and no provider calls.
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

const { addWorkspace, addLlmConnection, saveConfig } = await import('@craft-agent/shared/config')
const { loadWorkspaceConfig, saveWorkspaceConfig } = await import('@craft-agent/shared/workspaces')
const { RPC_CHANNELS } = await import('@craft-agent/shared/protocol')
const { loadLabelConfig } = await import('@craft-agent/shared/labels/storage')
const { loadSession, sessionPersistenceQueue, writeSessionJsonl, getSessionFilePath } = await import('@craft-agent/shared/sessions')
const { isTaskPrivate, setTaskPrivate, taskDir, taskYamlPath } = await import('@craft-agent/shared/tasks')
const { getSessionScopedToolCallbacks } = await import('../../../shared/src/agent/session-scoped-tool-callback-registry')
const { SessionManager, createManagedSession, setSessionPlatform } = await import('./SessionManager')
const { withPrivateDefaultPublication } = await import('./private-policy/default-publication')
const { assertPathReadable, PrivateUnlockStore } = await import('./private-access')
const { createPrivatePushFilter } = await import('./private-events')
const { registerFilesHandlers } = await import('../handlers/rpc/files')
const { registerSessionsHandlers } = await import('../handlers/rpc/sessions')
const { registerSettingsHandlers } = await import('../handlers/rpc/settings')
const { registerTasksHandlers } = await import('../handlers/rpc/tasks')

saveConfig({ workspaces: [], activeWorkspaceId: null, activeSessionId: null })
const logger = { info() {}, warn() {}, error() {}, debug() {} }
const platform = { logger, appRootPath: configDir, resourcesPath: configDir, isPackaged: false }
setSessionPlatform(platform as Parameters<typeof setSessionPlatform>[0])

function harness(name: string) {
  const workspace = addWorkspace({ name, rootPath: join(configDir, name) })
  const manager = new SessionManager()
  // The fixture creates every session through the production creation path and needs no startup watchers.
  manager.waitForSessionsLoaded = async () => {}
  const store = new PrivateUnlockStore()
  const handlers = new Map<string, HandlerFn>()
  const server = { handle(channel: string, handler: HandlerFn) { handlers.set(channel, handler) } } as RpcServer
  const deps = { sessionManager: manager, platform, privateUnlocks: store } as unknown as HandlerDeps
  registerFilesHandlers(server, deps)
  registerSessionsHandlers(server, deps)
  registerSettingsHandlers(server, deps)
  registerTasksHandlers(server, deps)
  const pushFilter = createPrivatePushFilter(id => manager.getSessionPrivacy(id), store)
  const announcements = new Map<string, { runtimePrivate?: boolean; storedPrivate?: boolean }>()
  manager.setEventSink((channel, _target, ...args) => {
    const event = args[0]
    if (channel !== RPC_CHANNELS.sessions.EVENT || event?.type !== 'session_created') return
    announcements.set(event.sessionId, {
      runtimePrivate: manager.getSessionSnapshot(event.sessionId)?.isPrivate,
      storedPrivate: loadSession(workspace.rootPath, event.sessionId)?.isPrivate,
    })
  })
  const call = async (clientId: string, channel: string, ...args: unknown[]) =>
    handlers.get(channel)!({ clientId, workspaceId: workspace.id, webContentsId: null }, ...args)
  const create = (client: string, options?: Parameters<typeof manager.createSession>[1]) =>
    call(client, RPC_CHANNELS.sessions.CREATE, workspace.id, options)
  const move = (client: string, id: string, isPrivate: boolean) =>
    call(client, RPC_CHANNELS.sessions.COMMAND, id, { type: 'setPrivate', isPrivate })
  const get = (client: string, id: string) => call(client, RPC_CHANNELS.sessions.GET_MESSAGES, id)
  const setDefault = (mode: 'standard' | 'strict') => handlers.get(RPC_CHANNELS.privacy.SET_DEFAULT_PRIVATE_MODE)!(
    { clientId: unlocked, workspaceId: workspace.id, webContentsId: null,
      workspaceAttachment: { id: 'fixture', signal: new AbortController().signal } }, workspace.id, mode)
  return { workspace, manager, store, announcements, pushFilter, call, create, move, get, setDefault }
}

function startAgent(manager: InstanceType<typeof SessionManager>, sessionId: string) {
  const runtime = manager as unknown as {
    sessions: Map<string, unknown>
    getOrCreateAgent(session: unknown): Promise<{
      onSpawnSession(request: { name: string; prompt: string }): Promise<{ sessionId: string }>
    }>
  }
  return runtime.getOrCreateAgent(runtime.sessions.get(sessionId))
}

const locked = 'locked'
const unlocked = 'unlocked'
const { sessions, workspace: privateSettings, tasks } = RPC_CHANNELS

it('refuses another remote transfer if the workspace default changes during a held Pi handoff', async () => {
  const { workspace, manager, create } = harness('handoff-provider-drift')
  addLlmConnection({ slug: 'drift-pi', name: 'Fixture Pi', providerType: 'pi', piAuthProvider: 'openai', authType: 'api_key', defaultModel: 'gpt-4.1', createdAt: 1 })
  addLlmConnection({ slug: 'drift-anthropic', name: 'Fixture Anthropic', providerType: 'anthropic', authType: 'api_key', defaultModel: 'fixture', createdAt: 1 })
  const config = loadWorkspaceConfig(workspace.rootPath)!
  config.defaults = { ...config.defaults, defaultLlmConnection: 'drift-pi' }
  saveWorkspaceConfig(workspace.rootPath, config)
  const source = await create(unlocked)
  const managed = (manager as any).sessions.get(source.id)
  expect(managed.llmConnection).toBeUndefined()
  managed.messages = [{ id: 'sent', role: 'user', content: 'synthetic', timestamp: 1 }]
  const entered = Promise.withResolvers<void>()
  const result = Promise.withResolvers<string | null>()
  const drained = Promise.withResolvers<void>()
  let starts = 0
  ;(manager as any).createUtilityAgent = () => ({ destroy() {}, startIsolatedSummary(_prompt: string, opts: { beforeSend: () => void }) {
    starts++
    opts.beforeSend()
    entered.resolve()
    return { result: result.promise, drained: drained.promise, cancel() {} }
  } })
  const first = manager.exportRemoteSessionTransfer(source.id, workspace.id)
  const firstResult = first.then(value => ({ value }), error => ({ error }))
  try {
    await entered.promise
    const changed = loadWorkspaceConfig(workspace.rootPath)!
    changed.defaults = { ...changed.defaults, defaultLlmConnection: 'drift-anthropic' }
    saveWorkspaceConfig(workspace.rootPath, changed)
    await expect(manager.exportRemoteSessionTransfer(source.id, workspace.id)).rejects.toMatchObject({ code: 'HANDOFF_DRAIN_PENDING' })
    expect(starts).toBe(1)
  } finally {
    result.resolve('synthetic')
    drained.resolve()
  }
  expect(await firstResult).toHaveProperty('error')
  ;(manager as any).createUtilityAgent = () => ({
    postInit: async () => ({ authInjected: true }),
    runMiniCompletion: async () => 'after drain',
    destroy() {},
  })
  expect((await manager.exportRemoteSessionTransfer(source.id, workspace.id))?.summary).toBe('after drain')
  await manager.flushAllSessions()
})

it('honors a saved default for new Boolean requests without changing Legacy inheritance', async () => {
  const { workspace, manager, announcements, call, create, move } = harness('saved-default')
  expect(await call(unlocked, privateSettings.PRIVATE_ENABLE, workspace.id, '123456')).toEqual({ ok: true })
  expect(await call(unlocked, privateSettings.PRIVATE_UNLOCK, workspace.id, '123456')).toEqual({ ok: true })
  const legacy = await create(unlocked, { isPrivate: true })
  const publicSession = await create(unlocked)
  for (const mode of ['strict', 'standard'] as const) {
    const config = loadWorkspaceConfig(workspace.rootPath)!
    config.defaultPrivateMode = mode
    saveWorkspaceConfig(workspace.rootPath, config)
    const count = announcements.size
    await expect(create(unlocked, { isPrivate: true })).rejects.toThrow('unavailable')
    await expect(create(unlocked, { isPrivate: true, parentSessionId: publicSession.id })).rejects.toThrow('unavailable')
    await expect(create(unlocked, { isPrivate: true, parentSessionId: legacy.id })).rejects.toThrow('unavailable')
    expect(announcements.size).toBe(count)
    await expect(move(unlocked, publicSession.id, true)).rejects.toThrow('unavailable')
    expect(manager.getSessionSnapshot(publicSession.id)?.isPrivate).toBeFalsy()
    const child = await create(unlocked, { parentSessionId: legacy.id })
    expect(child.isPrivate).toBe(true)
    expect(child.privacyMode).toBeUndefined()
    expect((await create(unlocked)).isPrivate).toBeFalsy()
  }
  await move(unlocked, legacy.id, false)
  expect(manager.getSessionSnapshot(legacy.id)?.isPrivate).toBeFalsy()
  await manager.flushAllSessions()
})

it('refuses a Boolean move if a saved preference changes while recovery ownership is pending', async () => {
  const { workspace, manager, call, create, move } = harness('default-move-race')
  expect(await call(unlocked, privateSettings.PRIVATE_ENABLE, workspace.id, '123456')).toEqual({ ok: true })
  expect(await call(unlocked, privateSettings.PRIVATE_UNLOCK, workspace.id, '123456')).toEqual({ ok: true })
  const session = await create(unlocked)
  let release!: () => void
  const barrier = new Promise<void>(resolve => { release = resolve })
  ;(manager as any).recoveryOwnershipWrites.set(session.id, barrier)
  const moving = move(unlocked, session.id, true)
  await Promise.resolve()
  const config = loadWorkspaceConfig(workspace.rootPath)!
  config.defaultPrivateMode = 'standard'
  saveWorkspaceConfig(workspace.rootPath, config)
  release()
  await expect(moving).rejects.toThrow('Private policy transition is unavailable')
  expect(manager.getSessionSnapshot(session.id)?.isPrivate).toBeFalsy()
  expect(loadSession(workspace.rootPath, session.id)?.isPrivate).toBeFalsy()
  await manager.flushAllSessions()
})

it('orders a saved preference before a queued default-based session publication', async () => {
  const { workspace, manager, call, create, setDefault, announcements } = harness('default-publication-race')
  expect(await call(unlocked, privateSettings.PRIVATE_ENABLE, workspace.id, '123456')).toEqual({ ok: true })
  expect(await call(unlocked, privateSettings.PRIVATE_UNLOCK, workspace.id, '123456')).toEqual({ ok: true })
  let release!: () => void
  let entered!: () => void
  const enteredPromise = new Promise<void>(resolve => { entered = resolve })
  const barrier = new Promise<void>(resolve => { release = resolve })
  const holding = withPrivateDefaultPublication(workspace.id, async () => { entered(); await barrier })
  await enteredPromise
  const saving = setDefault('strict')
  // The handler imports the workspace module before entering the queue.
  await new Promise(resolve => setTimeout(resolve, 0))
  const creating = create(unlocked, { isPrivate: true })
  release()
  await holding
  await saving
  await expect(creating).rejects.toThrow('Strict Private is unavailable')
  expect(announcements.size).toBe(0)
  await manager.flushAllSessions()
})

it('holds a preference write until an in-flight default-based header is published', async () => {
  const { workspace, manager, call, create, setDefault } = harness('default-header-race')
  expect(await call(unlocked, privateSettings.PRIVATE_ENABLE, workspace.id, '123456')).toEqual({ ok: true })
  expect(await call(unlocked, privateSettings.PRIVATE_UNLOCK, workspace.id, '123456')).toEqual({ ok: true })
  const reachedSave = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const flush = sessionPersistenceQueue.flush.bind(sessionPersistenceQueue)
  const spy = spyOn(sessionPersistenceQueue, 'flush').mockImplementationOnce(async id => {
    await flush(id)
    reachedSave.resolve()
    await resume.promise
  })
  const creating = create(unlocked, { isPrivate: true })
  let saved = false
  let saving: Promise<unknown> | undefined
  try {
    await reachedSave.promise
    saving = setDefault('strict').then((result: unknown) => { saved = true; return result })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(saved).toBe(false)
    resume.resolve()
    const created = await creating
    await saving
    expect(loadSession(workspace.rootPath, created.id)?.isPrivate).toBe(true)
    expect(loadWorkspaceConfig(workspace.rootPath)?.defaultPrivateMode).toBe('strict')
  } finally {
    resume.resolve()
    await creating.catch(() => {})
    await saving?.catch(() => {})
    spy.mockRestore()
  }
  await manager.flushAllSessions()
})

it('keeps the PIN and Legacy visibility until an active handoff has drained', async () => {
  const { workspace, manager, call, create } = harness('disable-handoff')
  expect(await call(unlocked, privateSettings.PRIVATE_ENABLE, workspace.id, '123456')).toEqual({ ok: true })
  expect(await call(unlocked, privateSettings.PRIVATE_UNLOCK, workspace.id, '123456')).toEqual({ ok: true })
  const source = await create(unlocked, { isPrivate: true })
  const managed = (manager as any).sessions.get(source.id)
  const release = (manager as any).beginPiHandoff(managed)
  const pinHash = loadWorkspaceConfig(workspace.rootPath)?.privateSessions?.pinHash
  expect(pinHash).toBeDefined()
  const availability = spyOn(manager, 'assertPrivateDisableAvailable')
  try {
    expect(await call(unlocked, privateSettings.PRIVATE_DISABLE, workspace.id, '000000')).toMatchObject({ ok: false, code: 'wrong_pin' })
    expect(availability).not.toHaveBeenCalled()
    expect(loadWorkspaceConfig(workspace.rootPath)?.privateSessions?.pinHash).toBe(pinHash)
    expect(manager.getSessionSnapshot(source.id)?.isPrivate).toBe(true)
    await expect(call(unlocked, privateSettings.PRIVATE_DISABLE, workspace.id, '123456')).rejects.toMatchObject({ code: 'HANDOFF_DRAIN_PENDING' })
    expect(availability).toHaveBeenCalledTimes(1)
    expect(loadWorkspaceConfig(workspace.rootPath)?.privateSessions?.pinHash).toBe(pinHash)
    expect(manager.getSessionSnapshot(source.id)?.isPrivate).toBe(true)
  } finally {
    availability.mockRestore()
    release()
  }
  expect(await call(unlocked, privateSettings.PRIVATE_DISABLE, workspace.id, '123456')).toMatchObject({ ok: true, moved: 1 })
  expect(loadWorkspaceConfig(workspace.rootPath)?.privateSessions).toBeUndefined()
  await manager.flushAllSessions()
})

it('holds new handoffs out until PIN disable finishes moving Legacy sessions', async () => {
  const { workspace, manager, call, create } = harness('disable-publication')
  expect(await call(unlocked, privateSettings.PRIVATE_ENABLE, workspace.id, '123456')).toEqual({ ok: true })
  expect(await call(unlocked, privateSettings.PRIVATE_UNLOCK, workspace.id, '123456')).toEqual({ ok: true })
  const source = await create(unlocked, { isPrivate: true })
  const managed = (manager as any).sessions.get(source.id)
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const clear = manager.clearPrivateSessions.bind(manager)
  manager.clearPrivateSessions = async id => { entered.resolve(); await resume.promise; return clear(id) }
  const disabling = call(unlocked, privateSettings.PRIVATE_DISABLE, workspace.id, '123456')
  try {
    await entered.promise
    expect(() => (manager as any).beginPiHandoff(managed)).toThrow('handoff')
  } finally {
    resume.resolve()
  }
  expect(await disabling).toMatchObject({ ok: true, moved: 1 })
  await manager.flushAllSessions()
})

it('keeps cold queued cards out of a real continued-session publication and does not replay them', async () => {
  const { workspace, manager, create } = harness('cold-continuation')
  const source = await create(unlocked)
  const stored = loadSession(workspace.rootPath, source.id)!
  stored.messages = [
    { id: 'sent', type: 'user', content: 'sent-marker', timestamp: 1 },
    { id: 'queued', type: 'user', content: 'queued-secret-marker', timestamp: 2, isQueued: true },
  ] as never
  writeSessionJsonl(getSessionFilePath(workspace.rootPath, source.id), stored)
  const managed = (manager as any).sessions.get(source.id)
  managed.messagesLoaded = false
  managed.messages = []
  let replayCount = 0
  let prompt = ''
  ;(manager as any).handoffBackendContext = () => ({ provider: 'pi', connection: { slug: 'synthetic-pi' }, resolvedModel: 'fixture' })
  ;(manager as any).processNextQueuedMessage = (_id: string, release?: () => void) => { replayCount++; release?.() }
  ;(manager as any).createUtilityAgent = () => ({ destroy() {}, startIsolatedSummary(input: string, options: { beforeSend: () => void }) {
    options.beforeSend()
    prompt = input
    return { result: Promise.resolve('synthetic summary'), drained: Promise.resolve(), cancel() {} }
  } })
  const result = await manager.continueSessionInNewSession(source.id, true)
  const target = (manager as any).sessions.get(result.sessionId)
  await target.pendingHandoffSummary
  expect(prompt).toContain('sent-marker')
  expect(prompt).not.toContain('queued-secret-marker')
  expect(managed.messagesLoaded).toBe(false)
  expect(replayCount).toBe(0)
  await manager.getSession(source.id)
  await new Promise(resolve => setImmediate(resolve))
  expect(replayCount).toBe(1)
  expect(managed.messageQueue).toHaveLength(1)
  await manager.flushAllSessions()
})

it('registers browser callbacks before a branch candidate is published', async () => {
  const workspace = addWorkspace({ name: 'Browser candidate', rootPath: join(configDir, 'browser-candidate') })
  const manager = new SessionManager()
  manager.setRpcServer({} as RpcServer)
  const candidate = createManagedSession({ id: 'browser-candidate' }, workspace, { messagesLoaded: true })
  await (manager as any).getOrCreateAgent(candidate)
  const browser = getSessionScopedToolCallbacks(candidate.id)?.browserPaneFns
  expect(browser).toBeDefined()
  await expect(browser!.listWindows()).rejects.toThrow('Browser pane manager unavailable')
  const local = { setSessionPathResolver: () => {}, listInstancesAsync: async () => [] }
  manager.setBrowserPaneManager(local as never)
  expect(await browser!.listWindows()).toEqual([])
})

it('persists private chat, spawned child and task privacy before the first announcement', async () => {
  const { workspace, manager, store, announcements, pushFilter, call, create, get } = harness('creation')
  await expect(create(locked, { name: 'Fixture label', isPrivate: true })).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
  store.unlock(unlocked, workspace.id)
  await expect(create(unlocked, { isPrivate: true })).rejects.toThrow('not enabled')
  store.lock(unlocked, workspace.id)
  expect(announcements.size).toBe(0)
  expect(await call(unlocked, privateSettings.PRIVATE_ENABLE, workspace.id, '123456')).toEqual({ ok: true })
  expect(await call(unlocked, privateSettings.PRIVATE_UNLOCK, workspace.id, '123456')).toEqual({ ok: true })

  const parent = await create(unlocked, { name: 'Fixture private chat', isPrivate: true })
  expect(parent).toMatchObject({ isPrivate: true })
  await expect(create(locked, { parentSessionId: parent.id })).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })

  const agent = await startAgent(manager, parent.id)
  const send = mock(async () => {})
  manager.sendMessage = send
  const child = await agent.onSpawnSession({ name: 'Fixture child', prompt: 'Fixture first message' })
  expect(send).toHaveBeenCalledWith(child.sessionId, 'Fixture first message', undefined)
  const task = await getSessionScopedToolCallbacks(parent.id)!.createTaskFn!({
    title: 'Fixture private task', description: 'Fixture task goal',
  })
  for (const id of [parent.id, child.sessionId, task.orchestratorSessionId]) {
    expect(announcements.get(id)).toEqual({ runtimePrivate: true, storedPrivate: true })
    await expect(get(locked, id)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
    expect(await get(unlocked, id)).toMatchObject({ id, isPrivate: true })
  }
  const delta = { type: 'text_delta', sessionId: child.sessionId, delta: 'Fixture reply' }
  expect(pushFilter(sessions.EVENT, [delta], locked)).toBeNull()
  expect(pushFilter(sessions.EVENT, [delta], unlocked)).toEqual([delta])

  expect(task.taskLabelId).toMatch(/^task-task-/)
  expect(JSON.stringify(loadLabelConfig(workspace.rootPath))).not.toContain(task.slug)
  expect(await call(locked, tasks.LIST, workspace.id)).not.toContain(task.slug)
  expect(await call(unlocked, tasks.LIST, workspace.id)).toContain(task.slug)
  await expect(call(locked, tasks.GET, workspace.id, task.slug)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
  await expect(call(locked, tasks.GET_RESULTS, workspace.id, task.slug)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
  expect(await call(unlocked, tasks.GET, workspace.id, task.slug)).toMatchObject({ spec: { goal: 'Fixture task goal' } })
  const yamlPath = taskYamlPath(workspace.rootPath, task.slug)
  await expect(assertPathReadable({ clientId: locked }, yamlPath, manager, store)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
  await assertPathReadable({ clientId: unlocked }, yamlPath, manager, store)
  const directories = async (client: string) => (await call(client, RPC_CHANNELS.fs.LIST_DIRECTORY, join(workspace.rootPath, 'tasks')))
    .entries.map((entry: { name: string }) => entry.name)
  expect(await directories(locked)).not.toContain(task.slug)
  expect(await directories(unlocked)).toContain(task.slug)
  await expect(call(locked, tasks.RUN, workspace.id, { slug: task.slug })).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
  const publicParent = await create(locked, { name: 'Fixture public chat' })
  await startAgent(manager, publicParent.id)
  const publicTask = await getSessionScopedToolCallbacks(publicParent.id)!.createTaskFn!({
    title: 'Fixture public task', description: 'Public task goal',
  })
  expect(await call(locked, tasks.GET, workspace.id, publicTask.slug)).toMatchObject({ spec: { goal: 'Public task goal' } })
  await manager.deleteSession(task.orchestratorSessionId)
  await expect(call(locked, tasks.GET, workspace.id, task.slug)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
  await manager.flushAllSessions()
})

it('moves the entire subtree in both directions and preflights release for a mixed family', async () => {
  const { workspace, manager, call, create, move, get } = harness('cascade')
  expect(await call(unlocked, privateSettings.PRIVATE_ENABLE, workspace.id, '123456')).toEqual({ ok: true })
  expect(await call(unlocked, privateSettings.PRIVATE_UNLOCK, workspace.id, '123456')).toEqual({ ok: true })
  const root = await create(locked, { name: 'Public parent' })
  const child = await create(locked, { parentSessionId: root.id })
  const grandchild = await create(unlocked, { parentSessionId: child.id, isPrivate: true })
  const sibling = await create(locked, { parentSessionId: root.id })
  const unrelated = await create(locked)
  const other = addWorkspace({ name: 'Other example', rootPath: join(configDir, 'other-workspace') })
  const foreign = await manager.createSession(other.id, { parentSessionId: root.id })
  const family = [root, child, grandchild, sibling]
  await expect(move(locked, root.id, false)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
  expect((await get(unlocked, grandchild.id)).isPrivate).toBe(true)
  const inFlight = manager.createSession(workspace.id, { parentSessionId: root.id, name: 'In-flight child' })
  await move(locked, root.id, true)
  family.push(await inFlight)
  for (const { id } of family) {
    await expect(get(locked, id)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
    expect(loadSession(workspace.rootPath, id)?.isPrivate).toBe(true)
  }
  expect((await get(locked, unrelated.id)).isPrivate).toBeUndefined()
  expect(manager.getSessionSnapshot(foreign.id)?.isPrivate).toBeUndefined()
  await move(unlocked, root.id, false)
  for (const { id } of family) {
    expect((await get(locked, id)).isPrivate).toBeUndefined()
    expect(loadSession(workspace.rootPath, id)?.isPrivate).toBeUndefined()
  }
})

for (const fail of [false, true]) {
  it(fail ? 'leaves no task artifacts after a deferred privacy write fails' : 'publishes a deferred task only after inheriting its source privacy', async () => {
    const { workspace, manager, announcements, call, create, move } = harness(fail ? 'deferred-failure' : 'deferred-success')
    expect(await call(unlocked, privateSettings.PRIVATE_ENABLE, workspace.id, '123456')).toEqual({ ok: true })
    expect(await call(unlocked, privateSettings.PRIVATE_UNLOCK, workspace.id, '123456')).toEqual({ ok: true })
    const parent = await create(locked)
    await startAgent(manager, parent.id)
    await manager.flushAllSessions()

    const reachedSave = Promise.withResolvers<string>()
    const resumeCreation = Promise.withResolvers<void>()
    const flush = sessionPersistenceQueue.flush.bind(sessionPersistenceQueue)
    const flushSpy = spyOn(sessionPersistenceQueue, 'flush').mockImplementationOnce(async id => {
      await flush(id)
      reachedSave.resolve(id)
      await resumeCreation.promise
    })
    const input = { title: 'Deferred fixture', description: 'Deferred fixture goal' }
    const slug = 'deferred-fixture'
    const yaml = taskYamlPath(workspace.rootPath, slug)
    const creating = getSessionScopedToolCallbacks(parent.id)!.createTaskFn!(input)
    const orchestrator = await reachedSave.promise
    const patch = sessionPersistenceQueue.patchHeader.bind(sessionPersistenceQueue)
    const patchSpy = spyOn(sessionPersistenceQueue, 'patchHeader').mockImplementation(async (root, id, fields) => {
      if (fail && id === orchestrator) throw new Error('Fixture privacy write failed')
      await patch(root, id, fields)
    })
    try {
      expect(existsSync(yaml)).toBe(false)
      await move(locked, parent.id, true)
      expect(existsSync(yaml)).toBe(false)
      expect(await call(locked, tasks.LIST, workspace.id)).not.toContain(slug)
      expect(announcements.has(orchestrator)).toBe(false)
      resumeCreation.resolve()
      if (fail) {
        await expect(creating).rejects.toThrow('Fixture privacy write failed')
        expect(existsSync(yaml)).toBe(false)
        expect(isTaskPrivate(workspace.rootPath, slug)).toBe(false)
        expect(announcements.has(orchestrator)).toBe(false)
        expect(manager.getSessionSnapshot(orchestrator)).toBeNull()
        expect(loadSession(workspace.rootPath, orchestrator)).toBeNull()
      } else {
        expect(await creating).toMatchObject({ slug, orchestratorSessionId: orchestrator })
        expect(announcements.get(orchestrator)).toEqual({ runtimePrivate: true, storedPrivate: true })
        await expect(call(locked, tasks.GET, workspace.id, slug)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
        expect(await call(unlocked, tasks.GET, workspace.id, slug)).toMatchObject({ spec: { goal: input.description } })
      }
    } finally {
      resumeCreation.resolve()
      await creating.catch(() => {})
      flushSpy.mockRestore()
      patchSpy.mockRestore()
      await manager.flushAllSessions()
    }
  })
}

it('enumerates marked task folders for agent tools, including markers without a session or spec', () => {
  const { workspace, manager } = harness('agent-folders')
  const other = addWorkspace({ name: 'Other tool workspace', rootPath: join(configDir, 'other-tool-workspace') })
  setTaskPrivate(workspace.rootPath, 'orphan-fixture', true)
  setTaskPrivate(other.rootPath, 'remote-fixture', true)
  const ownFolder = taskDir(workspace.rootPath, 'orphan-fixture')
  const otherFolder = taskDir(other.rootPath, 'remote-fixture')
  expect(manager.getPrivateTaskToolFolders()).toEqual(expect.arrayContaining([ownFolder, otherFolder]))
  expect(manager.getPrivateTaskToolFolders(workspace.id)).not.toContain(ownFolder)
  expect(manager.getPrivateTaskToolFolders(workspace.id)).toContain(otherFolder)
})

it('keeps private handover reports off a public chief and preserves delegation state for a private chief', async () => {
  const { workspace, manager, announcements, pushFilter, call, create, move, get } = harness('handover')
  expect(await call(unlocked, privateSettings.PRIVATE_ENABLE, workspace.id, '123456')).toEqual({ ok: true })
  expect(await call(unlocked, privateSettings.PRIVATE_UNLOCK, workspace.id, '123456')).toEqual({ ok: true })
  const chief = await create(locked)
  const caller = await create(unlocked, { parentSessionId: chief.id, isPrivate: true })
  const runtime = manager as unknown as {
    sessions: Map<string, ReturnType<typeof import('./SessionManager').createManagedSession>>
    loadTeamsSafe(): AgentTeam[]
  }
  const member = runtime.sessions.get(caller.id)!
  const teams: AgentTeam[] = ['first-team', 'next-team'].map(slug => ({
    slug, name: slug, description: '', lead: 'lead', charter: '', path: '',
    profiles: [{ id: 'lead', name: 'Fixture lead', role: 'Fixture role', sources: [], skills: [], instructions: '', path: '' }],
  }))
  runtime.loadTeamsSafe = () => teams
  member.team = { teamSlug: 'first-team', profileId: 'lead' }
  member.delegation = {
    kind: 'team', title: 'Fixture assignment', task: 'Fixture task', status: 'running',
    startedAt: 1, updatedAt: 1, depth: 1, rounds: 2,
  }
  await startAgent(manager, caller.id)
  const teamsFns = getSessionScopedToolCallbacks(caller.id)!.teamsFns!
  const admit = mock(async () => ({ accepted: true, messageId: 'fixture-message', outcome: 'started' as const }))
  manager.admitMessage = admit
  const request = { team: 'next-team', task: 'Fixture follow-up', summary: 'Private fixture summary' }

  await expect(teamsFns.handoverToTeam(request)).rejects.toThrow('reports to a public session')
  expect(announcements.size).toBe(2)
  expect(manager.getSessions(workspace.id)).toHaveLength(2)
  expect(admit).not.toHaveBeenCalled()
  expect(member.delegation.status).toBe('running')

  // Recheck when a caller moves into Private while the next team's session is being saved.
  await move(unlocked, caller.id, false)
  const reachedSave = Promise.withResolvers<string>()
  const resumeCreation = Promise.withResolvers<void>()
  const flush = sessionPersistenceQueue.flush.bind(sessionPersistenceQueue)
  const flushSpy = spyOn(sessionPersistenceQueue, 'flush').mockImplementationOnce(async id => {
    await flush(id)
    reachedSave.resolve(id)
    await resumeCreation.promise
  })
  const pending = teamsFns.handoverToTeam(request)
  const pendingId = await reachedSave.promise
  try {
    await move(locked, caller.id, true)
    resumeCreation.resolve()
    await expect(pending).rejects.toThrow('reports to a public session')
    expect(announcements.has(pendingId)).toBe(false)
    expect(loadSession(workspace.rootPath, pendingId)).toBeNull()
    expect(admit).not.toHaveBeenCalled()
  } finally {
    resumeCreation.resolve()
    await pending.catch(() => {})
    flushSpy.mockRestore()
  }

  await move(locked, chief.id, true)
  const handover = await teamsFns.handoverToTeam(request)
  const child = await get(unlocked, handover.sessionId)
  expect(child).toMatchObject({
    isPrivate: true,
    parentSessionId: chief.id,
    delegation: { depth: 1, rounds: 0, handoverChain: ['first-team', 'next-team'] },
  })
  expect(announcements.get(child.id)).toEqual({ runtimePrivate: true, storedPrivate: true })
  expect(admit.mock.calls).toEqual([expect.arrayContaining([child.id, expect.stringContaining(request.summary)])])
  await expect(get(locked, child.id)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
  const metadataEvent = { type: 'session_metadata_changed', sessionId: child.id, changes: { delegation: child.delegation } }
  expect(pushFilter(sessions.EVENT, [metadataEvent], locked)).toBeNull()
  expect(pushFilter(sessions.EVENT, [metadataEvent], unlocked)).toEqual([metadataEvent])
  await manager.flushAllSessions()
})
