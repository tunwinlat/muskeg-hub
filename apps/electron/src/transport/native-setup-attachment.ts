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
  if (channel === RPC_CHANNELS.sessions.SEND_MESSAGE && args.length === 6) return true
  if (channel === RPC_CHANNELS.sessions.CANCEL && args.length === 3) return true
  if (channel === RPC_CHANNELS.sessions.RESPOND_TO_PERMISSION && args.length === 6) return true
  // The argument distinguishes the workspace-host query from the existing local versions API.
  if (channel === RPC_CHANNELS.system.VERSIONS) return args.length > 0
  if (channel === RPC_CHANNELS.nativeAgent.SETUP) return true
  if (channel !== RPC_CHANNELS.llmConnections.SAVE) return false
  const connection = args[0] as { providerType?: unknown } | undefined
  return args.length > 1 || connection?.providerType === 'antigravity' || connection?.providerType === 'muse'
}

export function invokeAttachedNativeSetup(client: NativeSetupTransport, channel: string, args: readonly unknown[]): Promise<unknown> {
  if ((channel === RPC_CHANNELS.sessions.SEND_MESSAGE && args.length === 6) || (channel === RPC_CHANNELS.sessions.CANCEL && args.length === 3) || (channel === RPC_CHANNELS.sessions.RESPOND_TO_PERMISSION && args.length === 6)) {
    const [attachment, sessionId] = args
    if (!client.invokeInNativeSetupAttachment || typeof attachment !== 'string' || !attachment || typeof sessionId !== 'string' || !sessionId) return Promise.reject(staleWorkspaceAttachment())
    return client.invokeInNativeSetupAttachment(attachment, channel, ...args.slice(1))
  }
  if (channel === RPC_CHANNELS.sessions.CREATE) {
    const [attachment, workspaceId, options] = args
    const request = options as { isPrivate?: unknown; privacyMode?: unknown; windowsDirect?: { provider?: unknown; consentReceiptId?: unknown }; llmConnection?: unknown; model?: unknown; permissionMode?: unknown; enabledSourceSlugs?: unknown } | undefined
    const hasDirect = request?.windowsDirect !== undefined
    const privacyValid = request?.isPrivate === true ? request.privacyMode === 'standard' && typeof request.windowsDirect?.consentReceiptId === 'string' && !!request.windowsDirect.consentReceiptId : (request?.isPrivate === undefined || request.isPrivate === false) && request?.privacyMode === undefined
    const direct = ['codex', 'muse', 'antigravity'].includes(request?.windowsDirect?.provider as string) && privacyValid && typeof request?.llmConnection === 'string' && !!request.llmConnection && typeof request.model === 'string' && !!request.model && request.permissionMode === 'allow-all' && Array.isArray(request.enabledSourceSlugs) && request.enabledSourceSlugs.length === 0
    if (!client.invokeInNativeSetupAttachment || args.length !== 3 || typeof attachment !== 'string' || !attachment || typeof workspaceId !== 'string' || !workspaceId || !options || typeof options !== 'object' || (hasDirect ? !direct : request?.isPrivate !== true)) return Promise.reject(staleWorkspaceAttachment())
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
