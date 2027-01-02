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
    signouts++
    onSignout()
  },
  cancelNativeCodexSignIn: async () => {}, getCachedNativeCodexAccountStatus: async () => ({}),
  getNativeCodexAccountStatus: async () => ({}), signInNativeCodex: async () => {},
}))
const config = await import('@craft-agent/shared/config')
const storage = await import('@craft-agent/shared/config/storage')
const trust = await import('@craft-agent/shared/agent/windows-direct-trust')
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
  try {
    registerLlmConnectionsHandlers(server, { sessionManager: { releaseNativeCodexClients: async () => {} }, platform: {},
      ownsLocalNativeSetupConnection: (window: number, client: string, ws: string) => window === 12 && client === 'desktop' && ws === 'workspace' } as unknown as HandlerDeps)
    const logout = handlers.get(RPC_CHANNELS.codex.LOGOUT)!
    expect(await logout({ ...context, authenticatedByCookie: true })).toMatchObject({ success: false })
    expect(await logout(context)).toEqual({ success: true })
    expect(capturedGrant).toMatchObject({ provider: 'codex', operation: 'account', approvalIdentity: `codex:${approvalId}` })
    expect(signouts).toBe(1)
    expect(disposed).toBe(1)
    reportHook = () => controller.abort()
    expect(await logout(context)).toMatchObject({ success: false })
    expect(signouts).toBe(1)
    expect(disposed).toBe(1)
    const lateController = new AbortController()
    const late = { ...context, workspaceAttachment: { id: 'attachment', signal: lateController.signal } }
    reportHook = () => {}
    onSignout = () => lateController.abort()
    expect(await logout(late)).toMatchObject({ success: false })
    expect(signouts).toBe(2)
    expect(disposed).toBe(2)
  } finally { registration.mockRestore(); workspace.mockRestore(); read.mockRestore(); identity.mockRestore(); current.mockRestore() }
})
