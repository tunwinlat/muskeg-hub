import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { staleWorkspaceAttachment } from './client'
import { PRIVACY_CHANNELS } from '../shared/privacy-policy'

export interface NativeSetupTransport {
  invokeInNativeSetupAttachment?(attachment: string, channel: string, ...args: unknown[]): Promise<unknown>
}

export function needsNativeSetupAttachment(channel: string, args: readonly unknown[]): boolean {
  if (Object.values(PRIVACY_CHANNELS).some(value => value === channel)) return true
  if (channel === RPC_CHANNELS.sessions.COMMAND && args.length === 3) return true
  if (channel === RPC_CHANNELS.sessions.CREATE && args.length === 3) return true
  // The argument distinguishes the workspace-host query from the existing local versions API.
  if (channel === RPC_CHANNELS.system.VERSIONS) return args.length > 0
  if (channel === RPC_CHANNELS.nativeAgent.SETUP) return true
  if (channel !== RPC_CHANNELS.llmConnections.SAVE) return false
  const connection = args[0] as { providerType?: unknown } | undefined
  return args.length > 1 || connection?.providerType === 'antigravity' || connection?.providerType === 'muse'
}

export function invokeAttachedNativeSetup(client: NativeSetupTransport, channel: string, args: readonly unknown[]): Promise<unknown> {
  if (channel === RPC_CHANNELS.sessions.CREATE) {
    const [attachment, workspaceId, options] = args
    if (!client.invokeInNativeSetupAttachment || args.length !== 3 || typeof attachment !== 'string' || !attachment || typeof workspaceId !== 'string' || !workspaceId || !options || typeof options !== 'object' || (options as { isPrivate?: unknown }).isPrivate !== true) return Promise.reject(staleWorkspaceAttachment())
    return client.invokeInNativeSetupAttachment(attachment, channel, workspaceId, options)
  }
  if (channel === RPC_CHANNELS.sessions.COMMAND) {
    const [attachment, sessionId, command] = args
    if (!client.invokeInNativeSetupAttachment || args.length !== 3 || typeof attachment !== 'string' || !attachment || typeof sessionId !== 'string' || !sessionId || !command || typeof command !== 'object' || (command as { type?: unknown }).type !== 'setPrivate') return Promise.reject(staleWorkspaceAttachment())
    return client.invokeInNativeSetupAttachment(attachment, channel, sessionId, command)
  }
  if (Object.values(PRIVACY_CHANNELS).some(value => value === channel)) {
    const expected = channel === PRIVACY_CHANNELS.get ? 2 : channel === PRIVACY_CHANNELS.setDefault ? 3 : 5
    if (!client.invokeInNativeSetupAttachment || args.length !== expected || typeof args[0] !== 'string' || !args[0] || typeof args[1] !== 'string' || !args[1]) {
      return Promise.reject(staleWorkspaceAttachment())
    }
    return client.invokeInNativeSetupAttachment(args[0], channel, ...args.slice(1))
  }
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
  const account = setup && (controlsLogin || args[1] === 'status' || args[1] === 'login')
  const selected = account && args.length === count + 1 && (args[count] === 'direct' || args[count] === 'isolated')
  const attachment = args[setup ? 2 : 1]
  if (!client.invokeInNativeSetupAttachment || (args.length !== count && !selected) || typeof attachment !== 'string' || !attachment) {
    return Promise.reject(staleWorkspaceAttachment())
  }
  const wireArgs = setup ? [args[0], args[1], ...args.slice(3)] : [args[0]]
  return client.invokeInNativeSetupAttachment(attachment, channel, ...wireArgs)
}
