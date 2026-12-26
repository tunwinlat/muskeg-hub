import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { staleWorkspaceAttachment } from './client'

export interface NativeSetupTransport {
  invokeInNativeSetupAttachment?(attachment: string, channel: string, ...args: unknown[]): Promise<unknown>
}

export function needsNativeSetupAttachment(channel: string, args: readonly unknown[]): boolean {
  if (channel === RPC_CHANNELS.nativeAgent.SETUP) return true
  if (channel !== RPC_CHANNELS.llmConnections.SAVE) return false
  const connection = args[0] as { providerType?: unknown } | undefined
  return args.length > 1 || connection?.providerType === 'antigravity' || connection?.providerType === 'muse'
}

export function invokeAttachedNativeSetup(client: NativeSetupTransport, channel: string, args: readonly unknown[]): Promise<unknown> {
  const setup = channel === RPC_CHANNELS.nativeAgent.SETUP
  const submitting = setup && args[1] === 'submitLoginCode'
  const count = setup ? submitting ? 4 : 3 : 2
  const attachment = args[setup ? 2 : 1]
  if (!client.invokeInNativeSetupAttachment || args.length !== count || typeof attachment !== 'string' || !attachment) {
    return Promise.reject(staleWorkspaceAttachment())
  }
  const wireArgs = submitting ? [args[0], args[1], args[3]] : args.slice(0, -1)
  return client.invokeInNativeSetupAttachment(attachment, channel, ...wireArgs)
}
