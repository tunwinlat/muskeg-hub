import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { staleWorkspaceAttachment } from './client'

export interface NativeSetupTransport {
  invokeInNativeSetupAttachment?(attachment: string, channel: string, ...args: unknown[]): Promise<unknown>
}

export function needsNativeSetupAttachment(channel: string, args: readonly unknown[]): boolean {
  // The argument distinguishes the workspace-host query from the existing local versions API.
  if (channel === RPC_CHANNELS.system.VERSIONS) return args.length > 0
  if (channel === RPC_CHANNELS.nativeAgent.SETUP) return true
  if (channel !== RPC_CHANNELS.llmConnections.SAVE) return false
  const connection = args[0] as { providerType?: unknown } | undefined
  return args.length > 1 || connection?.providerType === 'antigravity' || connection?.providerType === 'muse'
}

export function invokeAttachedNativeSetup(client: NativeSetupTransport, channel: string, args: readonly unknown[]): Promise<unknown> {
  if (channel === RPC_CHANNELS.system.VERSIONS) {
    if (!client.invokeInNativeSetupAttachment || args.length !== 1 || typeof args[0] !== 'string' || !args[0]) {
      return Promise.reject(staleWorkspaceAttachment())
    }
    return client.invokeInNativeSetupAttachment(args[0], channel)
  }
  const setup = channel === RPC_CHANNELS.nativeAgent.SETUP
  const submitting = setup && args[1] === 'submitLoginCode'
  const controlsLogin = setup && (submitting || args[1] === 'poll' || args[1] === 'cancel')
  const count = setup ? submitting ? 5 : controlsLogin ? 4 : 3 : 2
  const attachment = args[setup ? 2 : 1]
  if (!client.invokeInNativeSetupAttachment || args.length !== count || typeof attachment !== 'string' || !attachment) {
    return Promise.reject(staleWorkspaceAttachment())
  }
  const wireArgs = setup ? [args[0], args[1], ...args.slice(3)] : [args[0]]
  return client.invokeInNativeSetupAttachment(attachment, channel, ...wireArgs)
}
