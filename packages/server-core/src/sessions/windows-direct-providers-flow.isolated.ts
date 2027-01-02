import { expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Test-only gate and host qualification. This is not installed Windows evidence.
if (!process.env.DIRECT_PROVIDERS_CHILD) {
  it('dispatches exact Codex and Antigravity grants through registered session handlers', async () => {
    const home = mkdtempSync(join(tmpdir(), 'direct-providers-'))
    const child = Bun.spawn([process.execPath, 'test', import.meta.path], { env: { ...process.env, HOME: home,
      CRAFT_CONFIG_DIR: join(home, 'config'), DIRECT_PROVIDERS_CHILD: '1' }, stdout: 'pipe', stderr: 'pipe' })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    try { expect({ code, output: out + err }).toMatchObject({ code: 0 }) }
    finally { rmSync(home, { recursive: true, force: true }) }
  }, 60000)
} else {
  it('binds each created route to its foreground provider and model', async () => {
    const realGrant = await import('./windows-direct-grant')
    mock.module('./windows-direct-grant', () => ({ ...realGrant, WINDOWS_DIRECT_SERVER_ADMISSION_READY: true,
      isWindowsDirectPublicReady: () => true }))
    const direct = await import('@craft-agent/shared/agent/windows-direct')
    mock.module('@craft-agent/shared/agent/windows-direct', () => ({ ...direct,
      windowsDirectProviderReport: async (provider: string) => ({ availability: 'limited',
        providerIdentity: `${provider}:fixture`, providerHistory: true, outsideWorkspace: true }),
    }))
    const trust = await import('@craft-agent/shared/agent/windows-direct-trust')
    mock.module('@craft-agent/shared/agent/windows-direct-trust', () => ({ ...trust,
      readWindowsDirectApproval: () => ({ approvalId: 'fixture', executable: 'fixture', digest: 'fixture' }),
      isWindowsDirectApprovalIdentityCurrent: (provider: string, identity: string) => identity === `${provider}:fixture`,
      isWindowsDirectTrustCurrent: () => true,
    }))
    const config = await import('@craft-agent/shared/config')
    const { RPC_CHANNELS } = await import('@craft-agent/shared/protocol')
    const { loadSession } = await import('@craft-agent/shared/sessions')
    const { NativeAgent } = await import('../../../shared/src/agent/backend/native-agent')
    const { tryBeginWindowsDirectCodexAccountOperation, endWindowsDirectCodexAccountOperation } = await import('@craft-agent/shared/agent/codex')
    const { beginNativeAccountMutation } = await import('../domain/native-account-revision')
    const { SessionManager, setSessionPlatform } = await import('./SessionManager')
    const { registerSessionsHandlers } = await import('../handlers/rpc/sessions')
    const { WsRpcServer } = await import('../transport/server')
    const { WsRpcClient } = await import('../transport/client')
    config.saveConfig({ workspaces: [], activeWorkspaceId: null, activeSessionId: null })
    const workspace = config.addWorkspace({ name: 'Fixture', rootPath: join(process.env.HOME!, 'workspace') })
    for (const provider of ['codex', 'antigravity'] as const) {
      const model = provider === 'codex' ? 'codex/fixture-model' : 'fixture-model'
      expect(config.addLlmConnection({ slug: `fixture-${provider}`, name: provider, providerType: provider,
        authType: 'none', models: [model], defaultModel: model, createdAt: 1 })).toBe(true)
    }
    const platform = { logger: { info() {}, warn() {}, error() {}, debug() {} }, appRootPath: process.env.HOME!,
      resourcesPath: process.env.HOME!, isPackaged: false }
    setSessionPlatform(platform as never)
    const manager = new SessionManager() as any
    manager.waitForSessionsLoaded = async () => {}
    manager.sendEvent = () => {}
    manager.onProcessingStopped = (id: string) => { const s = manager.sessions.get(id); if (s) s.isProcessing = false }
    const observed: Array<{ provider: string; sessionId: string; prompt: string; model: string; identity: string }> = []
    manager.setUpTurnAgent = async (managed: any) => {
      const provider = managed.windowsDirectRoute.provider
      const record = (grant: any, prompt: string, model: string) => {
        expect(grant?.isCurrent()).toBe(true)
        expect(grant).toMatchObject({ provider, operation: 'turn', privacy: 'public', sessionId: managed.id,
          workspaceId: workspace.id, attachmentId: 'fixture-attachment', approvalIdentity: `${provider}:fixture` })
        observed.push({ provider, sessionId: managed.id, prompt, model, identity: grant.approvalIdentity })
      }
      if (provider === 'antigravity') {
        // Real NativeAgent selection/authority-to-adapter path; only the adapter operation is synthetic.
        const agent = new NativeAgent({ provider: 'anthropic', isHeadless: true, workspace,
          getNativeTurnAuthority: (signal: AbortSignal, folders: readonly string[]) =>
            manager.nativeTurnAuthority(managed, folders),
        } as never, 'antigravity', async (_provider, turn) => {
          expect(_provider).toBe('antigravity')
          record(turn.authority?.windowsDirect, turn.prompt, turn.model!)
        })
        agent.setPermissionMode('allow-all'); agent.setModel('fixture-model')
        managed.agent = agent
        return agent
      }
      // Codex grant is passed in ChatOptions; the real Codex adapter is covered separately.
      const agent = { getModel: () => managed.model, getPermissionMode: () => 'allow-all',
        updateWorkingDirectory() {}, getSessionId: () => undefined, forceAbort() {},
        async *chat(prompt: string, _attachments: unknown, options: any) {
          expect(options?.windowsDirectSelected).toBe(true)
          record(options?.windowsDirect, prompt, managed.model)
          yield { type: 'complete' }
        } }
      managed.agent = agent
      return agent
    }
    const handlers = new Map<string, any>()
    const server = { handle: (name: string, fn: unknown) => handlers.set(name, fn) }
    const deps = { sessionManager: manager, platform,
      ownsLocalNativeSetupConnection: (window: number, client: string, id: string) =>
        window === 12 && client === 'desktop' && id === workspace.id }
    registerSessionsHandlers(server as never, deps as never)
    const token = 'synthetic-test-token-with-sufficient-entropy'
    const socketServer = new WsRpcServer({ host: '127.0.0.1', port: 0, requireAuth: true,
      validateToken: async value => value === token, serverId: 'fixture' })
    const remoteOwners: Array<{ clientId: string; workspaceId: string | null; webContentsId: number | null }> = []
    const registerSocket = socketServer.handle.bind(socketServer)
    socketServer.handle = (channel, handler) => registerSocket(channel, async (context, ...args) => {
      if (channel === RPC_CHANNELS.sessions.SEND_MESSAGE) remoteOwners.push({ clientId: context.clientId,
        workspaceId: context.workspaceId, webContentsId: context.webContentsId })
      return handler(context, ...args)
    })
    registerSessionsHandlers(socketServer, deps as never)
    await socketServer.listen()
    const clients: InstanceType<typeof WsRpcClient>[] = []
    const originalPlatform = process.platform
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    const attachment = new AbortController()
    const ctx = { clientId: 'desktop', webContentsId: 12, workspaceId: workspace.id,
      workspaceAttachment: { id: 'fixture-attachment', signal: attachment.signal } }
    try {
      for (const provider of ['codex', 'antigravity'] as const) {
        const model = provider === 'codex' ? 'codex/fixture-model' : 'fixture-model'
        const create = handlers.get(RPC_CHANNELS.sessions.CREATE)
        const send = handlers.get(RPC_CHANNELS.sessions.SEND_MESSAGE)
        const options = { windowsDirect: { provider }, llmConnection: `fixture-${provider}`, model,
          permissionMode: 'allow-all', enabledSourceSlugs: [] }
        await expect(create({ ...ctx, authenticatedByCookie: true }, workspace.id, options)).rejects.toThrow()
        await expect(create(ctx, workspace.id, { ...options, model: 'wrong-model' })).rejects.toThrow()
        if (provider === 'codex') {
          const account = tryBeginWindowsDirectCodexAccountOperation()!
          try { await expect(create(ctx, workspace.id, options)).rejects.toThrow('account is busy') }
          finally { endWindowsDirectCodexAccountOperation(account) }
          const entered = Promise.withResolvers<void>()
          const release = Promise.withResolvers<void>()
          manager.waitForSessionsLoaded = async () => { entered.resolve(); await release.promise }
          const pending = create(ctx, workspace.id, options)
          await entered.promise
          const change = tryBeginWindowsDirectCodexAccountOperation()!
          beginNativeAccountMutation('codex')
          endWindowsDirectCodexAccountOperation(change)
          release.resolve()
          await expect(pending).rejects.toThrow()
          manager.waitForSessionsLoaded = async () => {}
        }
        const session = await create(ctx, workspace.id, options)
        expect(loadSession(workspace.rootPath, session.id)?.windowsDirectRoute).toEqual({ provider,
          connectionSlug: `fixture-${provider}`, model })
        await expect(send({ ...ctx, authenticatedByCookie: true }, session.id, `prompt-${provider}`)).rejects.toThrow()
        if (provider === 'codex') {
          const account = tryBeginWindowsDirectCodexAccountOperation()!
          try { await expect(send(ctx, session.id, 'busy')).rejects.toThrow('account is busy') }
          finally { endWindowsDirectCodexAccountOperation(account) }
          const blocker = Promise.withResolvers<void>()
          manager.admissionTails.set(session.id, blocker.promise)
          const pending = send(ctx, session.id, 'account changed while waiting')
          const change = tryBeginWindowsDirectCodexAccountOperation()!
          beginNativeAccountMutation('codex')
          endWindowsDirectCodexAccountOperation(change)
          blocker.resolve()
          await expect(pending).rejects.toThrow()
        }
        expect(observed.filter(item => item.sessionId === session.id)).toEqual([])
        expect((await send(ctx, session.id, `prompt-${provider}`)).accepted).toBe(true)
        for (let i = 0; i < 300 && !observed.some(item => item.sessionId === session.id); i++) await Bun.sleep(10)
        expect(observed.filter(item => item.sessionId === session.id)).toEqual([{ provider, sessionId: session.id,
          prompt: `prompt-${provider}`, model, identity: `${provider}:fixture` }])
        // Matching positive control above uses the same session/route; this socket
        // has a distinct authenticated remote attachment, not desktop ownership.
        const remote = new WsRpcClient(`ws://127.0.0.1:${socketServer.port}`, {
          token, workspaceId: workspace.id, autoReconnect: false, requestTimeout: 4000,
        })
        clients.push(remote); remote.connect()
        const deadline = Date.now() + 3000
        while (!remote.isConnected) {
          if (Date.now() > deadline) throw new Error('remote socket connection timed out')
          await Bun.sleep(10)
        }
        const beforeRemote = observed.length
        await expect(remote.invoke(RPC_CHANNELS.sessions.SEND_MESSAGE, session.id, 'remote prompt'))
          .rejects.toThrow('live desktop workspace')
        expect(remoteOwners.at(-1)).toMatchObject({ workspaceId: workspace.id, webContentsId: null })
        expect(remoteOwners.at(-1)?.clientId).not.toBe('desktop')
        expect(observed.length).toBe(beforeRemote)
        remote.destroy()
      }
    } finally {
      attachment.abort()
      for (const client of clients) client.destroy()
      await socketServer.close()
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
      manager.cleanup(); mock.restore()
    }
  }, 30000)
}
