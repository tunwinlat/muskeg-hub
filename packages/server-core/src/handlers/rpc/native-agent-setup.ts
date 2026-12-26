import type { RequestContext } from '@craft-agent/server-core/transport'
import type { NativeManagementAction, NativeProvider, NativeRuntimeStatus, NativeStatus } from '@craft-agent/shared/agent/native'

type NativeSetupAction = 'status' | 'login' | 'poll' | 'cancel'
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
  setup: (provider: NativeProvider, action: NativeSetupAction, owner: NativeSetupOwner) => Promise<NativeStatus>
}) {
  return async (ctx: RequestContext, ...args: unknown[]): Promise<NativeStatus> => {
    if (!ctx.clientId || !ctx.workspaceId || !deps.workspaceExists(ctx.workspaceId)) {
      throw new Error('An attached workspace is required')
    }
    const [provider, action] = args
    if (args.length !== 2 || (provider !== 'antigravity' && provider !== 'muse') ||
      (action !== 'status' && action !== 'login' && action !== 'poll' && action !== 'cancel' && !isManagementAction(action))) {
      throw new Error('Invalid native setup request')
    }
    const owner = { clientId: ctx.clientId, workspaceId: ctx.workspaceId }
    if (isManagementAction(action)) {
      const runtime = deps.runtime?.(provider, action, ctx, owner)
      if (!runtime) return { state: 'unsupported' }
      const phase = runtime.operation?.phase
      if (phase === 'complete') {
        const account = await deps.setup(provider, 'status', owner)
        return { state: account.state, models: account.models, terminalLogin: account.terminalLogin, runtime }
      }
      return { state: phase === 'failed' ? 'error' : phase === 'cancelled' ? 'cancelled' :
        phase ? 'pending' : runtime.kind === 'missing' ? 'missing' : 'unsupported', runtime }
    }
    if (action === 'login' && deps.canLogin && !deps.canLogin(provider, ctx, owner)) {
      return { state: 'signed-out', terminalLogin: true, runtime: deps.runtime?.(provider, 'status', ctx, owner) }
    }
    const runtime = action === 'status' ? deps.runtime?.(provider, 'status', ctx, owner) : undefined
    const { url, code, ...status } = await deps.setup(provider, action, owner)
    if (status.state !== 'pending' || (!url && !code)) return runtime ? { ...status, runtime } : status
    if (provider === 'muse' && url && code && isMetaVerificationUrl(url)) return { ...status, url, code }
    await deps.setup(provider, 'cancel', owner)
    return { state: 'signed-out', terminalLogin: true }
  }
}
