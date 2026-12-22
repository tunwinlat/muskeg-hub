/**
 * Renderer-side wrapper for creating a workspace on a remote server.
 *
 * The renderer never picks a channel or calls an arbitrary server: it asks the main process for the one
 * typed operation (`createRemoteWorkspace`), and main validates the URL and talks to the fixed
 * create-workspace channel. Kept out of the component so the call shape is testable.
 */
import type { ElectronAPI } from '../../../shared/types'

export type RemoteWorkspaceApi = Pick<ElectronAPI, 'createRemoteWorkspace'>

/** Try the exact credential first: configured tokens can intentionally contain spaces. */
export async function testRemoteWorkspaceConnection(
  api: Pick<ElectronAPI, 'testRemoteConnection'>,
  url: string,
  enteredToken: string,
) {
  const result = await api.testRemoteConnection(url, enteredToken)
  const trimmed = enteredToken.trim()
  if (!result.ok && result.error === 'Invalid token' && trimmed && trimmed !== enteredToken) {
    return { result: await api.testRemoteConnection(url, trimmed), token: trimmed }
  }
  return { result, token: enteredToken }
}

export async function createWorkspaceOnRemoteServer(
  api: RemoteWorkspaceApi,
  serverUrl: string,
  token: string,
  name: string,
): Promise<{ id: string; name: string }> {
  return api.createRemoteWorkspace({ url: serverUrl, token, name })
}

/** Add guidance only to a final, explicit discovery refusal. */
export function remoteDiscoveryError(error: string | undefined, isReconnect: boolean, guidance: string): string {
  if (!isReconnect && error === 'Invalid token') return `${error} — ${guidance}`
  return error || 'Connection failed'
}
