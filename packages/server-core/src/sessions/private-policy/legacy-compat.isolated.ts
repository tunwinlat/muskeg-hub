import { expect, it, mock } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

if (!process.env.LEGACY_COMPAT_CHILD) {
  it('checks gate-enabled Legacy compatibility in a synthetic profile', async () => {
    const home = mkdtempSync(join(tmpdir(), 'legacy-compat-'))
    const child = Bun.spawn([process.execPath, 'test', import.meta.path], {
      env: { ...process.env, HOME: home, CRAFT_CONFIG_DIR: join(home, 'config'), LEGACY_COMPAT_CHILD: '1' }, stdout: 'pipe', stderr: 'pipe',
    })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    try { expect({ code, output: out + err }).toMatchObject({ code: 0 }) }
    finally { rmSync(home, { recursive: true, force: true }) }
  }, 45000)
  it('keeps Boolean Legacy behavior on an unqualified rollout host', async () => {
    const home = mkdtempSync(join(tmpdir(), 'legacy-unqualified-'))
    const child = Bun.spawn([process.execPath, 'test', import.meta.path], {
      env: { ...process.env, HOME: home, CRAFT_CONFIG_DIR: join(home, 'config'), LEGACY_COMPAT_CHILD: '1', LEGACY_UNQUALIFIED: '1' }, stdout: 'pipe', stderr: 'pipe',
    })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    try { expect({ code, output: out + err }).toMatchObject({ code: 0 }) }
    finally { rmSync(home, { recursive: true, force: true }) }
  }, 45000)
} else {
  it('permits trusted Legacy continuation and rejects a naked wire parent', async () => {
    const real = await import('./managed-pi')
    const qualified = !process.env.LEGACY_UNQUALIFIED
    mock.module('./managed-pi', () => ({ ...real, STANDARD_PRIVATE_ADMISSION_READY: true, managedPiHostReadiness: () => ({ support: 'supported', releaseQualified: qualified, ready: qualified }) }))
    const backend = await import('@craft-agent/shared/agent/backend')
    mock.module('@craft-agent/shared/agent/backend', () => ({ ...backend, createBackendFromResolvedContext: () => ({
      supportsBranching: false, postInit: async () => ({}), getSummarizeCallback: () => undefined,
      setPermissionMode: () => {}, destroy: () => {},
    }) }))
    const { saveConfig, addWorkspace, addLlmConnection } = await import('@craft-agent/shared/config')
    const { createSession: createStored, loadSession, writeSessionJsonl, getSessionFilePath, sessionPersistenceQueue } = await import('@craft-agent/shared/sessions')
    const { loadWorkspaceConfig, saveWorkspaceConfig, hashPrivatePin } = await import('@craft-agent/shared/workspaces')
    const { RPC_CHANNELS } = await import('@craft-agent/shared/protocol')
    const { SessionManager, createManagedSession, setSessionPlatform } = await import('../SessionManager')
    const { PrivateUnlockStore } = await import('../private-access')
    const { registerSessionsHandlers } = await import('../../handlers/rpc/sessions')
    const { getSessionScopedToolCallbacks } = await import('../../../../shared/src/agent/session-scoped-tool-callback-registry')
    const { setTaskPrivate } = await import('@craft-agent/shared/tasks')
    saveConfig({ workspaces: [], activeWorkspaceId: null, activeSessionId: null })
    const workspace = addWorkspace({ name: 'Fixture', rootPath: join(process.env.HOME!, 'workspace') })
    addLlmConnection({ slug: 'pi-fixture', name: 'Fixture', providerType: 'pi', piAuthProvider: 'openai', authType: 'api_key', defaultModel: 'gpt-4.1', createdAt: 1 })
    const config = loadWorkspaceConfig(workspace.rootPath)!
    config.privateSessions = await hashPrivatePin('123456')
    saveWorkspaceConfig(workspace.rootPath, config)
    const logger = { info() {}, warn() {}, error() {}, debug() {} }
    const platform = { logger, appRootPath: process.env.HOME!, resourcesPath: process.env.HOME!, isPackaged: false }
    setSessionPlatform(platform as never)
    const manager = new SessionManager()
    manager.waitForSessionsLoaded = async () => {}
    const legacy = await createStored(workspace.rootPath, { isPrivate: true, llmConnection: 'pi-fixture', model: 'gpt-4.1' })
    const stored = loadSession(workspace.rootPath, legacy.id)!
    stored.sdkSessionId = 'legacy-sdk-id'
    stored.messages = [{ id: 'legacy-message', type: 'user', content: 'synthetic legacy', timestamp: 1 } as any]
    writeSessionJsonl(getSessionFilePath(workspace.rootPath, legacy.id), stored)
    const managed = createManagedSession(stored as never, workspace as never, { messagesLoaded: true,
      messages: [{ id: 'legacy-message', role: 'user', content: 'synthetic legacy', timestamp: 1 }] as any })
    ;(manager as any).sessions.set(legacy.id, managed)
    const store = new PrivateUnlockStore(); store.unlock('owner', workspace.id)
    const handlers = new Map<string, any>()
    registerSessionsHandlers({ handle: (name: string, fn: unknown) => handlers.set(name, fn) } as never,
      { sessionManager: manager, platform, privateUnlocks: store } as never)
    const ctx = { clientId: 'owner', workspaceId: workspace.id, webContentsId: null }
    try {
      const create = handlers.get(RPC_CHANNELS.sessions.CREATE)
      if (!qualified) {
        let preflights = 0
        ;(manager as any).getOrCreateAgent = async () => { preflights++; throw new Error('unexpected preflight') }
        for (const mode of ['standard', 'strict']) {
          const policy = await createStored(workspace.rootPath, { isPrivate: true, privacyMode: mode as any })
          const saved = loadSession(workspace.rootPath, policy.id)!
          ;(manager as any).sessions.set(policy.id, createManagedSession(saved as never, workspace as never, { messagesLoaded: true, messages: [] }))
          await expect(manager.createSession(workspace.id, { parentSessionId: policy.id })).rejects.toThrow('Private policy continuation')
          await expect(manager.createSession(workspace.id, { branchFromSessionId: policy.id, branchFromMessageId: 'message' })).rejects.toThrow('Private policy continuation')
        }
        expect(preflights).toBe(0)
        const booleanChild = await create(ctx, workspace.id, { isPrivate: true, llmConnection: 'pi-fixture', model: 'gpt-4.1' })
        expect(loadSession(workspace.rootPath, booleanChild.id)).toMatchObject({ isPrivate: true })
        const publicChat = await create(ctx, workspace.id, { llmConnection: 'pi-fixture', model: 'gpt-4.1' })
        await handlers.get(RPC_CHANNELS.sessions.COMMAND)(ctx, publicChat.id, { type: 'setPrivate', isPrivate: true })
        expect(manager.getSessionSnapshot(publicChat.id)?.isPrivate).toBe(true)
        await expect(create(ctx, workspace.id, { isPrivate: true, privacyMode: 'standard' })).rejects.toThrow('Private policy creation is unavailable')
        await expect(handlers.get(RPC_CHANNELS.sessions.COMMAND)(ctx, publicChat.id, { type: 'setPrivate', isPrivate: true, privacyMode: 'standard' })).rejects.toThrow('Private policy transition is unavailable')
        return
      }
      await expect(create(ctx, workspace.id, { parentSessionId: legacy.id })).rejects.toThrow('Private policy continuation')
      await expect(create(ctx, workspace.id, { parentSessionId: legacy.id, isPrivate: true })).rejects.toThrow('Private policy continuation')
      setTaskPrivate(workspace.rootPath, 'legacy-task-fixture', true)
      await expect(create(ctx, workspace.id, { taskSlug: 'legacy-task-fixture' })).rejects.toThrow('Private policy continuation')
      const agent = await (manager as any).getOrCreateAgent(managed)
      ;(manager as any).sendMessage = async () => {}
      for (const mode of ['standard', 'strict'] as const) {
        const current = loadWorkspaceConfig(workspace.rootPath)!
        current.defaultPrivateMode = mode
        saveWorkspaceConfig(workspace.rootPath, current)
        const spawned = await agent.onSpawnSession({ name: `Legacy child ${mode}`, prompt: 'synthetic' })
        const spawnedHeader = loadSession(workspace.rootPath, spawned.sessionId)
        expect(spawnedHeader).toMatchObject({ isPrivate: true })
        expect(spawnedHeader?.privacyMode).toBeUndefined()
        const task = await getSessionScopedToolCallbacks(legacy.id)!.createTaskFn!({ title: `Legacy task ${mode}`, description: 'synthetic' })
        const taskHeader = loadSession(workspace.rootPath, task.orchestratorSessionId)
        expect(taskHeader).toMatchObject({ isPrivate: true })
        expect(taskHeader?.privacyMode).toBeUndefined()
      }
      const restored = loadWorkspaceConfig(workspace.rootPath)!
      delete restored.defaultPrivateMode
      saveWorkspaceConfig(workspace.rootPath, restored)
      ;(manager as any).loadTeamsSafe = () => [{ slug: 'fixture-team', name: 'Fixture', description: '', lead: 'lead', charter: '', path: '',
        profiles: [{ id: 'lead', name: 'Lead', role: 'Fixture', sources: [], skills: [], instructions: '', path: '' }] }]
      ;(manager as any).admitMessage = async () => ({ messageId: 'synthetic', outcome: 'started' })
      const handover = await getSessionScopedToolCallbacks(legacy.id)!.teamsFns!.handoverToTeam({ team: 'fixture-team', task: 'synthetic', summary: 'synthetic' })
      expect(loadSession(workspace.rootPath, handover.sessionId)).toMatchObject({ isPrivate: true })
      ;(manager as any).getOrCreateAgent = async (session: any) => { session.agent = { ensureBranchReady: async () => {} }; return session.agent }
      const branchOptions = { isPrivate: true, branchFromSessionId: legacy.id, branchFromMessageId: 'legacy-message', llmConnection: 'pi-fixture', model: 'gpt-4.1' }
      const branch = await create(ctx, workspace.id, branchOptions)
      expect(loadSession(workspace.rootPath, branch.id)).toMatchObject({ isPrivate: true })
      expect(loadSession(workspace.rootPath, branch.id)?.privacyMode).toBeUndefined()
      store.lock('owner', workspace.id)
      await expect(create(ctx, workspace.id, branchOptions)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
      store.unlock('owner', workspace.id)
      const child = await manager.createSession(workspace.id, { parentSessionId: legacy.id })
      expect(loadSession(workspace.rootPath, child.id)).toMatchObject({ isPrivate: true })
      expect(loadSession(workspace.rootPath, child.id)?.privacyMode).toBeUndefined()
      ;(manager as any).attachHandoffSummary = async () => {}
      const continuation = await manager.continueSessionInNewSession(legacy.id, false)
      expect(loadSession(workspace.rootPath, continuation.sessionId)).toMatchObject({ isPrivate: true })
      const ordinary = await manager.createSession(workspace.id, { llmConnection: 'pi-fixture', model: 'gpt-4.1' })
      const ordinaryChild = await manager.createSession(workspace.id, { parentSessionId: ordinary.id })
      expect(loadSession(workspace.rootPath, ordinaryChild.id)?.isPrivate).toBeUndefined()
      expect(existsSync(join(workspace.rootPath, 'sessions', ordinary.id, '.private-policy-derived'))).toBe(false)
      const outside = addWorkspace({ name: 'Other fixture', rootPath: join(process.env.HOME!, 'other-workspace') })
      const foreignPublic = await manager.createSession(outside.id, { parentSessionId: ordinaryChild.id })
      expect(loadSession(outside.rootPath, foreignPublic.id)?.isPrivate).toBeUndefined()
      await expect(manager.createSession(outside.id, { parentSessionId: legacy.id })).rejects.toThrow('Private policy continuation')
      const unrelated = (manager as any).sessions.get(ordinaryChild.id)
      unrelated.parentSessionId = legacy.id
      await expect(manager.setSessionPrivate(legacy.id, true)).rejects.toThrow('Private policy authorization')
      expect(unrelated.isPrivate).toBeUndefined()
      unrelated.parentSessionId = ordinary.id
      let releaseSummary!: () => void, summaryStarted!: () => void
      const started = new Promise<void>(resolve => { summaryStarted = resolve })
      const blocked = new Promise<void>(resolve => { releaseSummary = resolve })
      ;(manager as any).attachHandoffSummary = async () => { summaryStarted(); await blocked }
      const continued = await manager.continueSessionInNewSession(ordinary.id, false)
      await started
      const target = (manager as any).sessions.get(continued.sessionId)
      const pendingSummary = target.pendingHandoffSummary
      try {
        await expect(manager.setSessionPrivateStandard(ordinary.id, () => {}, 'standard')).rejects.toMatchObject({ code: 'HANDOFF_DRAIN_PENDING' })
        expect(manager.getSessionSnapshot(ordinary.id)?.isPrivate).toBeUndefined()
      } finally { releaseSummary() }
      await pendingSummary
      await manager.setSessionPrivateStandard(ordinary.id, () => {}, 'standard')
      expect(loadSession(workspace.rootPath, ordinary.id)?.privacyMode).toBe('standard')
      expect(loadSession(workspace.rootPath, ordinaryChild.id)?.isPrivate).toBeUndefined()
      const race = await manager.createSession(workspace.id, { llmConnection: 'pi-fixture', model: 'gpt-4.1' })
      const raceManaged = (manager as any).sessions.get(race.id)
      raceManaged.sdkSessionId = 'public-sdk-id'
      raceManaged.messages.push({ id: 'public-message', role: 'user', content: 'public before move', timestamp: 1 })
      ;(manager as any).persistSession(raceManaged)
      await manager.flushAllSessions()
      let releaseBranch!: () => void, branchStarted!: () => void
      const branchEntered = new Promise<void>(resolve => { branchStarted = resolve })
      const branchGate = new Promise<void>(resolve => { releaseBranch = resolve })
      ;(manager as any).getOrCreateAgent = async (session: any) => { branchStarted(); await branchGate; session.agent = { ensureBranchReady: async () => {} }; return session.agent }
      const pendingBranch = create(ctx, workspace.id, { branchFromSessionId: race.id, branchFromMessageId: 'public-message', llmConnection: 'pi-fixture', model: 'gpt-4.1' })
      await branchEntered
      const raceMove = manager.setSessionPrivateStandard(race.id, () => {}, 'standard')
      try {
        await new Promise(resolve => setTimeout(resolve, 30))
        expect(manager.getSessionSnapshot(race.id)?.isPrivate).toBeUndefined()
      } finally { releaseBranch() }
      const publicBranch = await pendingBranch
      await raceMove
      expect(loadSession(workspace.rootPath, race.id)?.privacyMode).toBe('standard')
      expect(loadSession(workspace.rootPath, publicBranch.id)?.isPrivate).toBeUndefined()

      // A client task marker can change while branch preflight is suspended.
      const taskRace = await manager.createSession(workspace.id, { llmConnection: 'pi-fixture', model: 'gpt-4.1' })
      const taskRaceManaged = (manager as any).sessions.get(taskRace.id)
      taskRaceManaged.sdkSessionId = 'task-race-sdk'
      taskRaceManaged.messages.push({ id: 'task-race-message', role: 'user', content: 'fixture', timestamp: 1 })
      ;(manager as any).persistSession(taskRaceManaged)
      await manager.flushAllSessions()
      ;(manager as any).getOrCreateAgent = async (session: any) => {
        setTaskPrivate(workspace.rootPath, 'changing-task', true)
        session.agent = { ensureBranchReady: async () => {}, destroy: () => {} }
        return session.agent
      }
      await expect(create(ctx, workspace.id, { taskSlug: 'changing-task', branchFromSessionId: taskRace.id,
        branchFromMessageId: 'task-race-message', llmConnection: 'pi-fixture', model: 'gpt-4.1' })).rejects.toThrow('Private policy continuation')

      // A family release can downgrade a branch source without acquiring that child's slot.
      let readyCalls = 0
      ;(manager as any).getOrCreateAgent = async (session: any) => {
        managed.isPrivate = false
        session.agent = { ensureBranchReady: async () => { readyCalls++ }, destroy: () => {} }
        return session.agent
      }
      await expect(create(ctx, workspace.id, branchOptions)).rejects.toThrow('Private policy continuation')
      expect(readyCalls).toBe(0)
      managed.isPrivate = true
      await expect(create(ctx, workspace.id, { ...branchOptions, taskSlug: 'legacy-branch-task' })).rejects.toThrow('Private policy continuation')

      const serializedTransfer = await manager.createSession(workspace.id, { llmConnection: 'pi-fixture', model: 'gpt-4.1' })
      let summaryEntered!: () => void, releaseTransfer!: () => void
      const summaryRunning = new Promise<void>(resolve => { summaryEntered = resolve })
      const transferGate = new Promise<void>(resolve => { releaseTransfer = resolve })
      ;(manager as any).generateSessionHandoffSummary = async () => { summaryEntered(); await transferGate; return 'synthetic summary' }
      const exporting = manager.exportRemoteSessionTransfer(serializedTransfer.id, workspace.id)
      await summaryRunning
      try {
        await expect(manager.setSessionPrivateStandard(serializedTransfer.id, () => {}, 'standard')).rejects.toMatchObject({ code: 'HANDOFF_DRAIN_PENDING' })
        expect(manager.getSessionSnapshot(serializedTransfer.id)?.privacyMode).toBeUndefined()
      } finally { releaseTransfer() }
      expect((await exporting)?.summary).toBe('synthetic summary')
      await manager.setSessionPrivateStandard(serializedTransfer.id, () => {}, 'standard')
      await expect(manager.exportRemoteSessionTransfer(serializedTransfer.id, workspace.id)).rejects.toThrow('Private policy transfer')

      const failedTransfer = await manager.createSession(workspace.id, { llmConnection: 'pi-fixture', model: 'gpt-4.1' })
      ;(manager as any).generateSessionHandoffSummary = async () => { throw new Error('synthetic timeout') }
      await expect(manager.exportRemoteSessionTransfer(failedTransfer.id, workspace.id)).rejects.toThrow('synthetic timeout')
      await manager.setSessionPrivateStandard(failedTransfer.id, () => {}, 'standard')
      expect(manager.getSessionSnapshot(failedTransfer.id)?.privacyMode).toBe('standard')

      const transfer = await manager.createSession(workspace.id, { llmConnection: 'pi-fixture', model: 'gpt-4.1' })
      const transferManaged = (manager as any).sessions.get(transfer.id)
      ;(manager as any).generateSessionHandoffSummary = async () => {
        transferManaged.isPrivate = true
        transferManaged.privacyMode = 'standard'
        return 'synthetic summary'
      }
      await expect(manager.exportRemoteSessionTransfer(transfer.id, workspace.id)).rejects.toThrow('Private policy transfer')
      await expect(manager.exportSession(transfer.id, workspace.id)).rejects.toThrow('Private policy transfer')

      const portable = await manager.createSession(workspace.id, { llmConnection: 'pi-fixture', model: 'gpt-4.1' })
      const portableManaged = (manager as any).sessions.get(portable.id)
      const flush = sessionPersistenceQueue.flush
      sessionPersistenceQueue.flush = async function (id: string) {
        await flush.call(this, id)
        if (id === portable.id) { portableManaged.isPrivate = true; portableManaged.privacyMode = 'standard' }
      }
      try { await expect(manager.exportSession(portable.id, workspace.id)).rejects.toThrow('Private policy transfer') }
      finally { sessionPersistenceQueue.flush = flush }
    } finally { await manager.flushAllSessions(); manager.cleanup() }
  }, 30000)
}
