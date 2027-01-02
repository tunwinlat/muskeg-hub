import { expect, mock, spyOn, test } from 'bun:test'
import { resolve } from 'node:path'
import * as storage from '@craft-agent/shared/config/storage'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import type { HandlerFn, RequestContext, RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
const grant = await import('../../sessions/windows-direct-grant')
mock.module('../../sessions/windows-direct-grant', () => ({ ...grant, isWindowsDirectPublicReady: () => false }))
const { SessionManager } = await import('../../sessions/SessionManager')
const { registerSessionsHandlers } = await import('./sessions')

// Registered RPC and SessionManager admission/control methods, with a synthetic
// in-memory session and test-only Windows host identity. No provider is launched.
test('closed direct create and send reject before publication or queue; controls require the owning attachment', async () => {
  const platform = process.platform
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
  const root = resolve('fixture-workspace')
  const registration = spyOn(storage, 'readWorkspaceRecoveryRegistrations').mockReturnValue([
    { id: 'workspace', rootPath: root, epoch: 'registration' },
  ])
  const first = new AbortController(), second = new AbortController()
  const ctx: RequestContext = { clientId: 'desktop', webContentsId: 12, workspaceId: 'workspace',
    workspaceAttachment: { id: 'first', signal: first.signal } }
  const other = { ...ctx, workspaceAttachment: { id: 'second', signal: second.signal } }
  const replacedSignal = { ...ctx, workspaceAttachment: { id: 'first', signal: second.signal } }
  const session = { id: 'session', workspaceId: 'workspace', workspace: { id: 'workspace', rootPath: root },
    windowsDirectRoute: { provider: 'muse', connectionSlug: 'fixture', model: 'fixture-model' },
    nativeProvider: 'muse', isPrivate: false, isProcessing: true, processingGeneration: 1, messageQueue: [] as unknown[] }
  const nativeOwner = { workspaceId: 'workspace', workspaceRoot: root, attachmentId: 'first',
    registrationEpoch: 'registration', signal: first.signal, isCurrent: () => !first.signal.aborted }
  const registrations = new WeakMap<object, unknown>([[session, { workspaceId: 'workspace', rootPath: root, epoch: 'registration' }]])
  const owners = new WeakMap<object, unknown>([[session, { generation: 1, authority: nativeOwner, grant: { isCurrent: () => true } }]])
  const pendingAdmissions = new WeakMap<object, unknown>()
  const controls: string[] = [], events: unknown[] = []
  const manager = Object.assign(Object.create(SessionManager.prototype), {
    sessions: new Map([['session', session]]), replacingOrchestrators: new Set(), admissionTails: new Map(),
    activeHandoffSources: new Map(),
    pendingDirectAdmissions: pendingAdmissions,
    nativeSessionRegistrations: registrations, nativeTurnOwners: owners,
    waitForSessionsLoaded: async () => {}, getSessionSnapshot: () => session,
    isDeletedOrDeleting: () => false,
    notifySessionCreated: () => { throw new Error('unexpected publication') },
    cancelProcessing: async () => { controls.push('stop') },
    respondToPermission: async () => { controls.push('approval'); return true },
  }) as InstanceType<typeof SessionManager>
  const handlers = new Map<string, HandlerFn>()
  const server: RpcServer = { handle(channel, handler) { handlers.set(channel, handler) },
    push(...args) { events.push(args) }, async invokeClient() {}, hasClientCapability: () => false,
    findClientsWithCapability: () => [] }
  try {
    registerSessionsHandlers(server, { sessionManager: manager,
      platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
      ownsLocalNativeSetupConnection: (window: number, client: string, workspace: string) =>
        window === 12 && client === 'desktop' && workspace === 'workspace',
    } as unknown as HandlerDeps)
    const create = handlers.get(RPC_CHANNELS.sessions.CREATE)!
    await expect(create(ctx, 'workspace', { windowsDirect: { provider: 'muse' }, llmConnection: 'fixture',
      model: 'fixture-model', permissionMode: 'allow-all', enabledSourceSlugs: [] }))
      .rejects.toThrow('Windows direct session creation is unavailable')
    const send = handlers.get(RPC_CHANNELS.sessions.SEND_MESSAGE)!
    for (const delivery of [undefined, 'queue', 'steer']) {
      await expect(send(ctx, 'session', 'synthetic prompt', undefined, undefined,
        delivery ? { delivery } : undefined)).rejects.toThrow('Windows direct turn admission is unavailable')
      expect(session.messageQueue).toEqual([])
    }
    expect(events).toEqual([])

    const stop = handlers.get(RPC_CHANNELS.sessions.CANCEL)!
    const approve = handlers.get(RPC_CHANNELS.sessions.RESPOND_TO_PERMISSION)!
    await expect(stop(other, 'session')).rejects.toThrow('owning desktop workspace')
    await expect(approve(other, 'session', 'request', true, false)).rejects.toThrow('owning desktop workspace')
    await expect(approve(replacedSignal, 'session', 'request', true, false)).rejects.toThrow('owning desktop workspace')
    await expect(stop({ ...ctx, authenticatedByCookie: true }, 'session')).rejects.toThrow('owning desktop workspace')
    expect(controls).toEqual([])
    await approve(ctx, 'session', 'request', true, false)
    await stop(ctx, 'session')
    expect(controls).toEqual(['approval', 'stop'])

    let grantCurrent = true
    owners.set(session, { generation: 1, authority: nativeOwner, grant: { isCurrent: () => grantCurrent } })
    grantCurrent = false
    await expect(approve(ctx, 'session', 'request', true, false)).rejects.toThrow('owning desktop workspace')
    await stop(ctx, 'session')
    expect(controls).toEqual(['approval', 'stop', 'stop'])

    owners.delete(session)
    session.isProcessing = false
    const pending = new AbortController()
    pendingAdmissions.set(session, { context: {}, authority: nativeOwner, cancel: pending })
    await expect(approve(other, 'session', 'request', true, false)).rejects.toThrow('owning desktop workspace')
    await expect(approve(ctx, 'session', 'request', true, false)).rejects.toThrow('owning desktop workspace')
    await expect(stop(other, 'session')).rejects.toThrow('owning desktop workspace')
    await stop(ctx, 'session')
    expect(controls).toEqual(['approval', 'stop', 'stop', 'stop'])
    pending.abort()
    await stop(ctx, 'session')
    first.abort()
    await expect(approve(ctx, 'session', 'request', true, false)).rejects.toThrow('owning desktop workspace')
    expect(controls).toEqual(['approval', 'stop', 'stop', 'stop', 'stop'])
  } finally {
    first.abort(); second.abort(); registration.mockRestore()
    Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  }
})
