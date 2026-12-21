import { expect, it, mock } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PushTarget, SessionEvent } from '@craft-agent/shared/protocol'
import type { HandlerDeps } from '../handlers/handler-deps'
import type { HandlerFn, RpcServer } from '../transport/types'

// Configure the fixture before importing modules that resolve the config directory.
const configDir = mkdtempSync(join(tmpdir(), 'branch-event-order-'))
process.env.CRAFT_CONFIG_DIR = configDir
let failPreflight = false
const backend = await import('@craft-agent/shared/agent/backend')
mock.module('@craft-agent/shared/agent/backend', () => ({
  ...backend,
  createBackendFromResolvedContext: () => ({
    supportsBranching: true,
    postInit: async () => ({}),
    ensureBranchReady: async () => { if (failPreflight) throw new Error('fixture failure') },
    getSummarizeCallback: () => undefined,
    setPermissionMode: () => {},
    destroy: () => {},
  }),
}))
const { addWorkspace, saveConfig, addLlmConnection } = await import('@craft-agent/shared/config')
const { RPC_CHANNELS } = await import('@craft-agent/shared/protocol')
const { SessionManager, setSessionPlatform } = await import('./SessionManager')
const { registerSessionsHandlers } = await import('../handlers/rpc/sessions')
saveConfig({ workspaces: [], activeWorkspaceId: null, activeSessionId: null })
addLlmConnection({ slug: 'fixture', name: 'Fixture', providerType: 'pi_compat', authType: 'api_key', createdAt: 1 })
const logger = { info() {}, warn() {}, error() {}, debug() {} }
const platform = { logger, appRootPath: configDir, resourcesPath: configDir, isPackaged: false }
setSessionPlatform(platform as Parameters<typeof setSessionPlatform>[0])
type Managed = ReturnType<typeof import('./SessionManager').createManagedSession>
type Runtime = { sessions: Map<string, Managed>; getOrCreateAgent(managed: Managed): Promise<unknown> }

async function harness(name: string) {
  const workspace = addWorkspace({ name, rootPath: join(configDir, name) })
  const manager = new SessionManager()
  manager.waitForSessionsLoaded = async () => {}
  const events: Array<{ target: PushTarget; event: SessionEvent }> = []
  const creationSnapshots = new Map<string, ReturnType<typeof manager.getSessionSnapshot>>()
  manager.setEventSink((channel, target, event: SessionEvent) => {
    if (channel === RPC_CHANNELS.sessions.EVENT) {
      events.push({ target, event })
      if (event.type === 'session_created') creationSnapshots.set(event.sessionId, manager.getSessionSnapshot(event.sessionId))
    }
  })
  const runtime = manager as unknown as Runtime
  const parent = await manager.createSession(workspace.id, { llmConnection: 'fixture' })
  const managed = runtime.sessions.get(parent.id)!
  managed.messages.push({ id: 'message', role: 'user', content: 'hello', timestamp: 1 })
  managed.sdkSessionId = 'fixture-sdk'
  const handlers = new Map<string, HandlerFn>()
  const server = { handle(channel: string, handler: HandlerFn) { handlers.set(channel, handler) } } as RpcServer
  registerSessionsHandlers(server, { sessionManager: manager, platform } as unknown as HandlerDeps)
  const call = (clientId: string, channel: string, ...args: unknown[]) =>
    handlers.get(channel)!({ clientId, workspaceId: workspace.id, webContentsId: null }, ...args)
  const options = { branchFromSessionId: parent.id, branchFromMessageId: 'message', llmConnection: 'fixture' }
  events.length = 0
  return { workspace, manager, runtime, managed, events, creationSnapshots, call, options }
}

it('failed branch preflight emits no creation or connection event', async () => {
  const h = await harness('failure')
  failPreflight = true
  try {
    await expect(h.call('initiator', RPC_CHANNELS.sessions.CREATE, h.workspace.id, h.options)).rejects.toThrow('fixture failure')
    expect(h.events.filter(({ event }) => event.type === 'connection_changed' || event.type === 'session_created')).toEqual([])
  } finally { failPreflight = false }
})

it('successful RPC creates one observer event and immediately exposes complete metadata', async () => {
  const h = await harness('success')
  const branch = await h.call('initiator', RPC_CHANNELS.sessions.CREATE, h.workspace.id, h.options)
  expect(h.events.filter(({ event }) => event.sessionId === branch.id)).toEqual([
    { target: { to: 'workspace', workspaceId: h.workspace.id, exclude: 'initiator' }, event: { type: 'session_created', sessionId: branch.id } },
  ])
  expect(branch).toMatchObject({ llmConnection: 'fixture', supportsBranching: true })
  expect(h.creationSnapshots.get(branch.id)).toMatchObject({ id: branch.id, llmConnection: 'fixture', supportsBranching: true })
  expect(await h.call('observer', RPC_CHANNELS.sessions.GET_METADATA, branch.id)).toMatchObject({ id: branch.id, llmConnection: 'fixture', supportsBranching: true })
})

it('ordinary connection locking still sends a connection update', async () => {
  const h = await harness('ordinary')
  await h.runtime.getOrCreateAgent(h.managed)
  expect(h.events.filter(({ event }) => event.type === 'connection_changed')).toMatchObject([
    { target: { to: 'workspace', workspaceId: h.workspace.id }, event: { sessionId: h.managed.id, connectionSlug: 'fixture' } },
  ])
})
