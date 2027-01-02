import { expect, spyOn, test } from 'bun:test'
import { resolve } from 'node:path'
import * as config from '@craft-agent/shared/config'
import * as native from '@craft-agent/shared/agent/native'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { WsRpcClient } from '../../transport/client'
import { WsRpcServer } from '../../transport/server'
import { SessionManager } from '../../sessions/SessionManager'
import { registerSessionsHandlers } from './sessions'
import { registerLlmConnectionsHandlers } from './llm-connections'
import type { HandlerDeps } from '../handler-deps'

// A real authenticated loopback socket is deliberately not an embedded desktop.
// The synthetic profile, session and platform do not establish Windows host security.
test('remote socket cannot start direct account setup or bypass closed direct message admission', async () => {
  const platform = process.platform
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
  const root = resolve('fixture-workspace')
  const workspace = spyOn(config, 'getWorkspaceByNameOrId').mockImplementation(id => ({ id, rootPath: root } as config.Workspace))
  const setup = spyOn(native, 'nativeSetup').mockResolvedValue({ state: 'signed-out' })
  const phases: string[] = []
  let providerLaunches = 0
  const session = { id: 'session', workspaceId: 'workspace', workspace: { id: 'workspace', rootPath: root },
    windowsDirectRoute: { provider: 'muse', connectionSlug: 'fixture', model: 'fixture-model' },
    nativeProvider: 'muse', isPrivate: false, isProcessing: false, messageQueue: [] as unknown[] }
  const manager = Object.assign(Object.create(SessionManager.prototype), {
    sessions: new Map([['session', session]]), replacingOrchestrators: new Set(), admissionTails: new Map(),
    pendingDirectAdmissions: new WeakMap(),
    waitForSessionsLoaded: async () => { phases.push('sessions-loaded') }, getSessionSnapshot: () => session,
    getOrCreateAgent: async () => { providerLaunches++; throw new Error('unexpected provider launch') },
    notifySessionCreated: () => { throw new Error('unexpected publication') },
  }) as SessionManager
  const createSession = manager.createSession.bind(manager)
  manager.createSession = async (...args) => { phases.push('manager-create'); return createSession(...args) }
  const token = 'synthetic-test-token-with-sufficient-entropy'
  const server = new WsRpcServer({ host: '127.0.0.1', port: 0, requireAuth: true,
    validateToken: async value => value === token, serverId: 'fixture' })
  const deps = { sessionManager: manager, platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
    ownsLocalNativeSetupConnection: () => false } as unknown as HandlerDeps
  let client: WsRpcClient | undefined
  try {
    // Preserve the real registered handler and record whether it received and settled
    // the request. This distinguishes lost requests from missing RPC responses.
    const register = server.handle.bind(server)
    server.handle = (channel, handler) => register(channel, async (context, ...args) => {
      if (channel !== RPC_CHANNELS.sessions.CREATE) return handler(context, ...args)
      phases.push('handler-entered')
      try {
        const result = await handler(context, ...args)
        phases.push('handler-resolved')
        return result
      } catch (error) {
        phases.push('handler-rejected')
        throw error
      }
    })
    registerSessionsHandlers(server, deps)
    registerLlmConnectionsHandlers(server, deps)
    await server.listen()
    client = new WsRpcClient(`ws://127.0.0.1:${server.port}`, {
      token, workspaceId: 'workspace', autoReconnect: false, requestTimeout: 4000,
    })
    client.connect()
    const deadline = Date.now() + 3000
    while (!client.isConnected) {
      if (Date.now() > deadline) throw new Error('socket connection timed out')
      await Bun.sleep(10)
    }
    expect(await client.invoke(RPC_CHANNELS.nativeAgent.SETUP, 'muse', 'login', 'direct'))
      .toEqual({ state: 'unsupported' })
    expect(setup).not.toHaveBeenCalled()
    const createError = await client.invoke(RPC_CHANNELS.sessions.CREATE, 'workspace', { windowsDirect: { provider: 'muse' },
      llmConnection: 'fixture', model: 'fixture-model', permissionMode: 'allow-all', enabledSourceSlugs: [] })
      .then(() => undefined, error => error)
    if (createError instanceof Error && createError.message.includes('Request timeout:')) {
      throw new Error(`Create request timed out; phases: ${phases.join(',') || 'handler-not-entered'}`)
    }
    expect(createError).toBeInstanceOf(Error)
    expect(createError.message).toContain('Windows direct session creation is unavailable')
    expect(phases).toEqual(['handler-entered', 'sessions-loaded', 'manager-create', 'handler-rejected'])
    for (const delivery of [undefined, 'queue', 'steer']) {
      await expect(client.invoke(RPC_CHANNELS.sessions.SEND_MESSAGE, 'session', 'synthetic prompt', undefined, undefined,
        delivery ? { delivery } : undefined)).rejects.toThrow('Windows direct turn admission is unavailable')
      expect(session.messageQueue).toEqual([])
    }
    expect(setup).not.toHaveBeenCalled()
    expect(providerLaunches).toBe(0)
  } finally {
    client?.destroy()
    await server.close()
    setup.mockRestore(); workspace.mockRestore()
    Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  }
}, 15000)
