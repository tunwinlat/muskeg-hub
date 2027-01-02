import { expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

if (!process.env.STANDARD_ANTIGRAVITY_CHILD) {
  it('exercises the dormant Standard Antigravity server route with a synthetic runtime', async () => {
    const home = mkdtempSync(join(tmpdir(), 'standard-antigravity-'))
    const child = Bun.spawn([process.execPath, 'test', import.meta.path], { env: { ...process.env, HOME: home,
      CRAFT_CONFIG_DIR: join(home, 'config'), STANDARD_ANTIGRAVITY_CHILD: '1' }, stdout: 'pipe', stderr: 'pipe' })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    try { expect({ code, output: out + err }).toMatchObject({ code: 0 }) }
    finally { rmSync(home, { recursive: true, force: true }) }
  }, 60000)
} else {
  it('binds consent, fresh publication and the exact one-use claim before dispatch', async () => {
    const direct = await import('@craft-agent/shared/agent/windows-direct')
    mock.module('@craft-agent/shared/agent/windows-direct', () => ({ ...direct,
      windowsDirectProviderReport: async (provider: string) => ({ availability: 'limited',
        providerIdentity: `${provider}:fixture`, providerHistory: true, outsideWorkspace: true }),
    }))
    const trust = await import('@craft-agent/shared/agent/windows-direct-trust')
    let trusted = true
    mock.module('@craft-agent/shared/agent/windows-direct-trust', () => ({ ...trust,
      readWindowsDirectApproval: () => ({ approvalId: 'fixture', executable: 'fixture', digest: 'fixture' }),
      isWindowsDirectApprovalIdentityCurrent: (provider: string, identity: string) => trusted && identity === `${provider}:fixture`,
      isWindowsDirectTrustCurrent: () => trusted,
    }))
    const config = await import('@craft-agent/shared/config')
    const { RPC_CHANNELS } = await import('@craft-agent/shared/protocol')
    const { loadSession } = await import('@craft-agent/shared/sessions')
    const { SessionManager, setSessionPlatform } = await import('./SessionManager')
    const { registerSessionsHandlers } = await import('../handlers/rpc/sessions')
    const { registerSettingsHandlers } = await import('../handlers/rpc/settings')
    const { PrivateUnlockStore } = await import('./private-access')
    const { beginNativeAccountMutation } = await import('../domain/native-account-revision')
    config.saveConfig({ workspaces: [], activeWorkspaceId: null, activeSessionId: null })
    const workspace = config.addWorkspace({ name: 'Fixture', rootPath: join(process.env.HOME!, 'workspace') })
    expect(config.addLlmConnection({ slug: 'fixture-antigravity', name: 'Fixture', providerType: 'antigravity', authType: 'none',
      models: ['fixture-model'], defaultModel: 'fixture-model', createdAt: 1 })).toBe(true)
    const platform = { logger: { info() {}, warn() {}, error() {}, debug() {} }, appRootPath: process.env.HOME!,
      resourcesPath: process.env.HOME!, isPackaged: false }
    setSessionPlatform(platform as never)
    const manager = new SessionManager() as any
    manager.waitForSessionsLoaded = async () => {}
    manager.sendEvent = () => {}
    let writes = 0
    let input: unknown
    let optionsSeen: any
    const agent = { getModel: () => 'fixture-model', getPermissionMode: () => 'allow-all',
      updateWorkingDirectory() {}, getSessionId: () => 'must-not-persist', forceAbort() {},
      async *chat(message: string, _attachments: unknown, options: any) {
        input = message
        optionsSeen = options
        expect(options.windowsDirectSelected).toBe(true)
        const active = [...manager.sessions.values()].find((item: any) => item.isProcessing) as any
        const grant = manager.nativeTurnAuthority(active, [])?.windowsDirect
        expect(grant.privacy).toBe('standard-private')
        if (!await grant.claimStandardFirstStart()) return
        expect(await grant.claimStandardFirstStart()).toBe(false)
        writes++
        yield { type: 'complete' }
      } }
    manager.setUpTurnAgent = async (managed: any) => { managed.agent = agent; return agent }
    manager.onProcessingStopped = (id: string) => { const session = manager.sessions.get(id); if (session) session.isProcessing = false }
    const handlers = new Map<string, any>()
    const server = { handle: (name: string, fn: unknown) => handlers.set(name, fn) }
    const unlocks = new PrivateUnlockStore()
    const deps = { sessionManager: manager, platform, privateUnlocks: unlocks,
      ownsLocalNativeSetupConnection: (window: number, client: string, id: string) =>
        window === 12 && client === 'desktop' && id === workspace.id }
    registerSessionsHandlers(server as never, deps as never)
    registerSettingsHandlers(server as never, deps as never)
    const originalPlatform = process.platform
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    const attachment = new AbortController()
    const ctx = { clientId: 'desktop', webContentsId: 12, workspaceId: workspace.id,
      workspaceAttachment: { id: 'fixture-attachment', signal: attachment.signal } }
    try {
      const create = handlers.get(RPC_CHANNELS.sessions.CREATE)
      const send = handlers.get(RPC_CHANNELS.sessions.SEND_MESSAGE)
      const getPolicy = handlers.get(RPC_CHANNELS.privacy.GET_WORKSPACE_POLICY)
      const acknowledge = handlers.get(RPC_CHANNELS.privacy.ACKNOWLEDGE_PROVIDER)
      const options = { windowsDirect: { provider: 'antigravity' }, llmConnection: 'fixture-antigravity', model: 'fixture-model',
        permissionMode: 'allow-all', enabledSourceSlugs: [], isPrivate: true, privacyMode: 'standard' }
      expect((await handlers.get(RPC_CHANNELS.workspace.PRIVATE_ENABLE)(ctx, workspace.id, '123456')).ok).toBe(true)
      expect((await handlers.get(RPC_CHANNELS.workspace.PRIVATE_UNLOCK)(ctx, workspace.id, '123456')).ok).toBe(true)
      let policy = await getPolicy(ctx, workspace.id)
      const offer = policy.windowsDirect.find((row: any) => row.provider === 'antigravity')
      expect(offer.acknowledgementToken).toBeTruthy()
      await expect(acknowledge(ctx, workspace.id, 'fixture-antigravity', policy.policyVersion, offer.acknowledgementToken)).rejects.toThrow()
      const directOffer = (await getPolicy(ctx, workspace.id)).windowsDirect.find((row: any) => row.provider === 'antigravity')
      await acknowledge(ctx, workspace.id, 'fixture-antigravity', directOffer.policyVersion, directOffer.acknowledgementToken)
      policy = await getPolicy(ctx, workspace.id)
      const row = policy.windowsDirect.find((item: any) => item.provider === 'antigravity')
      expect(row.canCreateStandard).toBe(true)
      const selected = { ...options, windowsDirect: { provider: 'antigravity', consentReceiptId: row.consentReceiptId } }
      await expect(create(ctx, workspace.id, { ...selected, model: 'wrong' })).rejects.toThrow()
      await expect(create(ctx, workspace.id, { ...selected, parentSessionId: 'prior' })).rejects.toThrow()
      await expect(create({ ...ctx, authenticatedByCookie: true }, workspace.id, selected)).rejects.toThrow()
      await expect(create(ctx, workspace.id, { ...selected, privacyMode: 'strict' })).rejects.toThrow()
      await expect(create(ctx, workspace.id, { ...selected, privacyMode: undefined })).rejects.toThrow()
      const session = await create(ctx, workspace.id, selected)
      expect(loadSession(workspace.rootPath, session.id)?.privateMuseBirthId).toBeTruthy()
      await expect(manager.setSessionPrivate(session.id, false)).rejects.toThrow()
      await expect(send(ctx, session.id, '   ')).rejects.toThrow('plain current message')
      await expect(send(ctx, session.id, 'prompt', [{ name: 'file' }])).rejects.toThrow()
      await expect(send(ctx, session.id, 'prompt', undefined, undefined, { badges: [{ rawText: 'x' }] })).rejects.toThrow()
      const managed = manager.sessions.get(session.id)
      managed.transferredSessionSummary = 'foreign handoff'
      await expect(send(ctx, session.id, 'prompt')).rejects.toThrow()
      managed.transferredSessionSummary = undefined
      managed.sdkSessionId = 'old-provider-thread'
      await expect(send(ctx, session.id, 'prompt')).rejects.toThrow()
      managed.sdkSessionId = undefined
      trusted = false
      await expect(send(ctx, session.id, 'prompt')).rejects.toThrow()
      trusted = true
      beginNativeAccountMutation('antigravity')
      await expect(send(ctx, session.id, 'prompt')).rejects.toThrow()
      policy = await getPolicy(ctx, workspace.id)
      const fresh = policy.windowsDirect.find((item: any) => item.provider === 'antigravity')
      await acknowledge(ctx, workspace.id, 'fixture-antigravity', offer.policyVersion, fresh.acknowledgementToken)
      expect((await send(ctx, session.id, 'plain current text')).accepted).toBe(true)
      for (let i = 0; i < 200 && !writes; i++) await Bun.sleep(10)
      expect(writes).toBe(1)
      expect(input).toBe('plain current text')
      expect(optionsSeen.sessionContext).toBeUndefined()
      expect(optionsSeen.turnContext).toBeUndefined()
      expect(manager.sessions.get(session.id).sdkSessionId).toBeUndefined()
      expect(loadSession(workspace.rootPath, session.id)?.sdkSessionId).toBeUndefined()
      await expect(send(ctx, session.id, 'second')).rejects.toThrow()
      await expect(create(ctx, workspace.id, { ...selected, branchFromSessionId: session.id,
        branchFromMessageId: 'message' })).rejects.toThrow()
      const current = (await getPolicy(ctx, workspace.id)).windowsDirect.find((item: any) => item.provider === 'antigravity')
      const freshOptions = { ...selected, windowsDirect: { provider: 'antigravity', consentReceiptId: current.consentReceiptId } }
      const prior = await create(ctx, workspace.id, freshOptions)
      const priorManaged = manager.sessions.get(prior.id)
      await manager.ensureMessagesLoaded(priorManaged)
      priorManaged.messages.push({ id: 'prior', role: 'user', content: 'prior context', timestamp: Date.now() })
      await expect(send(ctx, prior.id, 'new')).rejects.toThrow()
      const race = await create(ctx, workspace.id, freshOptions)
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const finished = Promise.withResolvers<void>()
      const realClaim = manager.privateMuseAdmission.claim.bind(manager.privateMuseAdmission)
      manager.privateMuseAdmission.claim = async (...args: unknown[]) => {
        entered.resolve()
        await release.promise
        try { return await realClaim(...args) } finally { finished.resolve() }
      }
      expect((await send(ctx, race.id, 'held')).accepted).toBe(true)
      await entered.promise
      await handlers.get(RPC_CHANNELS.workspace.PRIVATE_LOCK)(ctx, workspace.id)
      release.resolve()
      await finished.promise
      for (let i = 0; i < 100 && manager.sessions.get(race.id)?.isProcessing; i++) await Bun.sleep(10)
      expect(writes).toBe(1)
      const storedRace = loadSession(workspace.rootPath, race.id)!
      const registration = config.readWorkspaceRecoveryRegistrations().find(item => item.id === workspace.id)!
      expect(await realClaim({ workspaceId: workspace.id, registration: registration.epoch!, sessionId: race.id,
        birthId: storedRace.privateMuseBirthId, connectionSlug: 'fixture-antigravity', model: 'fixture-model',
        approvalIdentity: 'antigravity:fixture' })).toBe('spent')
      await expect(send(ctx, race.id, 'locked')).rejects.toThrow()
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
      attachment.abort()
    }
  }, 50000)
}
