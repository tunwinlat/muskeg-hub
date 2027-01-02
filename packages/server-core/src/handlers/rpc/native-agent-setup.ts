import type { RequestContext } from '@craft-agent/server-core/transport'
import { isAntigravityAuthorizationUrl } from '@craft-agent/shared/protocol'
import type { NativeAccountAction, NativeManagementAction, NativeProvider, NativeRuntimeStatus, NativeSetupOptions, NativeStatus } from '@craft-agent/shared/agent/native'

const managementActions: ReadonlySet<unknown> = new Set(['install', 'update', 'operationStatus', 'cancelOperation'])

function isManagementAction(action: unknown): action is NativeManagementAction {
  return managementActions.has(action)
}

type NativeSetupOwner = { clientId: string; workspaceId: string }

const loginIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/

function isMetaVerificationUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.origin === 'https://auth.meta.com' && !url.username && !url.password
  } catch {
    return false
  }
}

/** Validate transport identity and the complete wire argument list before invoking the service. */
export function createNativeSetupHandler(deps: {
  workspaceExists: (id: string) => boolean
  runtime?: (provider: NativeProvider, action: 'status' | NativeManagementAction, ctx: RequestContext,
    owner: NativeSetupOwner) => NativeRuntimeStatus
  canLogin?: (provider: NativeProvider, ctx: RequestContext, owner: NativeSetupOwner) => boolean
  remoteAntigravity?: (ctx: RequestContext, owner: NativeSetupOwner) => boolean
  canAccessAccount?: (ctx: RequestContext, owner: NativeSetupOwner) => boolean
  setup: (provider: NativeProvider, action: NativeAccountAction, owner: NativeSetupOwner,
    options: NativeSetupOptions | undefined, ctx: RequestContext, execution?: 'direct' | 'isolated') => Promise<NativeStatus>
}) {
  return async (ctx: RequestContext, ...args: unknown[]): Promise<NativeStatus> => {
    if (!ctx.clientId || !ctx.workspaceId || !deps.workspaceExists(ctx.workspaceId)) {
      throw new Error('An attached workspace is required')
    }
    const [provider, action, loginId, codeInput] = args
    if ((provider !== 'antigravity' && provider !== 'muse') ||
      (action !== 'status' && action !== 'login' && action !== 'poll' && action !== 'cancel' &&
        action !== 'submitLoginCode' && !isManagementAction(action))) {
      throw new Error('Invalid native setup request')
    }
    const submitting = action === 'submitLoginCode'
    const controlsLogin = submitting || action === 'poll' || action === 'cancel'
    const baseLength = submitting ? 4 : controlsLogin ? 3 : 2
    const execution = args[baseLength]
    if ((args.length !== baseLength && args.length !== baseLength + 1) ||
      (execution !== undefined && execution !== 'direct' && execution !== 'isolated') ||
      (isManagementAction(action) && execution !== undefined) ||
      (controlsLogin && (typeof loginId !== 'string' || !loginIdPattern.test(loginId))) ||
      (submitting && (provider !== 'antigravity' || typeof codeInput !== 'string' ||
        codeInput.length > 8192 || !codeInput.trim() || /[\x00-\x1f\x7f]/.test(codeInput)))) {
      throw new Error('Invalid native setup request')
    }
    const owner = { clientId: ctx.clientId, workspaceId: ctx.workspaceId }
    if (!isManagementAction(action) && deps.canAccessAccount?.(ctx, owner) === false) return { state: 'unsupported' }
    const remoteAntigravity = provider === 'antigravity' && deps.remoteAntigravity?.(ctx, owner) === true
    if (submitting && !remoteAntigravity) return { state: 'unsupported' }
    const loginMode = remoteAntigravity ? 'remote-antigravity'
      : action === 'login' && deps.canLogin?.(provider, ctx, owner) === true
        ? provider === 'antigravity' ? 'interactive' : 'device'
        : undefined
    const invokeSetup = (setupAction: NativeAccountAction, options?: NativeSetupOptions) => execution === undefined
      ? deps.setup(provider, setupAction, owner, options, ctx)
      : deps.setup(provider, setupAction, owner, options, ctx, execution)
    const setup = (setupAction: NativeAccountAction) => loginMode || controlsLogin
      ? invokeSetup(setupAction, {
        loginMode, loginId: typeof loginId === 'string' ? loginId : undefined,
        authorizationCode: submitting ? codeInput as string : undefined,
      })
      : invokeSetup(setupAction)
    if (isManagementAction(action)) {
      const runtime = deps.runtime?.(provider, action, ctx, owner)
      if (!runtime) return { state: 'unsupported' }
      const phase = runtime.operation?.phase
      if (phase === 'complete') {
        const account = await setup('status')
        return { state: account.state, models: account.models, terminalLogin: account.terminalLogin, remoteLogin: account.remoteLogin, runtime }
      }
      return { state: phase === 'failed' ? 'error' : phase === 'cancelled' ? 'cancelled' :
        phase ? 'pending' : runtime.kind === 'missing' ? 'missing' : 'unsupported', runtime }
    }
    if (action === 'login' && !loginMode) {
      return { state: 'signed-out', terminalLogin: true, runtime: deps.runtime?.(provider, 'status', ctx, owner) }
    }
    const runtime = action === 'status' ? deps.runtime?.(provider, 'status', ctx, owner) : undefined
    const { url, code, ...status } = await setup(action)
    if (status.state !== 'pending' || (!url && !code)) return runtime ? { ...status, runtime } : status
    if (provider === 'muse' && url && code && isMetaVerificationUrl(url)) return { ...status, url, code }
    if (remoteAntigravity && status.remoteLogin === 'authorization-code' && status.awaitingCode && url && !code
      && isAntigravityAuthorizationUrl(url)) return { ...status, url }
    if (status.loginId && loginIdPattern.test(status.loginId)) {
      await invokeSetup('cancel', { loginId: status.loginId })
    }
    return { state: 'signed-out', terminalLogin: true }
  }
}
