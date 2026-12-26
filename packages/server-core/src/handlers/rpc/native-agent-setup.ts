import type { RequestContext } from '@craft-agent/server-core/transport'
import { isAntigravityAuthorizationUrl } from '@craft-agent/shared/protocol'
import type { NativeAccountAction, NativeManagementAction, NativeProvider, NativeRuntimeStatus, NativeStatus } from '@craft-agent/shared/agent/native'

const managementActions: ReadonlySet<unknown> = new Set(['install', 'update', 'operationStatus', 'cancelOperation'])

function isManagementAction(action: unknown): action is NativeManagementAction {
  return managementActions.has(action)
}

type NativeSetupOwner = { clientId: string; workspaceId: string }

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
  setup: (provider: NativeProvider, action: NativeAccountAction, owner: NativeSetupOwner,
    options?: { remoteAntigravity: true; authorizationCode?: string }) => Promise<NativeStatus>
}) {
  return async (ctx: RequestContext, ...args: unknown[]): Promise<NativeStatus> => {
    if (!ctx.clientId || !ctx.workspaceId || !deps.workspaceExists(ctx.workspaceId)) {
      throw new Error('An attached workspace is required')
    }
    const [provider, action, codeInput] = args
    if ((provider !== 'antigravity' && provider !== 'muse') ||
      (action !== 'status' && action !== 'login' && action !== 'poll' && action !== 'cancel' &&
        action !== 'submitLoginCode' && !isManagementAction(action))) {
      throw new Error('Invalid native setup request')
    }
    const submitting = action === 'submitLoginCode'
    if (submitting
      ? args.length !== 3 || provider !== 'antigravity' || typeof codeInput !== 'string' ||
        codeInput.length > 8192 || !codeInput.trim() || /[\x00-\x1f\x7f]/.test(codeInput)
      : args.length !== 2) {
      throw new Error('Invalid native setup request')
    }
    const owner = { clientId: ctx.clientId, workspaceId: ctx.workspaceId }
    const remoteAntigravity = provider === 'antigravity' && deps.remoteAntigravity?.(ctx, owner) === true
    if (submitting && !remoteAntigravity) return { state: 'unsupported' }
    const setup = (setupAction: NativeAccountAction) => remoteAntigravity
      ? deps.setup(provider, setupAction, owner, { remoteAntigravity: true, authorizationCode: submitting ? codeInput as string : undefined })
      : deps.setup(provider, setupAction, owner)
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
    if (action === 'login' && !remoteAntigravity && deps.canLogin && !deps.canLogin(provider, ctx, owner)) {
      return { state: 'signed-out', terminalLogin: true, runtime: deps.runtime?.(provider, 'status', ctx, owner) }
    }
    const runtime = action === 'status' ? deps.runtime?.(provider, 'status', ctx, owner) : undefined
    const { url, code, ...status } = await setup(action)
    if (status.state !== 'pending' || (!url && !code)) return runtime ? { ...status, runtime } : status
    if (provider === 'muse' && url && code && isMetaVerificationUrl(url)) return { ...status, url, code }
    if (remoteAntigravity && status.remoteLogin === 'authorization-code' && status.awaitingCode && url && !code
      && isAntigravityAuthorizationUrl(url)) return { ...status, url }
    await setup('cancel')
    return { state: 'signed-out', terminalLogin: true }
  }
}
