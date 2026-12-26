import type { RequestContext } from '@craft-agent/server-core/transport'
import type { NativeProvider, NativeStatus } from '@craft-agent/shared/agent/native'

type NativeSetupAction = 'status' | 'login' | 'poll' | 'cancel'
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
  setup: (provider: NativeProvider, action: NativeSetupAction, owner: NativeSetupOwner) => Promise<NativeStatus>
}) {
  return async (ctx: RequestContext, ...args: unknown[]): Promise<NativeStatus> => {
    if (!ctx.clientId || !ctx.workspaceId || !deps.workspaceExists(ctx.workspaceId)) {
      throw new Error('An attached workspace is required')
    }
    const [provider, action] = args
    if (args.length !== 2 || (provider !== 'antigravity' && provider !== 'muse') ||
      (action !== 'status' && action !== 'login' && action !== 'poll' && action !== 'cancel')) {
      throw new Error('Invalid native setup request')
    }
    const owner = { clientId: ctx.clientId, workspaceId: ctx.workspaceId }
    const { url, code, ...status } = await deps.setup(provider, action, owner)
    if (status.state !== 'pending' || (!url && !code)) return status
    if (provider === 'muse' && url && code && isMetaVerificationUrl(url)) return { ...status, url, code }
    await deps.setup(provider, 'cancel', owner)
    return { state: 'signed-out', terminalLogin: true }
  }
}
