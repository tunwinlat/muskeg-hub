import { afterAll, expect, mock, spyOn, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Workspace } from '@craft-agent/shared/config'
import type { HandlerFn, RequestContext, RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'

// Windows policy is exercised on Linux with real registered handlers, native service,
// and stdio children. Host qualification and the executable are synthetic test inputs.
const originalPlatform = process.platform
const root = realpathSync(mkdtempSync(join(tmpdir(), 'desktop-setup-integration-')))
const fixture = resolve(import.meta.dir, '../../../../shared/src/agent/backend/native/fixtures/synthetic-status.mjs')
let childCount = 0
let launches = 0
let waiting = 0
let directAvailable = true
let approvalCurrent = true
const approvalId = '10000000-0000-4000-8000-000000000001'
const approvalIdentity = `muse:${approvalId}`
const syntheticApproval = Object.freeze({ executable: 'C:\\fixture\\muse.exe', digest: 'a'.repeat(64), approvalId })
const children = new Set<ReturnType<typeof spawn>>()
const startChild = () => {
  const child = spawn(process.execPath, [fixture, 'msp', 'delayed-login'], { cwd: root, env: {}, stdio: 'pipe' })
  launches++; childCount++; children.add(child)
  child.stderr!.on('data', data => { if (data.toString().includes('waiting\n')) waiting++ })
  child.once('close', () => { childCount--; children.delete(child) })
  return child
}
class UnsupportedHost extends Error {}
class MissingRuntime extends Error {}
Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
mock.module('@craft-agent/shared/agent/windows-direct', () => ({
  windowsDirectProviderReport: async () => ({ availability: directAvailable ? 'limited' : 'unsupported',
    ...(directAvailable ? { providerIdentity: approvalIdentity } : {}) }),
  prepareWindowsDirectRuntime: async (_grant: unknown, _provider: unknown, _operation: unknown, _cwd: unknown, signal: AbortSignal) => ({
    cwd: root, runtimeIdentity: 'synthetic', env: {}, isCurrent: () => !signal.aborted,
    dispose: async () => {},
    command: () => { launches++; return { executable: process.execPath, args: [fixture, 'msp', 'delayed-login'] } },
  }),
}))
const { childProtocolConnection } = await import('../../../../shared/src/agent/backend/native/transport.ts')
mock.module('../../../../shared/src/agent/backend/native/setup-host.ts', () => ({
  windowsNativeCapability: () => ({
    permits: () => true,
    authorize: (provider: string, kind: string, authority: any, _privateFolders: unknown, requestedCwd: string) => ({ provider, kind,
      workspaceId: authority.workspaceId, attachmentId: authority.attachmentId, policyGeneration: authority.policyGeneration,
      profileId: 'synthetic', operationId: 'synthetic', hostSessionId: 'synthetic', requestedCwd, cwd: root }),
    async launch(binding: any) {
      const child = startChild()
      const closed = new Promise<void>(done => child.once('close', () => done()))
      return { binding, protocol: childProtocolConnection(child), revoke() { child.kill() },
        async retire() { child.stdin!.end(); await closed; return { ...binding, kindOfRetirement: 'Drained' } } }
    },
  }),
  UnsupportedHost, MissingRuntime, supportsIsolation: () => false, supportsManagedIsolation: () => false,
  remoteAntigravityRuntime: () => undefined, nativeArtifact: () => undefined, nativePayloadFetch: undefined,
  findExternalRuntime: () => { throw new MissingRuntime() }, retire: () => {}, startNative: () => {},
  startConfinedSetup: () => {}, startManagedProbe: () => {}, startRemoteAntigravityLogin: () => {}, probeManagedNative: () => {},
}))

const config = await import('@craft-agent/shared/config')
const storage = await import('@craft-agent/shared/config/storage')
const trust = await import('@craft-agent/shared/agent/windows-direct-trust')
const { RPC_CHANNELS } = await import('@craft-agent/shared/protocol')
const { registerLlmConnectionsHandlers } = await import('./llm-connections')
const { nativeAccountRevision } = await import('../../domain/native-account-revision')

const waitFor = async (predicate: () => boolean) => {
  const deadline = Date.now() + 5000
  while (!predicate()) { if (Date.now() > deadline) throw new Error('synthetic child timed out'); await Bun.sleep(10) }
}

afterAll(() => {
  for (const child of children) child.kill()
  mock.restore()
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
  rmSync(root, { recursive: true, force: true })
})

test('registered setup RPC binds live synthetic login controls to attachment and lane', async () => {
  const handlers = new Map<string, HandlerFn>()
  const server: RpcServer = { handle(channel, handler) { handlers.set(channel, handler) }, push() {},
    async invokeClient() {}, hasClientCapability: () => false, findClientsWithCapability: () => [] }
  const controller = new AbortController()
  const context: RequestContext = { clientId: 'desktop', webContentsId: 12, workspaceId: 'workspace',
    workspaceAttachment: { id: 'attachment-one', signal: controller.signal } }
  const registration = spyOn(storage, 'readWorkspaceRecoveryRegistrations').mockReturnValue([
    { id: 'workspace', rootPath: root, epoch: 'registration' },
  ])
  const approved = spyOn(trust, 'isWindowsDirectApprovalIdentityCurrent')
    .mockImplementation((provider, identity) => approvalCurrent && provider === 'muse' && identity === approvalIdentity)
  const readApproval = spyOn(trust, 'readWindowsDirectApproval')
    .mockImplementation(provider => provider === 'muse' ? syntheticApproval : undefined)
  const currentApproval = spyOn(trust, 'isWindowsDirectTrustCurrent')
    .mockImplementation((provider, approval) => approvalCurrent && provider === 'muse' && approval === syntheticApproval)
  const workspace = spyOn(config, 'getWorkspaceByNameOrId').mockImplementation(id => ({ id, rootPath: root } as Workspace))
  try {
    registerLlmConnectionsHandlers(server, { sessionManager: {}, platform: {},
      ownsLocalNativeSetupConnection: (window: number, client: string, ws: string) =>
        window === 12 && client === 'desktop' && ws === 'workspace' } as unknown as HandlerDeps)
    const invoke = handlers.get(RPC_CHANNELS.nativeAgent.SETUP)!
    const expiredAttachment = new AbortController()
    expiredAttachment.abort()
    for (const denied of [
      { ...context, authenticatedByCookie: true }, { ...context, webContentsId: null },
      { ...context, clientId: 'other' }, { ...context, workspaceId: 'other-workspace' },
      { ...context, workspaceAttachment: undefined },
      { ...context, workspaceAttachment: { id: 'attachment-one', signal: expiredAttachment.signal } },
    ]) expect(await invoke(denied, 'muse', 'login', 'direct')).toEqual({ state: 'unsupported' })
    expect(launches).toBe(0)
    directAvailable = false
    expect(await invoke(context, 'muse', 'status', 'direct')).toMatchObject({ state: 'unsupported' })
    expect(launches).toBe(0)
    directAvailable = true
    expect(await invoke(context, 'muse', 'status', 'direct')).toMatchObject({ state: 'signed-out' })
    expect(launches).toBe(1)
    approvalCurrent = false
    expect(await invoke(context, 'muse', 'status', 'direct')).toMatchObject({ state: 'unsupported' })
    expect(launches).toBe(1)
    approvalCurrent = true

    // The isolated lane has a deterministic held login, so the service itself enforces owner identity.
    const revision = nativeAccountRevision('muse')
    const login = await invoke(context, 'muse', 'login', 'isolated') as { state: string, loginId: string }
    expect(nativeAccountRevision('muse')).not.toBe(revision)
    const isolatedRevision = nativeAccountRevision('muse')
    expect(login.state).toBe('pending')
    await waitFor(() => waiting > 0)
    expect(await invoke(context, 'muse', 'login', 'isolated')).toMatchObject({ state: 'error' })
    expect(nativeAccountRevision('muse')).toBe(isolatedRevision)
    const otherAttachment = { ...context, workspaceAttachment: { id: 'attachment-two', signal: controller.signal } }
    expect(await invoke(otherAttachment, 'muse', 'poll', login.loginId, 'isolated')).toMatchObject({ state: 'expired' })
    expect(await invoke(otherAttachment, 'muse', 'cancel', login.loginId, 'isolated')).toMatchObject({ state: 'expired' })
    expect(await invoke(context, 'antigravity', 'poll', login.loginId, 'isolated')).toMatchObject({ state: 'expired' })
    expect(await invoke(context, 'muse', 'cancel', login.loginId, 'direct')).toMatchObject({ state: 'expired' })
    expect(await invoke(context, 'muse', 'poll', login.loginId, 'isolated')).toMatchObject({ state: 'pending' })
    expect(await invoke(context, 'muse', 'cancel', login.loginId, 'isolated')).toMatchObject({ state: 'cancelled' })
    await waitFor(() => childCount === 0)
    expect(await invoke(context, 'muse', 'poll', login.loginId, 'isolated')).toMatchObject({ state: 'cancelled' })

    const beforeDirect = launches
    const beforeDirectRevision = nativeAccountRevision('muse')
    const directLogin = await invoke(context, 'muse', 'login', 'direct') as { state: string, loginId: string }
    expect(directLogin.state).toBe('pending')
    const acceptedRevision = nativeAccountRevision('muse')
    expect(acceptedRevision).not.toBe(beforeDirectRevision)
    await waitFor(() => launches > beforeDirect)
    expect(await invoke(context, 'muse', 'login', 'direct')).toMatchObject({ state: 'error' })
    expect(nativeAccountRevision('muse')).toBe(acceptedRevision)
    expect(await invoke(otherAttachment, 'muse', 'poll', directLogin.loginId, 'direct')).toMatchObject({ state: 'expired' })
    expect(await invoke(otherAttachment, 'muse', 'cancel', directLogin.loginId, 'direct')).toMatchObject({ state: 'expired' })
    expect(await invoke(context, 'muse', 'cancel', directLogin.loginId, 'isolated')).toMatchObject({ state: 'expired' })
    expect(await invoke(context, 'muse', 'poll', directLogin.loginId, 'direct')).toMatchObject({ state: 'pending' })
    expect(await invoke(context, 'muse', 'cancel', directLogin.loginId, 'direct')).toMatchObject({ state: 'cancelled' })
    // A fresh successful probe demonstrates the prior direct child drained and its lease was released.
    const deadline = Date.now() + 6000
    let status: { state: string }
    do {
      await Bun.sleep(25)
      status = await invoke(context, 'muse', 'status', 'direct') as { state: string }
    } while (status.state !== 'signed-out' && Date.now() < deadline)
    expect(status.state).toBe('signed-out')

    const launchesBeforeRevoke = launches
    const revocable = await invoke(context, 'muse', 'login', 'direct') as { state: string, loginId: string }
    expect(revocable.state).toBe('pending')
    await waitFor(() => launches > launchesBeforeRevoke)
    approvalCurrent = false
    expect(await invoke(context, 'muse', 'poll', revocable.loginId, 'direct')).toMatchObject({ state: 'unsupported' })
  } finally {
    controller.abort(); approved.mockRestore(); readApproval.mockRestore(); currentApproval.mockRestore()
    registration.mockRestore(); workspace.mockRestore()
  }
}, 15000)
