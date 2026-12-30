/**
 * Renderer-side wrapper for creating a workspace on a remote server.
 *
 * The renderer never picks a channel or calls an arbitrary server: it asks the main process for the one
 * typed operation (`createRemoteWorkspace`), and main validates the URL and talks to the fixed
 * create-workspace channel. Kept out of the component so the call shape is testable.
 */
import type { ElectronAPI } from '../../../shared/types'

export type RemoteWorkspaceApi = Pick<ElectronAPI, 'createRemoteWorkspace'>

/** Try exact credentials first; retry a trimmed value only for an explicit auth refusal. */
async function testEnteredToken(
  test: (token: string) => ReturnType<ElectronAPI['testRemoteConnection']>,
  enteredToken: string,
) {
  const result = await test(enteredToken)
  const trimmed = enteredToken.trim()
  if (!result.ok && result.error === 'Invalid token' && trimmed && trimmed !== enteredToken) {
    return { result: await test(trimmed), token: trimmed }
  }
  return { result, token: enteredToken }
}

export async function testRemoteWorkspaceConnection(
  api: Pick<ElectronAPI, 'testRemoteConnection'>,
  url: string,
  enteredToken: string,
) {
  return testEnteredToken(token => api.testRemoteConnection(url, token), enteredToken)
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

/** Normalize pasted web URLs before persisting, preserving all other validation for main. */
export function normalizeRemoteUrl(url: string): string {
  return url.trim().replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:')
}

/** Compare complete validated destinations, including path and query, before reusing a saved token. */
export function sameRemoteDestination(url: string, savedUrl: string): boolean {
  const canonical = (value: string): string | null => {
    const normalized = normalizeRemoteUrl(value)
    if (normalized.length > 2048 || normalized.includes('#')) return null
    try {
      const parsed = new URL(normalized)
      if (!['ws:', 'wss:'].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) return null
      return parsed.href
    } catch {
      return null
    }
  }
  const destination = canonical(url)
  return destination !== null && destination === canonical(savedUrl)
}

/** Test only the saved destination by ID; a new destination requires a new credential. */
export async function testConnectionForForm(
  api: Pick<ElectronAPI, 'testRemoteConnection' | 'testSavedRemoteConnection'>,
  url: string,
  token: string,
  saved?: { id: string; url: string; hasToken: boolean },
) {
  if (saved && sameRemoteDestination(url, saved.url)) {
    if (token) return testEnteredToken(value => api.testSavedRemoteConnection(saved.id, value), token)
    if (saved.hasToken) return { result: await api.testSavedRemoteConnection(saved.id), token: '' }
  }
  if (!token) throw new Error('Enter a token to test this server')
  return testRemoteWorkspaceConnection(api, normalizeRemoteUrl(url), token)
}
