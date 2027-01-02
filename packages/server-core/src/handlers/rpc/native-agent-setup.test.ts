import { describe, expect, it, mock, spyOn } from 'bun:test'
import { resolve } from 'node:path'
import * as config from '@craft-agent/shared/config'
import * as native from '@craft-agent/shared/agent/native'
import * as connectionDomain from '@craft-agent/server-core/domain'
import * as modelFetchers from '@craft-agent/server-core/model-fetchers'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import type { HandlerFn, RequestContext, RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { registerLlmConnectionsHandlers, selectWindowsSetupLane } from './llm-connections'
import { createNativeSetupHandler } from './native-agent-setup'
import { bindLocalNativeWorkspace } from '../../domain/native-workspace-authority'

const loginId = '10000000-0000-4000-8000-000000000001'

describe('native setup request boundary', () => {
  it('refuses unavailable direct setup without trying isolated and discards revoked results', async () => {
    let current = true
    const available = mock(async () => false)
    const run = mock(async (lane: 'direct' | 'isolated') => lane)
    const refuse = 'unsupported'
    expect(await selectWindowsSetupLane('direct', () => current, available, run, refuse)).toBe(refuse)
    expect(run).not.toHaveBeenCalled()
    expect(await selectWindowsSetupLane('isolated', () => current, available, run, refuse)).toBe('isolated')
    expect(available).toHaveBeenCalledTimes(1)
    available.mockResolvedValue(true)
    expect(await selectWindowsSetupLane('direct', () => current, available, run, refuse)).toBe('direct')
    const pending = Promise.withResolvers<string>()
    const started = Promise.withResolvers<void>()
    const operation = selectWindowsSetupLane('direct', () => current, available, async () => {
      started.resolve()
      return pending.promise
    }, refuse)
    await started.promise
    current = false
    pending.resolve('sensitive result')
    expect(await operation).toBe(refuse)
  })
  it('passes only an explicit execution choice and preserves it for login controls', async () => {
    const setup = mock(async (..._args: unknown[]) => ({ state: 'pending' as const }))
    const handler = createNativeSetupHandler({ workspaceExists: () => true, canLogin: () => true, setup })
    const ctx = { clientId: 'client', workspaceId: 'ws', webContentsId: null }
    await handler(ctx, 'muse', 'status', 'direct')
    expect(setup).toHaveBeenLastCalledWith('muse', 'status', { clientId: 'client', workspaceId: 'ws' }, undefined, ctx, 'direct')
    await handler(ctx, 'muse', 'poll', loginId, 'direct')
    expect(setup).toHaveBeenLastCalledWith('muse', 'poll', { clientId: 'client', workspaceId: 'ws' },
      { loginMode: undefined, loginId, authorizationCode: undefined }, ctx, 'direct')
    await handler(ctx, 'muse', 'status', 'isolated')
    expect(setup).toHaveBeenLastCalledWith('muse', 'status', { clientId: 'client', workspaceId: 'ws' }, undefined, ctx, 'isolated')
    await expect(handler(ctx, 'muse', 'status', 'other')).rejects.toThrow('Invalid native setup request')
    await expect(handler(ctx, 'muse', 'install', 'direct')).rejects.toThrow('Invalid native setup request')
  })
  it('derives the owner from the attached client and workspace', async () => {
    const setup = mock(async (..._args: unknown[]) => ({ state: 'pending' as const }))
    const handler = createNativeSetupHandler({ workspaceExists: id => id === 'ws', canLogin: () => true, setup })
    const ctx = { clientId: 'client', workspaceId: 'ws', webContentsId: null }
    expect(await handler(ctx, 'muse', 'login')).toEqual({ state: 'pending' })
    expect(setup).toHaveBeenCalledWith('muse', 'login', { clientId: 'client', workspaceId: 'ws' },
      { loginMode: 'device', loginId: undefined, authorizationCode: undefined }, ctx)
  })

  it('binds native workspace authority to a genuine local connection and its registration', () => {
    const revocation = new AbortController()
    const ctx: RequestContext = { clientId: 'window-client', workspaceId: 'ws', webContentsId: 12,
      workspaceAttachment: { id: 'authenticated-attachment', signal: revocation.signal } }
    const workspaceRoot = resolve('fixture-workspace')
    let registration = { rootPath: workspaceRoot, epoch: 'registration-1' }
    let active = true
    const ownsLocal = (request: RequestContext) => active && !request.authenticatedByCookie &&
      request.clientId === 'window-client' && request.webContentsId === 12
    const read = (id: string) => id === 'ws' ? registration : undefined
    expect(bindLocalNativeWorkspace({ ...ctx, workspaceAttachment: undefined }, ownsLocal, read)).toBeUndefined()
    expect(bindLocalNativeWorkspace({ ...ctx, clientId: 'claimed-window' }, ownsLocal, read)).toBeUndefined()
    expect(bindLocalNativeWorkspace({ ...ctx, authenticatedByCookie: true }, ownsLocal, read)).toBeUndefined()
    expect(bindLocalNativeWorkspace(ctx, ownsLocal, () => { throw new Error('unavailable') })).toBeUndefined()
    const scope = bindLocalNativeWorkspace(ctx, ownsLocal, read)!
    expect(scope).toMatchObject({ workspaceId: 'ws', workspaceRoot, attachmentId: 'authenticated-attachment' })
    expect(scope.isCurrent()).toBe(true)
    registration = { ...registration, epoch: 'registration-2' }
    expect(scope.isCurrent()).toBe(false)
    const replacement = bindLocalNativeWorkspace(ctx, ownsLocal, read)!
    active = false
    expect(replacement.isCurrent()).toBe(false)
    active = true
    revocation.abort()
    expect(replacement.isCurrent()).toBe(false)
  })

  it('rejects missing workspaces, invalid actions, and extra caller-supplied arguments', async () => {
    const setup = mock(async () => ({ state: 'error' as const }))
    const handler = createNativeSetupHandler({ workspaceExists: id => id === 'ws', setup })
    const ctx = { clientId: 'client', workspaceId: 'ws', webContentsId: null }
    await expect(handler({ ...ctx, workspaceId: null }, 'muse', 'status')).rejects.toThrow()
    await expect(handler({ ...ctx, workspaceId: 'unknown' }, 'muse', 'status')).rejects.toThrow()
    await expect(handler(ctx, 'muse', 'logout')).rejects.toThrow()
    await expect(handler(ctx, 'muse', 'disconnect')).rejects.toThrow()
    await expect(handler(ctx, 'other', 'status')).rejects.toThrow()
    await expect(handler(ctx, 'muse', 'login', { clientId: 'other' })).rejects.toThrow()
    await expect(handler(ctx, 'muse', 'poll')).rejects.toThrow()
    await expect(handler(ctx, 'muse', 'cancel', 'invalid-id')).rejects.toThrow()
    await expect(handler(ctx, 'muse', 'install', { url: 'https://example.org' })).rejects.toThrow()
    await expect(handler(ctx, 'muse', 'install')).resolves.toEqual({ state: 'unsupported' })
    expect(setup).not.toHaveBeenCalled()
  })

  it('returns only a Meta device challenge from the verified HTTPS origin', async () => {
    const ctx = { clientId: 'client', workspaceId: 'ws', webContentsId: null }
    const challenge = { state: 'pending' as const, url: 'https://auth.meta.com/oauth/device/example', code: 'ABCD', loginId }
    const setup = mock(async (_provider: native.NativeProvider, action: string) =>
      action === 'cancel' ? { state: 'cancelled' as const } : challenge)
    const handler = createNativeSetupHandler({ workspaceExists: () => true, setup })
    expect(await handler(ctx, 'muse', 'poll', loginId)).toEqual(challenge)
    expect(await handler(ctx, 'antigravity', 'poll', loginId)).toEqual({ state: 'signed-out', terminalLogin: true })
    expect(setup).toHaveBeenCalledWith('antigravity', 'cancel', { clientId: 'client', workspaceId: 'ws' }, { loginId }, ctx)
    for (const url of ['http://auth.meta.com', 'https://auth.meta.com.example.org', 'https://user@auth.meta.com', 'https://auth.meta.com:8443']) {
      challenge.url = url
      expect(await handler(ctx, 'muse', 'poll', loginId)).toEqual({ state: 'signed-out', terminalLogin: true })
    }
  })

  it('accepts a remote Google challenge and code only on the authorized transport', async () => {
    const ctx = { clientId: 'requester', workspaceId: 'authorized', webContentsId: null, tlsOrLoopback: true }
    const params = new URLSearchParams({
      client_id: 'fixture.apps.googleusercontent.com', redirect_uri: 'https://antigravity.google/oauth-callback',
      response_type: 'code', code_challenge_method: 'S256', code_challenge: 'a'.repeat(43), state: 'synthetic-state',
    })
    const url = 'https://accounts.google.com/o/oauth2/auth?' + params
    const setup = mock(async (..._args: unknown[]) => ({
      state: 'pending' as const, remoteLogin: 'authorization-code' as const, awaitingCode: true, url, loginId,
    }))
    const handler = createNativeSetupHandler({
      workspaceExists: () => true,
      setup,
      remoteAntigravity: (request, owner) => request.tlsOrLoopback === true && owner.workspaceId === 'authorized',
    })
    await expect(handler(ctx, 'antigravity', 'login')).resolves.toMatchObject({ url, awaitingCode: true })
    setup.mockClear()
    await expect(handler({ ...ctx, tlsOrLoopback: false }, 'antigravity', 'submitLoginCode', loginId, 'synthetic-code'))
      .resolves.toEqual({ state: 'unsupported' })
    await expect(handler({ ...ctx, workspaceId: 'other' }, 'antigravity', 'submitLoginCode', loginId, 'synthetic-code'))
      .resolves.toEqual({ state: 'unsupported' })
    await expect(handler(ctx, 'muse', 'submitLoginCode', loginId, 'synthetic-code')).rejects.toThrow('Invalid native setup request')
    await expect(handler(ctx, 'antigravity', 'submitLoginCode', loginId, 'synthetic\ncode')).rejects.toThrow('Invalid native setup request')
    expect(setup).not.toHaveBeenCalled()
    await handler(ctx, 'antigravity', 'submitLoginCode', loginId, 'synthetic-code')
    expect(setup).toHaveBeenCalledWith('antigravity', 'submitLoginCode', { clientId: 'requester', workspaceId: 'authorized' },
      { loginMode: 'remote-antigravity', loginId, authorizationCode: 'synthetic-code' }, ctx)
  })

  it('requires a trusted local connection or the designated headless workspace for runtime mutation', async () => {
    const handlers = new Map<string, HandlerFn>()
    const server: RpcServer = {
      handle(channel, handler) { handlers.set(channel, handler) },
      push() {},
      async invokeClient() { return undefined },
      hasClientCapability() { return false },
      findClientsWithCapability() { return [] },
    }
    const workspace = spyOn(config, 'getWorkspaceByNameOrId').mockImplementation(id => ({ id } as config.Workspace))
    const runtime = spyOn(native, 'nativeSetupRuntime').mockReturnValue({
      kind: 'missing', canInstall: false, canUpdate: false,
    })
    const managementWorkspace = process.env.CRAFT_NATIVE_AGENT_MANAGEMENT_WORKSPACE
    process.env.CRAFT_NATIVE_AGENT_MANAGEMENT_WORKSPACE = 'remote-management'
    try {
      registerLlmConnectionsHandlers(server, {
        sessionManager: {},
        platform: {},
        ownsLocalNativeSetupConnection: (window: number, client: string, workspaceId: string) =>
          window === 12 && client === 'renderer' && workspaceId === 'local',
      } as unknown as HandlerDeps)
      const setup = handlers.get(RPC_CHANNELS.nativeAgent.SETUP)!
      const actualRenderer = { clientId: 'renderer', workspaceId: 'local', webContentsId: 12 }
      await setup({ ...actualRenderer, clientId: 'spoofed' }, 'muse', 'install')
      expect(runtime).toHaveBeenLastCalledWith('muse', 'install', '["spoofed","local"]', false)
      await setup({ ...actualRenderer, authenticatedByCookie: true }, 'muse', 'install')
      expect(runtime).toHaveBeenLastCalledWith('muse', 'install', '["renderer","local"]', false)
      await setup(actualRenderer, 'muse', 'install')
      expect(runtime).toHaveBeenLastCalledWith('muse', 'install', '["renderer","local"]', true)
      await setup({ clientId: 'browser', workspaceId: 'remote-management', webContentsId: null, authenticatedByCookie: true }, 'muse', 'update')
      expect(runtime).toHaveBeenLastCalledWith('muse', 'update', '["browser","remote-management"]', true)
    } finally {
      if (managementWorkspace === undefined) delete process.env.CRAFT_NATIVE_AGENT_MANAGEMENT_WORKSPACE
      else process.env.CRAFT_NATIVE_AGENT_MANAGEMENT_WORKSPACE = managementWorkspace
      runtime.mockRestore()
      workspace.mockRestore()
    }
  })

  it.each(['antigravity', 'muse'] as const)('%s status, list, save and test use the same account probe', async provider => {
    const ctx: RequestContext = { clientId: 'client', workspaceId: 'ws', webContentsId: null }
    const draft: config.LlmConnection = {
      slug: provider, name: 'Fixture', providerType: provider, authType: 'none',
      models: ['verified-model'], defaultModel: 'verified-model', createdAt: 1,
    }
    const handlers = new Map<string, HandlerFn>()
    const server: RpcServer = {
      handle(channel, handler) { handlers.set(channel, handler) },
      push() {},
      async invokeClient() { return undefined },
      hasClientCapability() { return false },
      findClientsWithCapability() { return [] },
    }
    const deps = {
      sessionManager: { refreshConnectionRuntime: async () => {} },
      platform: {},
    } as unknown as HandlerDeps
    const readConnection = spyOn(config, 'getLlmConnection').mockReturnValue(null)
    const spies = [
      spyOn(config, 'getWorkspaceByNameOrId').mockReturnValue({ id: 'ws' } as config.Workspace),
      spyOn(config, 'getDefaultLlmConnection').mockReturnValue('other'),
      spyOn(config, 'getLlmConnections').mockReturnValue([draft]),
      readConnection,
    ]
    const save = spyOn(config, 'addLlmConnection').mockReturnValue(true)
    const setup = spyOn(native, 'nativeSetup').mockResolvedValue({ state: 'signed-out' })
    try {
      registerLlmConnectionsHandlers(server, deps)
      await expect(handlers.get(RPC_CHANNELS.nativeAgent.SETUP)!(ctx, provider, 'status'))
        .resolves.toMatchObject({ state: 'signed-out', runtime: { canInstall: false, canUpdate: false } })
      expect(setup).toHaveBeenCalledWith(provider, 'status', JSON.stringify(['client', 'ws']))
      await expect(handlers.get(RPC_CHANNELS.llmConnections.LIST_WITH_STATUS)!(ctx))
        .resolves.toMatchObject([{ isAuthenticated: false }])
      expect(setup).toHaveBeenLastCalledWith(provider, 'status', 'connection-list')
      const saveConnection = handlers.get(RPC_CHANNELS.llmConnections.SAVE)!
      await expect(saveConnection(ctx, draft)).resolves.toMatchObject({ success: false })
      setup.mockResolvedValue({ state: 'connected', models: [{ id: 'verified-model', name: 'Verified' }] })
      await expect(saveConnection(ctx, { ...draft, defaultModel: 'unknown' })).resolves.toMatchObject({ success: false })
      await expect(saveConnection(ctx, { ...draft, baseUrl: 'https://example.org' })).resolves.toMatchObject({ success: false })
      expect(save).not.toHaveBeenCalled()
      await expect(saveConnection(ctx, draft)).resolves.toEqual({ success: true })
      expect(save).toHaveBeenCalledWith(draft)
      readConnection.mockReturnValue(draft)
      await expect(handlers.get(RPC_CHANNELS.llmConnections.TEST)!(ctx, draft.slug)).resolves.toEqual({ success: true })
      expect(setup).toHaveBeenLastCalledWith(provider, 'status', JSON.stringify(['client', 'ws']))
      await expect(handlers.get(RPC_CHANNELS.llmConnections.DELETE)!({ ...ctx, workspaceId: null }, draft.slug))
        .resolves.toEqual({ success: false, error: 'An attached workspace is required.' })
    } finally {
      setup.mockRestore()
      save.mockRestore()
      for (const spy of spies) spy.mockRestore()
    }
  })

  it('requires management authority to remove a native connection and scopes cleanup to its slug', async () => {
    const handlers = new Map<string, HandlerFn>()
    const server: RpcServer = {
      handle(channel, handler) { handlers.set(channel, handler) },
      push() {},
      async invokeClient() { return undefined },
      hasClientCapability() { return false },
      findClientsWithCapability() { return [] },
    }
    const connections = new Map<string, config.LlmConnection>(['one', 'two'].map(slug => [slug, {
      slug, name: slug, providerType: 'muse', authType: 'none', createdAt: 1,
    }]))
    const stop = mock((_slug: string) => {})
    const cleanup = spyOn(connectionDomain, 'deleteConnectionCredentials').mockResolvedValue(undefined)
    const spies = [
      cleanup,
      spyOn(config, 'getWorkspaceByNameOrId').mockImplementation(id => ({ id } as config.Workspace)),
      spyOn(config, 'getLlmConnection').mockImplementation(slug => connections.get(slug) ?? null),
      spyOn(config, 'getDefaultLlmConnection').mockReturnValue('two'),
      spyOn(config, 'deleteLlmConnection').mockImplementation(slug => connections.delete(slug)),
      spyOn(modelFetchers, 'getModelRefreshService').mockReturnValue({ stopConnection: stop } as unknown as ReturnType<typeof modelFetchers.getModelRefreshService>),
    ]
    try {
      registerLlmConnectionsHandlers(server, {
        sessionManager: {},
        platform: {},
        ownsLocalNativeSetupConnection: (window: number, client: string, workspace: string) =>
          window === 11 && client === 'desktop' && workspace === 'managed',
      } as unknown as HandlerDeps)
      const remove = handlers.get(RPC_CHANNELS.llmConnections.DELETE)!
      const local = { clientId: 'desktop', workspaceId: 'managed', webContentsId: 11 }
      const remote = { clientId: 'remote', workspaceId: 'elsewhere', webContentsId: null }
      await expect(remove(remote, 'two')).resolves.toMatchObject({ success: false })
      expect([...connections.keys()]).toEqual(['one', 'two'])
      await expect(remove(local, 'one')).resolves.toEqual({ success: true })
      expect([...connections.keys()]).toEqual(['two'])
      expect(stop.mock.calls).toEqual([['one']])
      expect(cleanup).toHaveBeenCalledTimes(1)
      expect(cleanup.mock.calls[0]?.[1].slug).toBe('one')
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
  })
})
