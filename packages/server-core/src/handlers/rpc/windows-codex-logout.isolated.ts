import { afterAll, expect, mock, spyOn, test } from 'bun:test'
import { realpathSync } from 'node:fs'
import type { Workspace } from '@craft-agent/shared/config'
import type { HandlerFn, RequestContext, RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'

const originalPlatform = process.platform
Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
const root = realpathSync(process.cwd())
const approvalId = '10000000-0000-4000-8000-000000000001'
const approval = Object.freeze({ executable: 'C:\\fixture\\codex.exe', digest: 'a'.repeat(64), approvalId })
let reportHook: () => void = () => {}
let disposed = 0
let signouts = 0
let capturedGrant: any
let onSignout: () => void = () => {}
let onStatus: (options: any) => Promise<any> = async () => ({ available: true, signedIn: false })
let onSignin: (options: any) => Promise<void> = async () => {}
mock.module('@craft-agent/shared/agent/windows-direct', () => ({
  windowsDirectProviderReport: async () => { reportHook(); return { availability: 'limited', providerIdentity: `codex:${approvalId}` } },
  prepareWindowsDirectRuntime: async (grant: any) => {
    capturedGrant = grant
    return { operation: 'account', isCurrent: grant.isCurrent, dispose: async () => { disposed++ } }
  },
}))
mock.module('../../services/native-codex-account', () => ({
  signOutNativeCodex: async (options: any) => {
    expect(options.windowsDirect?.operation).toBe('account')
    expect(options.accountOperation).toBeTruthy()
    signouts++
    onSignout()
  },
  cancelNativeCodexSignIn: async () => {}, getCachedNativeCodexAccountStatus: async () => ({}),
  getNativeCodexAccountStatus: async (options: any) => onStatus(options),
  signInNativeCodex: async (_onCode: unknown, options: any) => onSignin(options),
}))
const config = await import('@craft-agent/shared/config')
const storage = await import('@craft-agent/shared/config/storage')
const trust = await import('@craft-agent/shared/agent/windows-direct-trust')
const codex = await import('@craft-agent/shared/agent/codex')
const { nativeAccountRevision } = await import('../../domain/native-account-revision')
const { RPC_CHANNELS } = await import('@craft-agent/shared/protocol')
const { registerLlmConnectionsHandlers } = await import('./llm-connections')
afterAll(() => { mock.restore(); Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true }) })

test('Windows Codex logout requires and rechecks the attached approved account runtime', async () => {
  const handlers = new Map<string, HandlerFn>()
  const server: RpcServer = { handle(channel, handler) { handlers.set(channel, handler) }, push() {},
    async invokeClient() {}, hasClientCapability: () => false, findClientsWithCapability: () => [] }
  const controller = new AbortController()
  const context: RequestContext = { clientId: 'desktop', webContentsId: 12, workspaceId: 'workspace',
    workspaceAttachment: { id: 'attachment', signal: controller.signal } }
  const registration = spyOn(storage, 'readWorkspaceRecoveryRegistrations').mockReturnValue([{ id: 'workspace', rootPath: root, epoch: 'one' }])
  const workspace = spyOn(config, 'getWorkspaceByNameOrId').mockReturnValue({ id: 'workspace', rootPath: root } as Workspace)
  const read = spyOn(trust, 'readWindowsDirectApproval').mockReturnValue(approval as any)
  const identity = spyOn(trust, 'isWindowsDirectApprovalIdentityCurrent').mockReturnValue(true)
  const current = spyOn(trust, 'isWindowsDirectTrustCurrent').mockReturnValue(true)
  const connection = spyOn(config, 'getLlmConnection').mockImplementation(slug => slug === 'codex-fixture'
    ? { slug, providerType: 'codex' } as any : undefined)
  try {
    registerLlmConnectionsHandlers(server, { sessionManager: { releaseNativeCodexClients: async () => {} }, platform: {},
      ownsLocalNativeSetupConnection: (window: number, client: string, ws: string) => window === 12 && client === 'desktop' && ws === 'workspace' } as unknown as HandlerDeps)
    const logout = handlers.get(RPC_CHANNELS.codex.LOGOUT)!
    const validate = handlers.get(RPC_CHANNELS.llmConnections.TEST)!
    let statusCalls = 0
    onStatus = async options => {
      statusCalls++
      expect(options.windowsDirect?.operation).toBe('account')
      expect(options.accountOperation).toBeTruthy()
      expect(codex.tryBeginWindowsDirectCodexAccountOperation()).toBeUndefined()
      return { available: true, signedIn: true }
    }
    const busyOperation = codex.tryBeginWindowsDirectCodexAccountOperation()!
    try { expect(await validate(context, 'codex-fixture', 'windows-direct')).toMatchObject({ success: false }) }
    finally { codex.endWindowsDirectCodexAccountOperation(busyOperation) }
    expect(statusCalls).toBe(0)
    expect(await validate(context, 'codex-fixture', 'windows-direct')).toEqual({ success: true })
    expect(await validate({ ...context, authenticatedByCookie: true }, 'codex-fixture', 'windows-direct')).toMatchObject({ success: false })
    expect(await validate(context, 'other-provider', 'windows-direct')).toMatchObject({ success: false })
    expect(await validate(context, 'codex-fixture', 'invalid')).toMatchObject({ success: false })
    expect(disposed).toBe(1)
    expect(await logout({ ...context, authenticatedByCookie: true })).toMatchObject({ success: false })
    expect(await logout(context)).toEqual({ success: true })
    expect(capturedGrant).toMatchObject({ provider: 'codex', operation: 'account', approvalIdentity: `codex:${approvalId}` })
    expect(signouts).toBe(1)
    expect(disposed).toBe(3)
    reportHook = () => controller.abort()
    expect(await logout(context)).toMatchObject({ success: false })
    expect(signouts).toBe(1)
    expect(disposed).toBe(3)
    const lateController = new AbortController()
    const late = { ...context, workspaceAttachment: { id: 'attachment', signal: lateController.signal } }
    reportHook = () => {}
    onSignout = () => lateController.abort()
    expect(await logout(late)).toMatchObject({ success: false })
    expect(signouts).toBe(2)
    expect(disposed).toBe(5)

    const fresh = new AbortController()
    const loginContext = { ...context, workspaceAttachment: { id: 'new-attachment', signal: fresh.signal } }
    const statusEntered = Promise.withResolvers<void>()
    const releaseStatus = Promise.withResolvers<void>()
    let operation: any
    const revision = nativeAccountRevision('codex')
    onStatus = async options => {
      operation = options.accountOperation
      expect(operation).toBeTruthy()
      expect(nativeAccountRevision('codex')).toBe(revision)
      expect(codex.tryBeginWindowsDirectCodexAccountOperation()).toBeUndefined()
      statusEntered.resolve()
      await releaseStatus.promise
      return { available: true, signedIn: false }
    }
    onSignin = async options => {
      expect(options.accountOperation).toBe(operation)
      expect(nativeAccountRevision('codex')).not.toBe(revision)
      expect(codex.tryBeginWindowsDirectCodexAccountOperation()).toBeUndefined()
    }
    const host = spyOn(codex, 'getNativeCodexHost').mockReturnValue({} as any)
    const models = spyOn(codex, 'listNativeCodexModels').mockImplementation(async (_host, _runtime, token) => {
      expect(token).toBe(operation)
      expect(codex.tryBeginWindowsDirectCodexAccountOperation()).toBeUndefined()
      return []
    })
    const stored = spyOn(config, 'loadStoredConfig').mockReturnValue({ workspaces: [] } as any)
    const save = spyOn(config, 'saveConfig').mockImplementation(() => {})
    try {
      onSignout = () => {}
      const pending = handlers.get(RPC_CHANNELS.codex.START_OAUTH)!(loginContext)
      await statusEntered.promise
      expect((await handlers.get(RPC_CHANNELS.codex.LOGOUT)!(loginContext) as any).success).toBe(false)
      expect(nativeAccountRevision('codex')).toBe(revision)
      releaseStatus.resolve()
      expect(await pending).toMatchObject({ success: true })
      const available = codex.tryBeginWindowsDirectCodexAccountOperation()
      expect(available).toBeTruthy()
      codex.endWindowsDirectCodexAccountOperation(available!)
      const stale = new AbortController()
      const staleContext = { ...context, workspaceAttachment: { id: 'stale', signal: stale.signal } }
      const beforeStale = nativeAccountRevision('codex')
      onStatus = async () => { stale.abort(); return { available: true, signedIn: false } }
      expect(await handlers.get(RPC_CHANNELS.codex.START_OAUTH)!(staleContext)).toMatchObject({ success: false })
      expect(nativeAccountRevision('codex')).toBe(beforeStale)
    } finally { host.mockRestore(); models.mockRestore(); stored.mockRestore(); save.mockRestore() }
  } finally { registration.mockRestore(); workspace.mockRestore(); read.mockRestore(); identity.mockRestore(); current.mockRestore(); connection.mockRestore() }
})
