import { expect, it, spyOn } from 'bun:test'
import { resolve } from 'node:path'
import * as config from '@craft-agent/shared/config'
import * as storage from '@craft-agent/shared/config/storage'
import * as native from '@craft-agent/shared/agent/native'
import * as direct from '@craft-agent/shared/agent/windows-direct'
import * as trust from '@craft-agent/shared/agent/windows-direct-trust'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import type { HandlerFn, RequestContext, RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import type { SendMessageAuthority } from '../session-manager-interface'
import { registerLlmConnectionsHandlers } from './llm-connections'
import { registerSessionsHandlers } from './sessions'

it.skipIf(process.platform !== 'win32')('does not fall through to isolated setup when direct is unavailable', async () => {
  const handlers = new Map<string, HandlerFn>()
  const server: RpcServer = {
    handle(channel, handler) { handlers.set(channel, handler) },
    push() {}, async invokeClient() {}, hasClientCapability: () => false, findClientsWithCapability: () => [],
  }
  const attachment = new AbortController()
  const ctx: RequestContext = { clientId: 'embedded', webContentsId: 12, workspaceId: 'workspace',
    workspaceAttachment: { id: 'attachment', signal: attachment.signal } }
  const rootPath = resolve('fixture-workspace')
  const registration = spyOn(storage, 'readWorkspaceRecoveryRegistrations')
    .mockReturnValue([{ id: 'workspace', rootPath, epoch: 'registration' }])
  const workspace = spyOn(config, 'getWorkspaceByNameOrId').mockReturnValue({ id: 'workspace', rootPath } as config.Workspace)
  const capability = spyOn(direct, 'windowsDirectProviderReport').mockResolvedValue({
    availability: 'unsupported', providerHistory: true, outsideWorkspace: true,
  })
  const setup = spyOn(native, 'nativeSetup').mockResolvedValue({ state: 'signed-out' })
  try {
    registerLlmConnectionsHandlers(server, {
      sessionManager: {}, platform: {}, ownsLocalNativeSetupConnection: () => true,
    } as unknown as HandlerDeps)
    const invoke = handlers.get(RPC_CHANNELS.nativeAgent.SETUP)!
    expect(await invoke(ctx, 'muse', 'status', 'direct')).toMatchObject({ state: 'unsupported' })
    expect(setup).not.toHaveBeenCalled()
    expect(await invoke(ctx, 'muse', 'status', 'isolated')).toMatchObject({ state: 'signed-out' })
    expect(setup).toHaveBeenCalledTimes(1)
  } finally {
    registration.mockRestore(); workspace.mockRestore(); capability.mockRestore(); setup.mockRestore()
  }
})

it.skipIf(process.platform !== 'win32')('cancels Windows Codex account startup only from its original local attachment', async () => {
  const handlers = new Map<string, HandlerFn>()
  const server: RpcServer = {
    handle(channel, handler) { handlers.set(channel, handler) },
    push() {}, async invokeClient() {}, hasClientCapability: () => false, findClientsWithCapability: () => [],
  }
  const attachment = new AbortController()
  const ctx: RequestContext = { clientId: 'embedded', webContentsId: 12, workspaceId: 'workspace',
    workspaceAttachment: { id: 'attachment', signal: attachment.signal } }
  const rootPath = resolve('fixture-workspace')
  const dispatched = Promise.withResolvers<AbortSignal>()
  const approval = Object.freeze({ approvalId: '10000000-0000-4000-8000-000000000001',
    executable: 'C:\\fixture\\codex.exe', digest: 'a'.repeat(64) })
  const approvalIdentity = `codex:${approval.approvalId}`
  let trusted = true
  const registration = spyOn(storage, 'readWorkspaceRecoveryRegistrations')
    .mockReturnValue([{ id: 'workspace', rootPath, epoch: 'registration' }])
  const report = spyOn(direct, 'windowsDirectProviderReport').mockResolvedValue({
    availability: 'limited', providerIdentity: approvalIdentity, providerHistory: true, outsideWorkspace: true,
  })
  const readApproval = spyOn(trust, 'readWindowsDirectApproval')
    .mockImplementation(provider => provider === 'codex' ? approval : undefined)
  const currentApproval = spyOn(trust, 'isWindowsDirectTrustCurrent')
    .mockImplementation((provider, candidate) => trusted && provider === 'codex' && candidate === approval)
  const currentIdentity = spyOn(trust, 'isWindowsDirectApprovalIdentityCurrent')
    .mockImplementation((provider, identity) => trusted && provider === 'codex' && identity === approvalIdentity)
  const prepare = spyOn(direct, 'prepareWindowsDirectRuntime').mockImplementation(async (grant, provider, op, _, signal) => {
    expect(grant).toMatchObject({ workspaceId: 'workspace', attachmentId: 'attachment', privacy: 'public', approvalIdentity })
    expect(grant?.isCurrent()).toBe(true)
    expect({ provider, op }).toEqual({ provider: 'codex', op: 'account' })
    dispatched.resolve(signal!)
    signal!.throwIfAborted()
    return new Promise((_, reject) => signal!.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }))
  })
  let pending: Promise<unknown> | undefined
  let cancel: HandlerFn | undefined
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    registerLlmConnectionsHandlers(server, {
      sessionManager: {}, platform: {},
      ownsLocalNativeSetupConnection: (windowId: number, clientId: string) => windowId === 12 && clientId === 'embedded',
    } as unknown as HandlerDeps)
    const start = handlers.get(RPC_CHANNELS.codex.START_OAUTH)!
    cancel = handlers.get(RPC_CHANNELS.codex.CANCEL_OAUTH)!
    expect(await start({ ...ctx, authenticatedByCookie: true })).toMatchObject({ success: false })
    expect(await start({ ...ctx, clientId: 'elsewhere' })).toMatchObject({ success: false })
    expect(prepare).not.toHaveBeenCalled()
    trusted = false
    expect(await start(ctx)).toMatchObject({ success: false })
    expect(prepare).not.toHaveBeenCalled()
    trusted = true
    const started = Promise.resolve(start(ctx))
    pending = started
    const signal = await Promise.race([
      dispatched.promise,
      started.then(() => { throw new Error('Codex setup completed before runtime preparation') }),
      new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('Codex preparation did not start')), 3000) }),
    ])
    clearTimeout(timeout); timeout = undefined
    expect(await cancel({ ...ctx, workspaceAttachment: { id: 'replacement', signal: attachment.signal } }))
      .toEqual({ success: false })
    expect(signal.aborted).toBe(false)
    expect(await cancel(ctx)).toEqual({ success: true })
    expect(signal.aborted).toBe(true)
    expect(await pending).toMatchObject({ success: false })
  } finally {
    clearTimeout(timeout)
    try {
      if (pending && cancel) await cancel(ctx)
      attachment.abort()
      if (pending) {
        let cleanupTimeout: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([pending, new Promise<never>((_, reject) => {
            cleanupTimeout = setTimeout(() => reject(new Error('Codex setup did not settle after cancellation')), 3000)
          })])
        } finally { clearTimeout(cleanupTimeout) }
      }
    } finally {
      registration.mockRestore(); report.mockRestore(); readApproval.mockRestore()
      currentApproval.mockRestore(); currentIdentity.mockRestore(); prepare.mockRestore()
    }
  }
})

it.skipIf(process.platform !== 'win32')('binds a Windows account operation to the embedded attachment and suppresses revoked results', async () => {
  const handlers = new Map<string, HandlerFn>()
  const server: RpcServer = {
    handle(channel, handler) { handlers.set(channel, handler) },
    push() {}, async invokeClient() {}, hasClientCapability: () => false, findClientsWithCapability: () => [],
  }
  const workspaceRoot = resolve('fixture-workspace')
  const revocation = new AbortController()
  const reply = Promise.withResolvers<native.NativeStatus>()
  const admitted = Promise.withResolvers<native.NativeWorkspaceAuthority | undefined>()
  const setup = spyOn(native, 'nativeSetup').mockImplementation(async (_provider, _action, _owner, _options, authority) => {
    admitted.resolve(authority)
    return reply.promise
  })
  const spies = [
    setup,
    spyOn(native, 'nativeSetupRuntime').mockReturnValue({ kind: 'managed', canInstall: false, canUpdate: false }),
    spyOn(config, 'getWorkspaceByNameOrId').mockImplementation(id => ({ id, rootPath: workspaceRoot } as config.Workspace)),
    spyOn(storage, 'readWorkspaceRecoveryRegistrations').mockReturnValue([{ id: 'workspace', rootPath: workspaceRoot, epoch: 'registration' }]),
  ]
  const ctx: RequestContext = { clientId: 'embedded', webContentsId: 12, workspaceId: 'workspace',
    workspaceAttachment: { id: 'attachment', signal: revocation.signal } }
  try {
    registerLlmConnectionsHandlers(server, {
      sessionManager: {}, platform: {},
      ownsLocalNativeSetupConnection: (windowId: number, clientId: string, workspaceId: string) =>
        windowId === 12 && clientId === 'embedded' && workspaceId === 'workspace',
    } as unknown as HandlerDeps)
    const invoke = handlers.get(RPC_CHANNELS.nativeAgent.SETUP)!
    expect(await invoke({ ...ctx, clientId: 'elsewhere' }, 'muse', 'status')).toEqual({ state: 'unsupported' })
    expect(await invoke({ ...ctx, authenticatedByCookie: true }, 'muse', 'status')).toEqual({ state: 'unsupported' })
    expect(await invoke({ ...ctx, workspaceAttachment: undefined }, 'muse', 'status')).toEqual({ state: 'unsupported' })
    expect(setup).not.toHaveBeenCalled()

    const pending = invoke(ctx, 'muse', 'status')
    const authority = await Promise.race([admitted.promise, pending.then(() => {
      throw new Error('The embedded request never reached the native service')
    })])
    expect(authority).toMatchObject({ workspaceRoot, workspaceId: 'workspace', attachmentId: 'attachment' })
    expect(authority?.isCurrent()).toBe(true)
    revocation.abort()
    expect(authority?.isCurrent()).toBe(false)
    reply.resolve({ state: 'connected', models: [{ id: 'fixture-model', name: 'Fixture' }] })
    expect(await pending).toMatchObject({ state: 'unsupported' })
    expect(await pending).not.toHaveProperty('models')
    expect(setup).toHaveBeenCalledTimes(1)
  } finally {
    reply.resolve({ state: 'cancelled' })
    for (const spy of spies) spy.mockRestore()
  }
})

it.skipIf(process.platform !== 'win32')('binds Windows turn input and controls to the owning desktop socket', async () => {
  const handlers = new Map<string, HandlerFn>()
  const server: RpcServer = {
    handle(channel, handler) { handlers.set(channel, handler) },
    push() {}, async invokeClient() {}, hasClientCapability: () => false, findClientsWithCapability: () => [],
  }
  const workspaceRoot = resolve('fixture-workspace')
  const controller = new AbortController()
  const ctx: RequestContext = { clientId: 'owner', webContentsId: 12, workspaceId: 'workspace',
    workspaceAttachment: { id: 'turn-owner', signal: controller.signal } }
  const registration = spyOn(storage, 'readWorkspaceRecoveryRegistrations')
    .mockReturnValue([{ id: 'workspace', rootPath: workspaceRoot, epoch: 'registration' }])
  let owner: SendMessageAuthority['nativeWorkspaceAuthority']
  const controls: string[] = []
  try {
    registerSessionsHandlers(server, {
      platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
      ownsLocalNativeSetupConnection: (windowId: number, clientId: string, workspaceId: string) =>
        windowId === 12 && clientId === 'owner' && workspaceId === 'workspace',
      sessionManager: {
        getSessionSnapshot: () => ({ id: 'session', workspaceId: 'workspace', messages: [] }),
        async sendMessage(...args: unknown[]) {
          owner = (args[8] as SendMessageAuthority).nativeWorkspaceAuthority
          ;(args[7] as (id: string) => void)('message')
        },
        canControlNativeTurn: (_id: string, authority: SendMessageAuthority['nativeWorkspaceAuthority']) =>
          authority?.signal === owner?.signal && authority?.isCurrent() === true,
        async cancelProcessing() { controls.push('stop') },
        async respondToPermission() { controls.push('approval'); return true },
      },
    } as unknown as HandlerDeps)
    const send = handlers.get(RPC_CHANNELS.sessions.SEND_MESSAGE)!
    const cancel = handlers.get(RPC_CHANNELS.sessions.CANCEL)!
    const approve = handlers.get(RPC_CHANNELS.sessions.RESPOND_TO_PERMISSION)!
    const remote = { ...ctx, authenticatedByCookie: true }
    await send(remote, 'session', 'hello', undefined, undefined, { nativeWorkspaceAuthority: ctx.workspaceAttachment })
    expect(owner).toBeUndefined()

    await send(ctx, 'session', 'hello')
    expect(owner).toMatchObject({ attachmentId: 'turn-owner', registrationEpoch: 'registration' })
    expect(owner?.isCurrent()).toBe(true)
    await expect(cancel(remote, 'session')).rejects.toThrow('owning desktop workspace')
    await expect(approve({ ...ctx, clientId: 'other' }, 'session', 'request', true, false)).rejects.toThrow('owning desktop workspace')
    expect(controls).toEqual([])
    await approve(ctx, 'session', 'request', true, false)
    await cancel(ctx, 'session')
    expect(controls).toEqual(['approval', 'stop'])
    controller.abort()
    expect(owner?.isCurrent()).toBe(false)
    await expect(cancel(ctx, 'session')).rejects.toThrow('owning desktop workspace')
  } finally { registration.mockRestore() }
})
