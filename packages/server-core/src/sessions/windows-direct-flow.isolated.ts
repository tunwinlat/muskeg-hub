import { expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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
    config.saveConfig({ workspaces: [], activeWorkspaceId: null, activeSessionId: null })
    const workspace = config.addWorkspace({ name: 'Fixture', rootPath: join(process.env.HOME!, 'workspace') })
    expect(config.addLlmConnection({ slug: 'fixture-muse', name: 'Fixture', providerType: 'muse', authType: 'none',
      models: ['fixture-model'], defaultModel: 'fixture-model', createdAt: 1 })).toBe(true)
    const platform = { logger: { info() {}, warn() {}, error() {}, debug() {} }, appRootPath: process.env.HOME!,
      resourcesPath: process.env.HOME!, isPackaged: false }
    setSessionPlatform(platform as never)
    const manager = new SessionManager() as any
    manager.waitForSessionsLoaded = async () => {}
    const events: unknown[] = []
    manager.sendEvent = (event: unknown) => { events.push(event) }
    let dispatches = 0
    let grantCurrent = false
    let holdChat: { entered: () => void; wait: Promise<void> } | undefined
    const agent = { getModel: () => 'fixture-model', getPermissionMode: () => 'allow-all',
      updateWorkingDirectory() {}, getSessionId: () => undefined, forceAbort() {},
      async *chat(_message: string, _attachments: unknown, options: any) {
        const active = [...manager.sessions.values()].find((s: any) => s.windowsDirectRoute && s.isProcessing) as any
        const authority = manager.nativeTurnAuthority(active, [])
        grantCurrent = options?.windowsDirectSelected === true && authority?.windowsDirect?.isCurrent() === true &&
          authority.windowsDirect.approvalIdentity === 'muse:fixture'
        dispatches++
        if (holdChat) { const hold = holdChat; hold.entered(); await hold.wait; yield { type: 'text_delta', text: 'late fixture' } }
        yield { type: 'complete' }
      } }
    manager.setUpTurnAgent = async (managed: any) => { managed.agent = agent; return agent }
    manager.onProcessingStopped = (id: string) => { const s = manager.sessions.get(id); if (s) s.isProcessing = false }
    const handlers = new Map<string, any>()
    registerSessionsHandlers({ handle: (name: string, fn: unknown) => handlers.set(name, fn) } as never,
      { sessionManager: manager, platform, ownsLocalNativeSetupConnection: (window: number, client: string, id: string) =>
        window === 12 && client === 'desktop' && id === workspace.id } as never)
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
      const session = await create(ctx, workspace.id, options)
      expect(loadSession(workspace.rootPath, session.id)?.windowsDirectRoute).toEqual({ provider: 'muse',
        connectionSlug: 'fixture-muse', model: 'fixture-model' })
      await expect(manager.updateSessionModel(session.id, workspace.id, 'other')).rejects.toThrow('immutable')
      const send = handlers.get(RPC_CHANNELS.sessions.SEND_MESSAGE)
      await expect(send({ ...ctx, authenticatedByCookie: true }, session.id, 'hello')).rejects.toThrow()
      const accepted = await send(ctx, session.id, 'hello')
      expect(accepted.accepted).toBe(true)
      for (let i = 0; i < 200 && !dispatches; i++) await Bun.sleep(10)
      expect({ dispatches, events }).toMatchObject({ dispatches: 1 })
      expect(grantCurrent).toBe(true)
      const pendingSession = await create(ctx, workspace.id, options)
      const reportEntered = Promise.withResolvers<void>()
      const releaseReport = Promise.withResolvers<void>()
      heldReport = { entered: () => reportEntered.resolve(), wait: releaseReport.promise }
      const pendingSend = send(ctx, pendingSession.id, 'cancel before dispatch')
      await reportEntered.promise
      await expect(handlers.get(RPC_CHANNELS.sessions.CANCEL)({ ...ctx,
        workspaceAttachment: { id: 'other-attachment', signal: attachment.signal } }, pendingSession.id)).rejects.toThrow()
      await handlers.get(RPC_CHANNELS.sessions.CANCEL)(ctx, pendingSession.id)
      releaseReport.resolve()
      heldReport = undefined
      await expect(pendingSend).rejects.toThrow()
      expect(dispatches).toBe(1)
      const lateSession = await create(ctx, workspace.id, options)
      const chatEntered = Promise.withResolvers<void>()
      const releaseChat = Promise.withResolvers<void>()
      holdChat = { entered: () => chatEntered.resolve(), wait: releaseChat.promise }
      expect((await send(ctx, lateSession.id, 'held response')).accepted).toBe(true)
      await chatEntered.promise
      attachment.abort()
      releaseChat.resolve()
      for (let i = 0; i < 100 && manager.sessions.get(lateSession.id)?.isProcessing; i++) await Bun.sleep(10)
      expect(events.some((event: any) => event.type === 'text_delta' && event.delta === 'late fixture')).toBe(false)
      trusted = false
      await expect(send(ctx, session.id, 'second')).rejects.toThrow()
    } finally {
      attachment.abort()
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
      manager.cleanup()
      mock.restore()
    }
  }, 30000)
}
