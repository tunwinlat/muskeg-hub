import { expect, mock, spyOn, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as config from '@craft-agent/shared/config'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import type { RequestContext, HandlerFn, RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'

const root = mkdtempSync(join(tmpdir(), 'native-connection-removal-'))
const processModule = new URL('process.ts', import.meta.resolve('@craft-agent/shared/agent/native')).href
const actual = await import(processModule)
const fixture = `
const fs = require('node:fs')
const paths = JSON.parse(process.argv[2])
function send(value) { console.log(JSON.stringify({jsonrpc:'2.0',...value})) }
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const request = JSON.parse(line)
  const {id, method} = request
  if (!id) return
  let result = {}
  if (method === 'initialize') result = {experimentalApi:true}
  if (method === 'account/read') result = {credentialRequired:true,state:fs.existsSync(paths.signedIn)?'accountLogin':'loggedOut'}
  if (method === 'account/loginStart') result = {verificationUrl:'https://auth.meta.com/device',userCode:'FIXTURE'}
  if (method === 'account/loginCancel') result = {cancelled:true}
  if (method === 'session/start') result = {session:{sessionId:'s',modelId:'mock',workspaceRoot:process.cwd(),activeTurnId:null}}
  if (method === 'session/setApprovalMode') result = {status:'accepted',applyOutcome:'completed',effectiveMode:{mode:'denyUnmatched'}}
  if (method === 'turn/start') {
    result = {turnId:'t',disposition:'started'}
    fs.writeFileSync(paths.ready,'')
    const timer = setInterval(() => {
      if (!fs.existsSync(paths.finish)) return
      clearInterval(timer)
      send({method:'turn/completed',params:{sessionId:'s',turnId:'t',terminal:'completed'}})
    }, 10)
  }
  if (method === 'turn/interrupt') fs.writeFileSync(paths.interrupted,'')
  send({id,result})
})
`
const fixturePath = join(root, 'fixture.cjs')
writeFileSync(fixturePath, fixture)
let paths: Record<string, string>
let children = 0
function startFixture(_provider: string, cwd = mkdtempSync(join(root, 'setup-'))) {
  const child = spawn(process.execPath, [fixturePath, JSON.stringify(paths)], {
    cwd, env: { PATH: '/usr/bin:/bin', HOME: root }, stdio: 'pipe',
  })
  children++
  child.once('close', () => { children-- })
  return { child, cwd }
}
mock.module(processModule, () => ({
  ...actual, supportsIsolation: () => true, startConfinedSetup: (provider: string) => startFixture(provider),
  startNative: startFixture,
}))
const { nativeTurn } = await import('@craft-agent/shared/agent/native')
const { registerLlmConnectionsHandlers } = await import('./llm-connections')
const domain = await import('@craft-agent/server-core/domain')
const modelFetchers = await import('@craft-agent/server-core/model-fetchers')

const clientA = { clientId: 'desktop-a', workspaceId: 'workspace-a', webContentsId: 11 }
const clientB = { clientId: 'desktop-b', workspaceId: 'workspace-b', webContentsId: 22 }
const authorizedClients = new Map([clientA, clientB].map(ctx => [ctx.clientId, ctx]))

async function waitFor(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 4000
  while (Date.now() < deadline) {
    if (await check()) return
    await Bun.sleep(10)
  }
  throw new Error('Synthetic provider did not reach the expected state')
}

test('removing one of two same-provider connections preserves another workspace’s login, results and turn', async () => {
  paths = Object.fromEntries(['signedIn', 'ready', 'finish', 'interrupted'].map(name => [name, join(root, name)]))
  const cwd = join(root, 'workspace-b')
  mkdirSync(cwd)
  const connections = new Map<string, config.LlmConnection>(['first', 'retained'].map(slug => [slug, {
    slug, name: slug, providerType: 'muse', authType: 'none', createdAt: 1,
  }]))
  const first = connections.get('first')!
  const handlers = new Map<string, HandlerFn>()
  const server: RpcServer = {
    handle(channel, handler) { handlers.set(channel, handler) },
    push() {},
    async invokeClient() { return undefined },
    hasClientCapability() { return false },
    findClientsWithCapability() { return [] },
  }
  const spies = [
    spyOn(config, 'getWorkspaceByNameOrId').mockImplementation(id => ({ id } as config.Workspace)),
    spyOn(config, 'getLlmConnection').mockImplementation(slug => connections.get(slug) ?? null),
    spyOn(config, 'getDefaultLlmConnection').mockReturnValue('retained'),
    spyOn(config, 'deleteLlmConnection').mockImplementation(slug => connections.delete(slug)),
    // Drive the RPC and native service while keeping the vault and refresh state untouched.
    spyOn(domain, 'deleteConnectionCredentials').mockResolvedValue(undefined),
    spyOn(modelFetchers, 'getModelRefreshService').mockReturnValue({ stopConnection() {} } as unknown as ReturnType<typeof modelFetchers.getModelRefreshService>),
  ]
  const controller = new AbortController()
  let runningTurn: Promise<void> | undefined
  let currentLogin: string | undefined
  const setup = (ctx: RequestContext, ...args: string[]) => handlers.get(RPC_CHANNELS.nativeAgent.SETUP)!(ctx, 'muse', ...args)
  const remove = () => handlers.get(RPC_CHANNELS.llmConnections.DELETE)!(clientA, 'first')
  try {
    registerLlmConnectionsHandlers(server, {
      sessionManager: {}, platform: {},
      ownsLocalNativeSetupConnection: (window: number, client: string, workspace: string) => {
        const ctx = authorizedClients.get(client)
        return ctx?.webContentsId === window && ctx.workspaceId === workspace
      },
    } as unknown as HandlerDeps)
    const oldLogin = (await setup(clientB, 'login')).loginId
    await waitFor(async () => (await setup(clientB, 'poll', oldLogin)).code === 'FIXTURE')
    await setup(clientB, 'cancel', oldLogin)
    await waitFor(() => children === 0)
    currentLogin = (await setup(clientB, 'login')).loginId
    expect(currentLogin).toBeTruthy()
    await waitFor(async () => (await setup(clientB, 'poll', currentLogin!)).code === 'FIXTURE')

    expect(await remove()).toEqual({ success: true })
    expect([...connections.keys()]).toEqual(['retained'])
    expect(await setup(clientB, 'poll', oldLogin)).toMatchObject({ state: 'cancelled', loginId: oldLogin })
    expect(await setup(clientB, 'poll', currentLogin!)).toMatchObject({ state: 'pending', code: 'FIXTURE' })
    expect(await setup(clientA, 'poll', oldLogin)).toEqual({ state: 'expired' })
    await setup(clientB, 'cancel', currentLogin!)
    await waitFor(() => children === 0)

    connections.set('first', first)
    writeFileSync(paths.signedIn!, 'synthetic')
    runningTurn = nativeTurn('muse', {
      cwd, model: 'mock', prompt: 'fixture', permissionMode: 'allow-all',
      signal: controller.signal, onSession() {}, onEvent() {}, approve: async () => false,
    })
    void runningTurn.catch(() => {})
    await waitFor(() => existsSync(paths.ready!))
    expect(await remove()).toEqual({ success: true })
    expect(connections.has('retained')).toBe(true)
    writeFileSync(paths.finish!, '')
    await runningTurn
    expect(existsSync(paths.interrupted!)).toBe(false)
    expect(await setup(clientB, 'poll', oldLogin)).toMatchObject({ state: 'cancelled', loginId: oldLogin })
  } finally {
    if (currentLogin) await setup(clientB, 'cancel', currentLogin)
    controller.abort()
    await runningTurn?.catch(() => {})
    await waitFor(() => children === 0)
    for (const spy of spies) spy.mockRestore()
  }
}, 15_000)
