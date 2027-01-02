import { expect, it, mock, spyOn } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

if (!process.env.DIRECT_FLOW_CHILD) {
  it('exercises a synthetic selected direct foreground route', async () => {
    const home = mkdtempSync(join(tmpdir(), 'direct-flow-'))
    const child = Bun.spawn([process.execPath, 'test', import.meta.path], { env: { ...process.env, HOME: home,
      CRAFT_CONFIG_DIR: join(home, 'config'), DIRECT_FLOW_CHILD: '1' }, stdout: 'pipe', stderr: 'pipe' })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    try { expect({ code, output: out + err }).toMatchObject({ code: 0 }) }
    finally { rmSync(home, { recursive: true, force: true }) }
  }, 60000)
} else {
  it('requires the owning attachment, exact selection, and fresh turn grant', async () => {
    const realGrant = await import('./windows-direct-grant')
    mock.module('./windows-direct-grant', () => ({ ...realGrant, WINDOWS_DIRECT_SERVER_ADMISSION_READY: true }))
    const direct = await import('@craft-agent/shared/agent/windows-direct')
    let heldReport: { entered: () => void; wait: Promise<void> } | undefined
    mock.module('@craft-agent/shared/agent/windows-direct', () => ({ ...direct,
      windowsDirectProviderReport: async (provider: string) => {
        if (heldReport) { const hold = heldReport; hold.entered(); await hold.wait }
        return { availability: 'limited', providerIdentity: `${provider}:fixture`, providerHistory: true, outsideWorkspace: true }
      },
    }))
    const trust = await import('@craft-agent/shared/agent/windows-direct-trust')
    const native = await import('@craft-agent/shared/agent/native')
    let vendorBusy = false
    spyOn(native, 'isWindowsNativeLoginBusy').mockImplementation(() => vendorBusy)
    let trusted = true
    mock.module('@craft-agent/shared/agent/windows-direct-trust', () => ({ ...trust,
      readWindowsDirectApproval: () => ({ approvalId: 'fixture', executable: 'fixture', digest: 'fixture' }),
      isWindowsDirectApprovalIdentityCurrent: (provider: string, identity: string) => trusted && identity === `${provider}:fixture`,
      isWindowsDirectTrustCurrent: () => trusted,
    }))
    const museConsent = await import('./private-policy/muse-consent')
    mock.module('./private-policy/muse-consent', () => ({ ...museConsent, WINDOWS_STANDARD_MUSE_ADMISSION_READY: true }))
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
    expect(config.addLlmConnection({ slug: 'fixture-muse', name: 'Fixture', providerType: 'muse', authType: 'none',
      models: ['fixture-model'], defaultModel: 'fixture-model', createdAt: 1 })).toBe(true)
    for (const provider of ['codex', 'antigravity'] as const) {
      expect(config.addLlmConnection({ slug: `fixture-${provider}`, name: provider, providerType: provider, authType: 'none',
        models: ['fixture-model'], defaultModel: 'fixture-model', createdAt: 1 })).toBe(true)
    }
    const platform = { logger: { info() {}, warn() {}, error() {}, debug() {} }, appRootPath: process.env.HOME!,
      resourcesPath: process.env.HOME!, isPackaged: false }
    setSessionPlatform(platform as never)
    const manager = new SessionManager() as any
    manager.waitForSessionsLoaded = async () => {}
    const events: unknown[] = []
    manager.sendEvent = (event: unknown) => { events.push(event) }
    let dispatches = 0
    let grantCurrent = false
    let museClaimed = false
    let holdChat: { entered: () => void; wait: Promise<void> } | undefined
    const agent = { getModel: () => 'fixture-model', getPermissionMode: () => 'allow-all',
      updateWorkingDirectory() {}, getSessionId: () => undefined, forceAbort() {},
      async *chat(_message: string, _attachments: unknown, options: any) {
        const active = [...manager.sessions.values()].find((s: any) => s.windowsDirectRoute && s.isProcessing) as any
        const authority = manager.nativeTurnAuthority(active, [])
        grantCurrent = options?.windowsDirectSelected === true && authority?.windowsDirect?.isCurrent() === true &&
          authority.windowsDirect.approvalIdentity === 'muse:fixture'
        if (authority?.windowsDirect?.privacy === 'standard-private') {
          museClaimed = await authority.windowsDirect.claimEphemeralFirstStart()
          expect(await authority.windowsDirect.claimEphemeralFirstStart()).toBe(false)
          if (!museClaimed) return
        }
        dispatches++
        if (holdChat) { const hold = holdChat; hold.entered(); await hold.wait; yield { type: 'text_delta', text: 'late fixture' } }
        yield { type: 'complete' }
      } }
    manager.setUpTurnAgent = async (managed: any) => { managed.agent = agent; return agent }
    manager.onProcessingStopped = (id: string) => { const s = manager.sessions.get(id); if (s) s.isProcessing = false }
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
      const options = { windowsDirect: { provider: 'muse' }, llmConnection: 'fixture-muse', model: 'fixture-model',
        permissionMode: 'allow-all', enabledSourceSlugs: [] }
      await expect(create({ ...ctx, authenticatedByCookie: true }, workspace.id, options)).rejects.toThrow()
      await expect(create(ctx, workspace.id, { ...options, model: 'other' })).rejects.toThrow()
      vendorBusy = true
      await expect(create(ctx, workspace.id, options)).rejects.toThrow('account is busy')
      vendorBusy = false
      const createEntered = Promise.withResolvers<void>()
      const releaseCreate = Promise.withResolvers<void>()
      manager.waitForSessionsLoaded = async () => { createEntered.resolve(); await releaseCreate.promise }
      const pendingCreate = create(ctx, workspace.id, options)
      await createEntered.promise
      beginNativeAccountMutation('muse')
      releaseCreate.resolve()
      await expect(pendingCreate).rejects.toThrow()
      manager.waitForSessionsLoaded = async () => {}
      const session = await create(ctx, workspace.id, options)
      expect(loadSession(workspace.rootPath, session.id)?.windowsDirectRoute).toEqual({ provider: 'muse',
        connectionSlug: 'fixture-muse', model: 'fixture-model' })
      await expect(manager.updateSessionModel(session.id, workspace.id, 'other')).rejects.toThrow('immutable')
      const send = handlers.get(RPC_CHANNELS.sessions.SEND_MESSAGE)
      await expect(send({ ...ctx, authenticatedByCookie: true }, session.id, 'hello')).rejects.toThrow()
      vendorBusy = true
      await expect(send(ctx, session.id, 'busy')).rejects.toThrow('account is busy')
      vendorBusy = false
      const accepted = await send(ctx, session.id, 'hello')
      expect(accepted.accepted).toBe(true)
      for (let i = 0; i < 200 && !dispatches; i++) await Bun.sleep(10)
      expect({ dispatches, events }).toMatchObject({ dispatches: 1 })
      expect(grantCurrent).toBe(true)
      const enable = handlers.get(RPC_CHANNELS.workspace.PRIVATE_ENABLE)
      expect((await enable(ctx, workspace.id, '123456')).ok).toBe(true)
      expect((await handlers.get(RPC_CHANNELS.workspace.PRIVATE_UNLOCK)(ctx, workspace.id, '123456')).ok).toBe(true)
      const getPolicy = handlers.get(RPC_CHANNELS.privacy.GET_WORKSPACE_POLICY)
      const before = await getPolicy(ctx, workspace.id)
      const { bindLocalNativeWorkspace } = await import('../domain/native-workspace-authority')
      const scope = bindLocalNativeWorkspace(ctx as never, () => true)
      expect(museConsent.museConsentBinding(ctx as never, scope, workspace.id, workspace.rootPath,
        'fixture-muse', 'fixture-model')).toBeDefined()
      expect(museConsent.directConsentBinding(ctx as never, scope, workspace.id, workspace.rootPath,
        'fixture-muse', 'fixture-model', 'muse')).toEqual(museConsent.museConsentBinding(ctx as never, scope,
          workspace.id, workspace.rootPath, 'fixture-muse', 'fixture-model'))
      for (const provider of ['codex', 'antigravity'] as const) {
        const row = before.windowsDirect.find((item: any) => item.provider === provider)
        expect(row.canCreateStandard).toBe(false)
        expect(row.acknowledgementToken).toBeUndefined()
        expect(await museConsent.qualifiedDirectConsent(ctx as never, scope, workspace.id, workspace.rootPath,
          `fixture-${provider}`, 'fixture-model', provider)).toBeUndefined()
        await expect(create(ctx, workspace.id, { ...options, windowsDirect: { provider },
          llmConnection: `fixture-${provider}`, isPrivate: true, privacyMode: 'standard' })).rejects.toThrow()
      }
      const offer = before.windowsDirect.find((row: any) => row.provider === 'muse' && row.model === 'fixture-model')
      expect(offer.acknowledgementToken).toBeTruthy()
      const acknowledge = handlers.get(RPC_CHANNELS.privacy.ACKNOWLEDGE_PROVIDER)
      const wrongProviderOffer = (await getPolicy(ctx, workspace.id)).windowsDirect.find((row: any) => row.provider === 'muse')
      await expect(acknowledge(ctx, workspace.id, 'fixture-codex', before.policyVersion,
        wrongProviderOffer.acknowledgementToken)).rejects.toThrow()
      const otherAttachment = new AbortController()
      await expect(acknowledge({ ...ctx, workspaceAttachment: { id: 'other', signal: otherAttachment.signal } },
        workspace.id, 'fixture-muse', before.policyVersion, offer.acknowledgementToken)).rejects.toThrow()
      await expect(acknowledge(ctx, workspace.id, 'fixture-muse', before.policyVersion, offer.acknowledgementToken)).rejects.toThrow()
      const newOffer = (await getPolicy(ctx, workspace.id)).windowsDirect.find((row: any) => row.provider === 'muse')
      vendorBusy = true
      await expect(acknowledge(ctx, workspace.id, 'fixture-muse', before.policyVersion, newOffer.acknowledgementToken)).rejects.toThrow()
      expect((await getPolicy(ctx, workspace.id)).windowsDirect.find((row: any) => row.provider === 'muse').canCreatePublic).toBe(false)
      vendorBusy = false
      const availableOffer = (await getPolicy(ctx, workspace.id)).windowsDirect.find((row: any) => row.provider === 'muse')
      await acknowledge(ctx, workspace.id, 'fixture-muse', before.policyVersion, availableOffer.acknowledgementToken)
      beginNativeAccountMutation('muse')
      const accountChanged = (await getPolicy(ctx, workspace.id)).windowsDirect.find((row: any) => row.provider === 'muse')
      expect(accountChanged.acknowledged).toBe(false)
      const parallelOffer = (await getPolicy(ctx, workspace.id)).windowsDirect.find((row: any) => row.provider === 'muse')
      const delayedOffer = (await getPolicy(ctx, workspace.id)).windowsDirect.find((row: any) => row.provider === 'muse')
      await acknowledge(ctx, workspace.id, 'fixture-muse', before.policyVersion, accountChanged.acknowledgementToken)
      const oldSelection = (await getPolicy(ctx, workspace.id)).windowsDirect.find((row: any) => row.provider === 'muse')
      await acknowledge(ctx, workspace.id, 'fixture-muse', before.policyVersion, parallelOffer.acknowledgementToken)
      const selected = (await getPolicy(ctx, workspace.id)).windowsDirect.find((row: any) => row.provider === 'muse')
      expect(selected.consentReceiptId).toBeTruthy()
      expect(selected.consentReceiptId).not.toBe(oldSelection.consentReceiptId)
      let privateOptions = { ...options, windowsDirect: { provider: 'muse', consentReceiptId: selected.consentReceiptId },
        isPrivate: true, privacyMode: 'standard' }
      await expect(create(ctx, workspace.id, { ...privateOptions, windowsDirect: { provider: 'muse',
        consentReceiptId: oldSelection.consentReceiptId } })).rejects.toThrow('consent selection')
      await expect(create(ctx, workspace.id, { ...options, isPrivate: true, privacyMode: 'standard' })).rejects.toThrow('consent selection')
      await expect(create(ctx, workspace.id, { ...privateOptions, windowsDirect: { ...privateOptions.windowsDirect,
        consentReceiptId: 'x'.repeat(43) } })).rejects.toThrow('consent selection')
      const { PrivateMuseAdmission } = await import('./private-muse-admission')
      const evidenceEntered = Promise.withResolvers<void>()
      const releaseEvidence = Promise.withResolvers<void>()
      const heldEvidence = spyOn(PrivateMuseAdmission.prototype, 'workspaceEvidence').mockImplementation(async () => {
        evidenceEntered.resolve()
        await releaseEvidence.promise
        return 'absent'
      })
      try {
        const pendingPrivate = create(ctx, workspace.id, privateOptions)
        await evidenceEntered.promise
        await acknowledge(ctx, workspace.id, 'fixture-muse', before.policyVersion, delayedOffer.acknowledgementToken)
        releaseEvidence.resolve()
        await expect(pendingPrivate).rejects.toThrow('consent selection')
      } finally { heldEvidence.mockRestore() }
      const currentSelection = (await getPolicy(ctx, workspace.id)).windowsDirect.find((row: any) => row.provider === 'muse')
      privateOptions = { ...privateOptions, windowsDirect: { provider: 'muse', consentReceiptId: currentSelection.consentReceiptId } }
      const { sessionPublicationTestHooks } = await import('../../../shared/src/sessions/session-publication')
      const { recoverSessionFolder } = await import('../../../shared/src/sessions/recovery')
      const { assertSessionArtifactReadable } = await import('../handlers/file-access')
      const { attachmentConsent, revokeAttachmentConsent } = await import('./private-policy/managed-pi')
      const denyFirstCommit = async (request: typeof ctx, selection: typeof privateOptions, revoke: () => void) => {
        let target = ''
        sessionPublicationTestHooks.beforeSyncClaim = file => {
          sessionPublicationTestHooks.beforeSyncClaim = undefined
          target = file
          expect(existsSync(file)).toBe(false)
          const temporary = readdirSync(dirname(file)).find(name => name.startsWith('session.jsonl.unpublished-'))
          expect(temporary).toBeTruthy()
          expect(() => assertSessionArtifactReadable(join(dirname(file), temporary!))).toThrow()
          revoke()
        }
        try { await expect(create(request, workspace.id, selection)).rejects.toThrow() }
        finally { sessionPublicationTestHooks.beforeSyncClaim = undefined }
        expect(target).toBeTruthy()
        expect(existsSync(target)).toBe(false)
        expect(recoverSessionFolder(dirname(target)).outcome).toBe('none')
        expect(manager.getSessionSnapshot(basename(dirname(target)))).toBeFalsy()
        expect(await new PrivateMuseAdmission(config.CONFIG_DIR).workspaceEvidence(workspace.id)).toBe('present')
      }
      await denyFirstCommit(ctx, privateOptions, () => {
        unlocks.lock(ctx.clientId, workspace.id)
        revokeAttachmentConsent(ctx.workspaceAttachment.signal, workspace.id)
      })
      expect((await handlers.get(RPC_CHANNELS.workspace.PRIVATE_UNLOCK)(ctx, workspace.id, '123456')).ok).toBe(true)
      const relockOffer = (await getPolicy(ctx, workspace.id)).windowsDirect.find((row: any) => row.provider === 'muse')
      await acknowledge(ctx, workspace.id, 'fixture-muse', before.policyVersion, relockOffer.acknowledgementToken)
      let exact = (await getPolicy(ctx, workspace.id)).windowsDirect.find((row: any) => row.provider === 'muse')
      privateOptions = { ...privateOptions, windowsDirect: { provider: 'muse', consentReceiptId: exact.consentReceiptId } }
      const binding = museConsent.museConsentBinding(ctx as never, scope, workspace.id, workspace.rootPath, 'fixture-muse', 'fixture-model')!
      const sameTupleOffer = attachmentConsent.offer(ctx.workspaceAttachment, binding)
      await denyFirstCommit(ctx, privateOptions, () => attachmentConsent.acknowledge(ctx.workspaceAttachment, sameTupleOffer, binding))
      exact = (await getPolicy(ctx, workspace.id)).windowsDirect.find((row: any) => row.provider === 'muse')
      privateOptions = { ...privateOptions, windowsDirect: { provider: 'muse', consentReceiptId: exact.consentReceiptId } }
      const disconnected = new AbortController()
      const disconnectedCtx = { ...ctx, workspaceAttachment: { id: 'reconnected-fixture', signal: disconnected.signal } }
      const reconnectOffer = (await getPolicy(disconnectedCtx, workspace.id)).windowsDirect.find((row: any) => row.provider === 'muse')
      await acknowledge(disconnectedCtx, workspace.id, 'fixture-muse', before.policyVersion, reconnectOffer.acknowledgementToken)
      const reconnectRow = (await getPolicy(disconnectedCtx, workspace.id)).windowsDirect.find((row: any) => row.provider === 'muse')
      const reattached = new AbortController()
      await denyFirstCommit(disconnectedCtx, { ...privateOptions, windowsDirect: { provider: 'muse', consentReceiptId: reconnectRow.consentReceiptId } },
        () => { disconnected.abort(); disconnectedCtx.workspaceAttachment = { id: 'replacement-fixture', signal: reattached.signal } })
      reattached.abort()
      const uncertainLedger = spyOn(PrivateMuseAdmission.prototype, 'workspaceEvidence').mockResolvedValue('unknown')
      try {
        expect((await getPolicy(ctx, workspace.id)).windowsDirect.find((row: any) => row.provider === 'muse').canCreateStandard).toBe(false)
        await expect(create(ctx, workspace.id, privateOptions)).rejects.toThrow('enrollment is unavailable')
      } finally { uncertainLedger.mockRestore() }
      const nativeScope = config.getWindowsNativeScopePolicy()!
      const privateSession = await create(ctx, workspace.id, privateOptions)
      expect(nativeScope.signal.aborted).toBe(true)
      const persisted = loadSession(workspace.rootPath, privateSession.id)!
      expect(persisted).toMatchObject({ isPrivate: true, privacyMode: 'standard', windowsDirectRoute: { provider: 'muse' } })
      expect(persisted.privateMuseBirthId).toBeTruthy()
      expect(JSON.stringify(persisted)).not.toContain(privateOptions.windowsDirect.consentReceiptId)
      expect((await getPolicy(ctx, workspace.id)).windowsDirect.find((row: any) => row.provider === 'muse').acknowledged).toBe(true)
      const privateAccepted = await send(ctx, privateSession.id, 'private first turn')
      expect(privateAccepted.accepted).toBe(true)
      for (let i = 0; i < 200 && !museClaimed; i++) await Bun.sleep(10)
      expect(museClaimed).toBe(true)
      await expect(send(ctx, privateSession.id, 'private second turn')).rejects.toThrow()
      const claimRace = await create(ctx, workspace.id, privateOptions)
      const claimEntered = Promise.withResolvers<void>()
      const releaseClaim = Promise.withResolvers<void>()
      const claimFinished = Promise.withResolvers<void>()
      const realClaim = manager.privateMuseAdmission.claim.bind(manager.privateMuseAdmission)
      manager.privateMuseAdmission.claim = async (...args: unknown[]) => {
        claimEntered.resolve()
        await releaseClaim.promise
        try { return await realClaim(...args) } finally { claimFinished.resolve() }
      }
      museClaimed = false
      expect((await send(ctx, claimRace.id, 'stop during claim')).accepted).toBe(true)
      await claimEntered.promise
      await handlers.get(RPC_CHANNELS.sessions.CANCEL)(ctx, claimRace.id)
      releaseClaim.resolve()
      await claimFinished.promise
      for (let i = 0; i < 100 && manager.sessions.get(claimRace.id)?.isProcessing; i++) await Bun.sleep(10)
      expect(museClaimed).toBe(false)
      expect(dispatches).toBe(2)
      const claimedSession = loadSession(workspace.rootPath, claimRace.id)!
      const registration = config.readWorkspaceRecoveryRegistrations().find(item => item.id === workspace.id)!
      expect(await realClaim({ workspaceId: workspace.id, registration: registration.epoch!, sessionId: claimRace.id,
        birthId: claimedSession.privateMuseBirthId, connectionSlug: 'fixture-muse', model: 'fixture-model',
        approvalIdentity: 'muse:fixture' })).toBe('spent')
      manager.privateMuseAdmission.claim = realClaim
      await handlers.get(RPC_CHANNELS.workspace.PRIVATE_LOCK)(ctx, workspace.id)
      expect((await handlers.get(RPC_CHANNELS.workspace.PRIVATE_UNLOCK)(ctx, workspace.id, '123456')).ok).toBe(true)
      expect((await getPolicy(ctx, workspace.id)).windowsDirect.find((row: any) => row.provider === 'muse').acknowledged).toBe(false)
      await expect(create(ctx, workspace.id, { ...options, isPrivate: true, privacyMode: 'standard' })).rejects.toThrow()
      const pendingSession = await create(ctx, workspace.id, options)
      const reportEntered = Promise.withResolvers<void>()
      const releaseReport = Promise.withResolvers<void>()
      heldReport = { entered: () => reportEntered.resolve(), wait: releaseReport.promise }
      const pendingSend = send(ctx, pendingSession.id, 'cancel before dispatch')
      await reportEntered.promise
      await expect(handlers.get(RPC_CHANNELS.sessions.DELETE)(ctx, pendingSession.id)).rejects.toThrow('Stop the Windows direct turn')
      expect(() => manager.updateWorkingDirectory(pendingSession.id, workspace.rootPath)).toThrow('immutable')
      expect(() => manager.setSessionCodingMode(pendingSession.id, true)).toThrow()
      await expect(handlers.get(RPC_CHANNELS.sessions.RESPOND_TO_CREDENTIAL)(ctx, pendingSession.id, 'request', {})).rejects.toThrow()
      await expect(handlers.get(RPC_CHANNELS.sessions.RESPOND_TO_PERMISSION)(ctx, pendingSession.id, 'request', true, true)).rejects.toThrow()
      await expect(handlers.get(RPC_CHANNELS.sessions.CANCEL)({ ...ctx,
        workspaceAttachment: { id: 'other-attachment', signal: attachment.signal } }, pendingSession.id)).rejects.toThrow()
      await handlers.get(RPC_CHANNELS.sessions.CANCEL)(ctx, pendingSession.id)
      releaseReport.resolve()
      heldReport = undefined
      await expect(pendingSend).rejects.toThrow()
      expect(dispatches).toBe(2)
      const changedSession = await create(ctx, workspace.id, options)
      const configEntered = Promise.withResolvers<void>()
      const releaseConfig = Promise.withResolvers<void>()
      heldReport = { entered: () => configEntered.resolve(), wait: releaseConfig.promise }
      const changedSend = send(ctx, changedSession.id, 'connection changes during admission')
      await configEntered.promise
      expect(config.updateLlmConnection('fixture-muse', { models: ['fixture-model', 'other-model'] })).toBe(true)
      expect(config.updateLlmConnection('fixture-muse', { models: ['fixture-model'] })).toBe(true)
      releaseConfig.resolve()
      heldReport = undefined
      await expect(changedSend).rejects.toThrow()
      expect(dispatches).toBe(2)
      const accountSession = await create(ctx, workspace.id, options)
      const accountEntered = Promise.withResolvers<void>()
      const releaseAccount = Promise.withResolvers<void>()
      heldReport = { entered: () => accountEntered.resolve(), wait: releaseAccount.promise }
      const accountSend = send(ctx, accountSession.id, 'account changes during admission')
      await accountEntered.promise
      beginNativeAccountMutation('muse')
      releaseAccount.resolve()
      heldReport = undefined
      await expect(accountSend).rejects.toThrow()
      expect(dispatches).toBe(2)
      const lateSession = await create(ctx, workspace.id, options)
      const chatEntered = Promise.withResolvers<void>()
      const releaseChat = Promise.withResolvers<void>()
      holdChat = { entered: () => chatEntered.resolve(), wait: releaseChat.promise }
      expect((await send(ctx, lateSession.id, 'held response')).accepted).toBe(true)
      await chatEntered.promise
      trusted = false
      await expect(handlers.get(RPC_CHANNELS.sessions.RESPOND_TO_PERMISSION)(ctx, lateSession.id, 'request', true, true)).rejects.toThrow()
      await expect(handlers.get(RPC_CHANNELS.sessions.DELETE)(ctx, lateSession.id)).rejects.toThrow('Stop the Windows direct turn')
      await handlers.get(RPC_CHANNELS.sessions.CANCEL)(ctx, lateSession.id)
      releaseChat.resolve()
      for (let i = 0; i < 100 && manager.sessions.get(lateSession.id)?.isProcessing; i++) await Bun.sleep(10)
      expect(events.some((event: any) => event.type === 'text_delta' && event.delta === 'late fixture')).toBe(false)
      await expect(send(ctx, session.id, 'second')).rejects.toThrow()
    } finally {
      attachment.abort()
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
      manager.cleanup()
      mock.restore()
    }
  }, 30000)
}
