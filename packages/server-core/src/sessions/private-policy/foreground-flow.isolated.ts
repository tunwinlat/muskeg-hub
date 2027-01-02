import { expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

if (!process.env.PRIVATE_FLOW_CHILD) {
  it('exercises a synthetic Standard foreground flow in an isolated process', async () => {
    const home = mkdtempSync(join(tmpdir(), 'private-flow-'))
    const child = Bun.spawn([process.execPath, 'test', import.meta.path], {
      env: { ...process.env, HOME: home, CRAFT_CONFIG_DIR: join(home, 'config'), PRIVATE_FLOW_CHILD: '1' }, stdout: 'pipe', stderr: 'pipe',
    })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    try { expect({ code, output: out + err }).toMatchObject({ code: 0 }) }
    finally { rmSync(home, { recursive: true, force: true }) }
  }, 60000)
} else {
  it('rechecks consent on create, move and send', async () => {
    const real = await import('./managed-pi')
    mock.module('./managed-pi', () => ({ ...real, STANDARD_PRIVATE_ADMISSION_READY: true, managedPiHostReadiness: () => ({ support: 'supported', releaseQualified: true, ready: true }) }))
    const { saveConfig, addWorkspace, addLlmConnection } = await import('@craft-agent/shared/config')
    const { getCredentialManager } = await import('@craft-agent/shared/credentials')
    const { RPC_CHANNELS } = await import('@craft-agent/shared/protocol')
    const { loadSession, writeSessionJsonl, getSessionFilePath } = await import('@craft-agent/shared/sessions')
    const { publishSessionFile } = await import('../../../../shared/src/sessions/session-publication')
    const { loadWorkspaceConfig } = await import('@craft-agent/shared/workspaces')
    const { SessionManager, setSessionPlatform } = await import('../SessionManager')
    const { registerSettingsHandlers } = await import('../../handlers/rpc/settings')
    const { registerSessionsHandlers } = await import('../../handlers/rpc/sessions')
    const { WsRpcServer } = await import('../../transport/server')
    const { WsRpcClient } = await import('../../transport/client')
    saveConfig({ workspaces: [], activeWorkspaceId: null, activeSessionId: null })
    const workspace = addWorkspace({ name: 'Fixture', rootPath: join(process.env.HOME!, 'workspace') })
    addLlmConnection({ slug: 'pi-fixture', name: 'Fixture', providerType: 'pi', piAuthProvider: 'openai', authType: 'api_key', defaultModel: 'gpt-4.1', createdAt: 1 })
    await getCredentialManager().setLlmApiKey('pi-fixture', 'synthetic-key')
    const logger = { info() {}, warn() {}, error() {}, debug() {} }
    const platform = { logger, appRootPath: process.env.HOME!, resourcesPath: process.env.HOME!, isPackaged: false }
    setSessionPlatform(platform as never)
    const manager = new SessionManager()
    await manager.initialize()
    await manager.waitForSessionsLoaded()
    let dispatched = 0
    const fakeAgent = { getModel: () => 'gpt-4.1', async *chat() { dispatched++; yield { type: 'complete' } } }
    ;(manager as any).setUpTurnAgent = async () => fakeAgent
    const token = 'synthetic-test-token-with-sufficient-entropy'
    const server = new WsRpcServer({ host: '127.0.0.1', port: 0, requireAuth: true, validateToken: async t => t === token, serverId: 'fixture' })
    const deps = { sessionManager: manager, platform } as never
    registerSettingsHandlers(server, deps); registerSessionsHandlers(server, deps)
    await server.listen()
    const client = new WsRpcClient(`ws://127.0.0.1:${server.port}`, { token, workspaceId: workspace.id, autoReconnect: false })
    client.connect()
    let firstClosed = false
    try {
      const deadline = Date.now() + 3000
      while (!client.isConnected) { if (Date.now() > deadline) throw new Error('socket timed out'); await new Promise(r => setTimeout(r, 10)) }
      await client.invoke(RPC_CHANNELS.workspace.PRIVATE_ENABLE, workspace.id, '123456')
      const lockedPublic = await client.invoke(RPC_CHANNELS.sessions.CREATE, workspace.id, { llmConnection: 'pi-fixture', model: 'gpt-4.1' }) as any
      const lockedMove = await client.invoke(RPC_CHANNELS.sessions.COMMAND, lockedPublic.id, { type: 'setPrivate', isPrivate: true, privacyMode: 'standard' })
        .then(() => undefined, error => error)
      expect(lockedMove?.code).toBe('PRIVATE_LOCKED')
      await client.invoke(RPC_CHANNELS.workspace.PRIVATE_UNLOCK, workspace.id, '123456')
      const create = () => client.invoke(RPC_CHANNELS.sessions.CREATE, workspace.id, { isPrivate: true, privacyMode: 'standard', llmConnection: 'pi-fixture', model: 'gpt-4.1' }) as Promise<any>
      await expect(create()).rejects.toThrow()
      const policy = await client.invoke(RPC_CHANNELS.privacy.GET_WORKSPACE_POLICY, workspace.id) as any
      const offer = policy.providers.find((p: any) => p.connectionSlug === 'pi-fixture')
      await client.invoke(RPC_CHANNELS.privacy.ACKNOWLEDGE_PROVIDER, workspace.id, 'pi-fixture', policy.policyVersion, offer.acknowledgementToken)
      const created = await create()
      expect(created).toMatchObject({ isPrivate: true, privacyMode: 'standard' })
      expect(loadSession(workspace.rootPath, created.id)).toMatchObject({ isPrivate: true, privacyMode: 'standard' })
      expect(await manager.setSessionConnection(created.id, 'other').then(() => false, () => true)).toBe(true)
      expect(await manager.updateSessionModel(created.id, workspace.id, 'gpt-4.1-mini').then(() => false, () => true)).toBe(true)
      expect(loadSession(workspace.rootPath, created.id)).toMatchObject({ llmConnection: 'pi-fixture', model: 'gpt-4.1' })
      const originalGetSessions = manager.getSessions.bind(manager)
      manager.getSessions = () => []
      await expect(client.invoke(RPC_CHANNELS.workspace.PRIVATE_DISABLE, workspace.id, '123456')).rejects.toThrow()
      expect(loadWorkspaceConfig(workspace.rootPath)?.privateSessions).toBeTruthy()
      manager.getSessions = originalGetSessions
      const sent = await client.invoke(RPC_CHANNELS.sessions.SEND_MESSAGE, created.id, 'synthetic question') as any
      expect(sent.accepted).toBe(true)
      for (let i = 0; i < 200 && dispatched === 0; i++) await new Promise(r => setTimeout(r, 10))
      expect(dispatched).toBe(1)
      const publicChat = lockedPublic
      let releasePublication!: () => void, publicationHeld!: () => void
      const publicationReady = new Promise<void>(resolve => { publicationHeld = resolve })
      const publicationGate = new Promise<void>(resolve => { releasePublication = resolve })
      const holding = publishSessionFile(getSessionFilePath(workspace.rootPath, publicChat.id), async () => { publicationHeld(); await publicationGate })
      await publicationReady
      const move = client.invoke(RPC_CHANNELS.sessions.COMMAND, publicChat.id, { type: 'setPrivate', isPrivate: true, privacyMode: 'standard' }).then(() => true, () => false)
      try {
        for (let i = 0; i < 100 && manager.getSessionSnapshot(publicChat.id)?.privacyMode !== 'standard'; i++) await new Promise(r => setTimeout(r, 2))
        expect(manager.getSessionSnapshot(publicChat.id)?.privacyMode).toBe('standard')
        await client.invoke(RPC_CHANNELS.workspace.PRIVATE_LOCK, workspace.id)
      } finally { releasePublication(); await holding }
      expect(await move).toBe(true)
      expect(loadSession(workspace.rootPath, publicChat.id)).toMatchObject({ isPrivate: true, privacyMode: 'standard' })
      expect((await client.invoke(RPC_CHANNELS.sessions.GET_METADATA, publicChat.id) as any).privateLocked).toBe(true)
      await client.invoke(RPC_CHANNELS.workspace.PRIVATE_UNLOCK, workspace.id, '123456')
      const refreshed = await client.invoke(RPC_CHANNELS.privacy.GET_WORKSPACE_POLICY, workspace.id) as any
      const refreshedOffer = refreshed.providers.find((p: any) => p.connectionSlug === 'pi-fixture')
      await client.invoke(RPC_CHANNELS.privacy.ACKNOWLEDGE_PROVIDER, workspace.id, 'pi-fixture', refreshed.policyVersion, refreshedOffer.acknowledgementToken)
      await expect(client.invoke(RPC_CHANNELS.sessions.COMMAND, publicChat.id, { type: 'continueInNewSession', codingMode: false })).rejects.toThrow()
      const source = await client.invoke(RPC_CHANNELS.sessions.CREATE, workspace.id, { llmConnection: 'pi-fixture', model: 'gpt-4.1' }) as any
      const summaryEntered = Promise.withResolvers<void>()
      const releaseSummary = Promise.withResolvers<void>()
      ;(manager as any).attachHandoffSummary = async () => { summaryEntered.resolve(); await releaseSummary.promise }
      const slot = (manager as any).reserveAdmission(source.id)
      await slot.ready
      const continuing = client.invoke(RPC_CHANNELS.sessions.COMMAND, source.id, { type: 'continueInNewSession', codingMode: false })
      try {
        for (let i = 0; i < 500 && !(manager as any).activeHandoffSources.has(source.id); i++) await new Promise(r => setTimeout(r, 2))
        expect((manager as any).activeHandoffSources.has(source.id)).toBe(true)
        const refusal = await client.invoke(RPC_CHANNELS.sessions.COMMAND, source.id, { type: 'setPrivate', isPrivate: true, privacyMode: 'standard' })
          .then(() => null, (error: unknown) => error as { code?: string })
        expect(refusal).not.toBeNull()
        expect(refusal?.code).toBe('HANDOFF_DRAIN_PENDING')
        slot.release()
        const continued = await continuing as { sessionId: string }
        await summaryEntered.promise
        expect(manager.getSessionSnapshot(continued.sessionId)?.isPrivate).not.toBe(true)
        const pendingSummary = (manager as any).sessions.get(continued.sessionId).pendingHandoffSummary
        releaseSummary.resolve()
        await pendingSummary
        await client.invoke(RPC_CHANNELS.sessions.COMMAND, source.id, { type: 'setPrivate', isPrivate: true, privacyMode: 'standard' })
        expect(manager.getSessionSnapshot(source.id)?.privacyMode).toBe('standard')
      } finally { slot.release(); releaseSummary.resolve() }
      let releaseSetup!: () => void
      let setupStarted!: () => void
      const entered = new Promise<void>(resolve => { setupStarted = resolve })
      const blocked = new Promise<void>(resolve => { releaseSetup = resolve })
      ;(manager as any).setUpTurnAgent = async () => { setupStarted(); await blocked; return fakeAgent }
      const accepted = await client.invoke(RPC_CHANNELS.sessions.SEND_MESSAGE, publicChat.id, 'held before dispatch') as any
      expect(accepted.accepted).toBe(true)
      await entered
      await client.invoke(RPC_CHANNELS.workspace.PRIVATE_LOCK, workspace.id)
      releaseSetup()
      for (let i = 0; i < 200 && manager.getSessionSnapshot(publicChat.id)?.isProcessing; i++) await new Promise(r => setTimeout(r, 10))
      await expect(create()).rejects.toThrow()
      await expect(client.invoke(RPC_CHANNELS.sessions.SEND_MESSAGE, created.id, 'after lock')).rejects.toThrow()
      expect(dispatched).toBe(1)

      // Restart the manager and transport against the same synthetic profile. A persisted
      // Standard session needs a new attachment receipt; an orphan queue stays on disk.
      client.destroy(); await manager.flushAllSessions(); manager.cleanup(); await server.close(); firstClosed = true
      const queued = loadSession(workspace.rootPath, publicChat.id)!
      queued.messages.push({ id: 'held-card', type: 'user', content: 'held synthetic card', timestamp: Date.now(), isQueued: true } as any)
      writeSessionJsonl(getSessionFilePath(workspace.rootPath, publicChat.id), queued)
      const restarted = new SessionManager()
      await restarted.initialize(); await restarted.waitForSessionsLoaded()
      ;(restarted as any).setUpTurnAgent = async () => fakeAgent
      const freshServer = new WsRpcServer({ host: '127.0.0.1', port: 0, requireAuth: true, validateToken: async t => t === token, serverId: 'fixture-restarted' })
      const freshDeps = { sessionManager: restarted, platform } as never
      registerSettingsHandlers(freshServer, freshDeps); registerSessionsHandlers(freshServer, freshDeps)
      await freshServer.listen()
      const fresh = new WsRpcClient(`ws://127.0.0.1:${freshServer.port}`, { token, workspaceId: workspace.id, autoReconnect: false })
      fresh.connect()
      try {
        const until = Date.now() + 3000
        while (!fresh.isConnected) { if (Date.now() > until) throw new Error('restart socket timed out'); await new Promise(r => setTimeout(r, 10)) }
        await fresh.invoke(RPC_CHANNELS.workspace.PRIVATE_UNLOCK, workspace.id, '123456')
        await expect(fresh.invoke(RPC_CHANNELS.sessions.SEND_MESSAGE, created.id, 'without fresh consent')).rejects.toThrow()
        const renewed = await fresh.invoke(RPC_CHANNELS.privacy.GET_WORKSPACE_POLICY, workspace.id) as any
        const renewedOffer = renewed.providers.find((p: any) => p.connectionSlug === 'pi-fixture')
        expect(renewedOffer.acknowledged).toBe(false)
        await fresh.invoke(RPC_CHANNELS.privacy.ACKNOWLEDGE_PROVIDER, workspace.id, 'pi-fixture', renewed.policyVersion, renewedOffer.acknowledgementToken)
        const resumed = await fresh.invoke(RPC_CHANNELS.sessions.SEND_MESSAGE, created.id, 'freshly approved') as any
        expect(resumed.accepted).toBe(true)
        for (let i = 0; i < 200 && dispatched < 2; i++) await new Promise(r => setTimeout(r, 10))
        expect(dispatched).toBe(2)
        await fresh.invoke(RPC_CHANNELS.sessions.GET_MESSAGES, publicChat.id)
        await new Promise(r => setTimeout(r, 100))
        await expect(fresh.invoke(RPC_CHANNELS.sessions.SEND_MESSAGE, publicChat.id, 'new message')).rejects.toThrow()
        expect(dispatched).toBe(2)
        expect(loadSession(workspace.rootPath, publicChat.id)?.messages.find(m => m.id === 'held-card')?.isQueued).toBe(true)
      } finally { fresh.destroy(); await restarted.flushAllSessions(); restarted.cleanup(); await freshServer.close() }
    } finally {
      if (!firstClosed) { client.destroy(); await manager.flushAllSessions(); manager.cleanup(); await server.close() }
    }
  }, 45000)
}
