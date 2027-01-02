import { expect, test } from 'bun:test'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { WsRpcServer } from '@craft-agent/server-core/transport'
import { WsRpcClient, type TransportConnectionState } from '../client'
import { invokeAttachedNativeSetup } from '../native-setup-attachment'
import { PRIVACY_CHANNELS } from '../../shared/privacy-policy'
import { RendererTransportHost } from '../../main/renderer-transport/host'
import { RoutedClient } from '../routed-client'

test('direct account selection is forwarded only with a valid attachment and action', async () => {
  const calls: unknown[][] = []
  const client = { invokeInNativeSetupAttachment: async (...args: unknown[]) => { calls.push(args); return 'ok' } }
  const channel = RPC_CHANNELS.nativeAgent.SETUP
  await invokeAttachedNativeSetup(client, channel, ['muse', 'status', 'attachment', 'direct'])
  await invokeAttachedNativeSetup(client, channel, ['muse', 'poll', 'attachment', 'login-id', 'direct'])
  await invokeAttachedNativeSetup(client, channel, ['antigravity', 'submitLoginCode', 'attachment', 'login-id', 'code', 'direct'])
  expect(calls).toEqual([
    ['attachment', channel, 'muse', 'status', 'direct'],
    ['attachment', channel, 'muse', 'poll', 'login-id', 'direct'],
    ['attachment', channel, 'antigravity', 'submitLoginCode', 'login-id', 'code', 'direct'],
  ])
  await expect(invokeAttachedNativeSetup(client, channel, ['muse', 'status', '', 'direct'])).rejects.toBeDefined()
  await expect(invokeAttachedNativeSetup(client, channel, ['muse', 'update', 'attachment', 'direct'])).rejects.toBeDefined()
  await expect(invokeAttachedNativeSetup(client, channel, ['muse', 'status', 'attachment', 'other'])).rejects.toBeDefined()
})
const setupChannel = RPC_CHANNELS.nativeAgent.SETUP
const saveChannel = RPC_CHANNELS.llmConnections.SAVE
const switchChannel = RPC_CHANNELS.window.SWITCH_WORKSPACE
const stale = { code: 'STALE_WORKSPACE_ATTACHMENT' }
const connection = { providerType: 'muse', defaultModel: 'fixture' }
const loginId = '10000000-0000-4000-8000-000000000001'

async function waitAttachment(client: { getConnectionState(): TransportConnectionState }, previous?: string) {
  for (let i = 0; i < 200; i++) {
    const state = client.getConnectionState()
    if (state.nativeSetupAttachment && state.nativeSetupAttachment !== previous) return {
      attachment: state.nativeSetupAttachment, workspace: state.nativeSetupWorkspaceId, url: state.url,
    }
    await Bun.sleep(10)
  }
  throw new Error('Fixture never acquired a new workspace attachment')
}

async function startServer(serverId: string) {
  const server = new WsRpcServer({ host: '127.0.0.1', port: 0, requireAuth: false, serverId })
  await server.listen()
  return { server, url: `ws://127.0.0.1:${server.port}` }
}

test('a legacy handshake without a channel list still receives a client-generated workspace witness', async () => {
  const server = Bun.serve({
    port: 0,
    fetch(req, instance) { if (instance.upgrade(req)) return; return new Response(null, { status: 400 }) },
    websocket: {
      message(ws, message) {
        const frame = JSON.parse(String(message))
        if (frame.type === 'handshake') ws.send(JSON.stringify({ id: frame.id, type: 'handshake_ack', clientId: 'legacy-client' }))
        if (frame.type === 'request') ws.send(JSON.stringify({ id: frame.id, type: 'response', result: { node: 'legacy' } }))
      },
    },
  })
  const client = new WsRpcClient(`ws://127.0.0.1:${server.port}`, { workspaceId: 'workspace' })
  client.connect()
  try {
    const attached = await waitAttachment(client)
    expect(attached.workspace).toBe('workspace')
    expect(await invokeAttachedNativeSetup(client, RPC_CHANNELS.system.VERSIONS, [attached.attachment])).toEqual({ node: 'legacy' })
  } finally {
    client.destroy()
    server.stop(true)
  }
})

test('one socket fences native setup and save during a workspace change and reconnect', async () => {
  const { server, url } = await startServer('fixture')
  const client = new WsRpcClient(url, { workspaceId: 'before' })
  const switchReceived = Promise.withResolvers<void>()
  const releaseSwitch = Promise.withResolvers<void>()
  const pollReceived = Promise.withResolvers<void>()
  const releasePoll = Promise.withResolvers<void>()
  const received: unknown[] = []
  server.handle(switchChannel, async (ctx, workspaceId: string) => {
    server.updateClientWorkspace(ctx.clientId, workspaceId)
    switchReceived.resolve()
    await releaseSwitch.promise
    return { workspaceId }
  })
  server.handle(setupChannel, async (ctx, ...args) => {
    received.push([ctx.workspaceId, ...args])
    if (args[1] === 'poll') {
      pollReceived.resolve()
      await releasePoll.promise
    }
    return { state: 'pending' }
  })
  server.handle(saveChannel, (ctx, ...args) => {
    received.push([ctx.workspaceId, ...args])
    return { success: true }
  })
  client.connect()
  try {
    const first = await waitAttachment(client)
    expect(first.workspace).toBe('before')
    const pendingPoll = invokeAttachedNativeSetup(client, setupChannel, ['muse', 'poll', first.attachment, loginId]).catch(error => error)
    await pollReceived.promise
    const switching = client.invoke(switchChannel, 'after')
    await switchReceived.promise
    expect(client.getConnectionState().nativeSetupAttachment).toBeUndefined()
    await expect(invokeAttachedNativeSetup(client, setupChannel, ['muse', 'cancel', first.attachment, loginId])).rejects.toMatchObject(stale)
    await expect(invokeAttachedNativeSetup(client, saveChannel, [connection, first.attachment])).rejects.toMatchObject(stale)
    releaseSwitch.resolve()
    await switching
    const second = await waitAttachment(client, first.attachment)
    expect(second.workspace).toBe('after')
    releasePoll.resolve()
    expect(await pendingPoll).toMatchObject(stale)
    await expect(invokeAttachedNativeSetup(client, setupChannel, ['muse', 'poll', first.attachment, loginId])).rejects.toMatchObject(stale)
    await expect(invokeAttachedNativeSetup(client, setupChannel,
      ['antigravity', 'submitLoginCode', first.attachment, loginId, 'synthetic-code'])).rejects.toMatchObject(stale)
    await invokeAttachedNativeSetup(client, setupChannel, ['antigravity', 'submitLoginCode', second.attachment, loginId, 'synthetic-code'])
    await expect(invokeAttachedNativeSetup(client, saveChannel, [connection, second.attachment])).resolves.toEqual({ success: true })

    client.reconnectNow()
    await expect(invokeAttachedNativeSetup(client, setupChannel, ['muse', 'cancel', second.attachment, loginId])).rejects.toMatchObject(stale)
    const reconnected = await waitAttachment(client, second.attachment)
    expect(reconnected.url).toBe(second.url)
    expect(reconnected.workspace).toBe('after')
    await expect(invokeAttachedNativeSetup(client, saveChannel, [connection, second.attachment])).rejects.toMatchObject(stale)
    await invokeAttachedNativeSetup(client, setupChannel, ['muse', 'status', reconnected.attachment])
    expect(received).toEqual([
      ['before', 'muse', 'poll', loginId],
      ['after', 'antigravity', 'submitLoginCode', loginId, 'synthetic-code'],
      ['after', connection],
      ['after', 'muse', 'status'],
    ])
  } finally {
    releasePoll.resolve()
    releaseSwitch.resolve()
    client.destroy()
    await server.close()
  }
})

test('desktop routing never forwards stale native setup or save to a replacement host or a reselected host', async () => {
  const local = await startServer('desktop')
  const remote = await startServer('workspace')
  const localClient = new WsRpcClient(local.url, { workspaceId: 'local' })
  const routed = new RoutedClient(localClient, localClient)
  const host = new RendererTransportHost({
    webContents: { id: 1, isDestroyed: () => false, send() {}, on() {}, once() {}, removeListener() {} },
    handle: { client: routed, isClientOnly: false, onAvailabilityMayChange: () => () => {}, destroy: () => routed.destroy() },
    openExternal: async () => {},
    vcredist: () => ({ missing: false }),
    log: { info() {}, warn() {}, error() {} },
  })
  const staleReply = { ok: false, error: stale }
  const received: unknown[] = []
  for (const [name, endpoint] of [['local', local], ['remote', remote]] as const) {
    endpoint.server.handle(setupChannel, (ctx, ...args) => { received.push([name, ctx.workspaceId, ...args]) })
    endpoint.server.handle(saveChannel, (ctx, ...args) => { received.push([name, ctx.workspaceId, ...args]) })
    endpoint.server.handle(RPC_CHANNELS.system.VERSIONS, (_ctx, ...args) => ({ host: name, args }))
    endpoint.server.handle(PRIVACY_CHANNELS.get, (ctx, workspaceId) => ({ host: name, attached: ctx.workspaceId, workspaceId }))
    endpoint.server.handle(RPC_CHANNELS.sessions.CREATE, (ctx, workspaceId, options) => ({ host: name, attached: ctx.workspaceId, workspaceId, options }))
  }
  local.server.handle(switchChannel, (ctx, workspaceId: string) => {
    local.server.updateClientWorkspace(ctx.clientId, workspaceId)
    return {
      workspaceId,
      remoteServer: workspaceId === 'mirror' ? { url: remote.url, token: 'fixture', remoteWorkspaceId: 'server-workspace' } : null,
    }
  })
  routed.setClientFactory(config => new WsRpcClient(config.url, { workspaceId: config.remoteWorkspaceId }))
  localClient.connect()
  try {
    const initial = await waitAttachment(routed)
    await routed.invoke(switchChannel, 'mirror')
    const mirror = await waitAttachment(routed, initial.attachment)
    expect(mirror.workspace).toBe('mirror')
    // The original API remains local; the attachment-bearing alias reaches the workspace host.
    await expect(host.invoke(RPC_CHANNELS.system.VERSIONS, [])).resolves.toEqual({ ok: true, value: { host: 'local', args: [] } })
    await expect(host.invoke(RPC_CHANNELS.system.VERSIONS, [mirror.attachment])).resolves.toEqual({ ok: true, value: { host: 'remote', args: [] } })
    await expect(host.invoke(PRIVACY_CHANNELS.get, [mirror.attachment, 'mirror'])).resolves.toEqual({ ok: true, value: { host: 'remote', attached: 'server-workspace', workspaceId: 'server-workspace' } })
    await expect(host.invoke(PRIVACY_CHANNELS.get, [mirror.attachment, 'another-workspace'])).resolves.toMatchObject(staleReply)
    await expect(host.invoke(PRIVACY_CHANNELS.get, [initial.attachment, 'mirror'])).resolves.toMatchObject(staleReply)
    await expect(host.invoke(RPC_CHANNELS.sessions.CREATE, [mirror.attachment, 'mirror', { isPrivate: true, privacyMode: 'standard' }])).resolves.toEqual({ ok: true, value: { host: 'remote', attached: 'server-workspace', workspaceId: 'server-workspace', options: { isPrivate: true, privacyMode: 'standard' } } })
    await expect(host.invoke(RPC_CHANNELS.sessions.CREATE, [initial.attachment, 'mirror', { isPrivate: true }])).resolves.toMatchObject(staleReply)
    await expect(host.invoke(RPC_CHANNELS.system.VERSIONS, [initial.attachment])).resolves.toMatchObject(staleReply)
    await expect(host.invoke(setupChannel, ['muse', 'poll', initial.attachment, loginId])).resolves.toMatchObject(staleReply)
    await expect(host.invoke(setupChannel, ['muse', 'cancel', initial.attachment, loginId])).resolves.toMatchObject(staleReply)
    await expect(host.invoke(saveChannel, [connection, initial.attachment])).resolves.toMatchObject(staleReply)
    await expect(host.invoke(setupChannel, ['muse', 'status'])).resolves.toMatchObject(staleReply)
    await expect(host.invoke(saveChannel, [connection])).resolves.toMatchObject(staleReply)
    await host.invoke(setupChannel, ['muse', 'status', mirror.attachment])
    await host.invoke(saveChannel, [connection, mirror.attachment])

    await routed.invoke(switchChannel, 'local')
    const localAgain = await waitAttachment(routed, mirror.attachment)
    expect(localAgain.attachment).not.toBe(initial.attachment)
    await expect(host.invoke(RPC_CHANNELS.system.VERSIONS, [mirror.attachment])).resolves.toMatchObject(staleReply)
    await expect(host.invoke(setupChannel, ['muse', 'cancel', mirror.attachment, loginId])).resolves.toMatchObject(staleReply)
    await expect(host.invoke(setupChannel, ['muse', 'poll', initial.attachment, loginId])).resolves.toMatchObject(staleReply)
    await host.invoke(setupChannel, ['muse', 'status', localAgain.attachment])
    expect(received).toEqual([
      ['remote', 'server-workspace', 'muse', 'status'],
      ['remote', 'server-workspace', connection],
      ['local', 'local', 'muse', 'status'],
    ])
  } finally {
    await host.dispose()
    await Promise.all([local.server.close(), remote.server.close()])
  }
})
