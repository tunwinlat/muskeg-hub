import { isAntigravityAuthorizationUrl } from '@craft-agent/shared/protocol'
import type { NativeProvider, NativeStatus } from '@craft-agent/shared/agent/native'

/** Only the advertised remote challenge may expose a link or accept a code. */
export function googleAuthorizationChallenge(provider: NativeProvider, remote: boolean, secureTransport: boolean, status?: NativeStatus): string | undefined {
  if (provider !== 'antigravity' || !remote || !secureTransport || status?.state !== 'pending' || status.awaitingCode !== true || !status.url) return undefined
  return isAntigravityAuthorizationUrl(status.url) ? status.url : undefined
}

export function googleRemoteLoginAvailable(provider: NativeProvider, remote: boolean, secureTransport: boolean, status?: NativeStatus): boolean {
  return provider === 'antigravity' && remote && secureTransport && status?.remoteLogin === 'authorization-code'
}
