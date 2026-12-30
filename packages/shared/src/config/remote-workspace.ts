import type { RemoteServerConfig, PublicRemoteServerConfig } from '@craft-agent/core/types'

const MAX_URL = 2048
const MAX_TOKEN = 4096
const MAX_ID = 256

function boundedString(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`Invalid remote ${field}`)
  }
  return value
}

/** Project a workspace without copying arbitrary fields from the remote server object. */
export function publicRemoteServer(value: unknown): PublicRemoteServerConfig | undefined {
  if (!value || typeof value !== 'object') return undefined
  const remote = value as Record<string, unknown>
  if (typeof remote.url !== 'string' || typeof remote.remoteWorkspaceId !== 'string') return undefined
  // A malformed legacy URL must not expose credentials or query secrets in a DTO.
  let url: string
  try {
    const parsed = new URL(normalizeRemoteWorkspaceUrl(remote.url))
    parsed.search = ''
    url = parsed.href
  } catch { url = '' }
  return { url, remoteWorkspaceId: remote.remoteWorkspaceId, hasToken: remote.hasToken === true || (typeof remote.token === 'string' && remote.token.length > 0) }
}

export function publicWorkspace<T extends { remoteServer?: unknown }>(workspace: T): Omit<T, 'remoteServer'> & { remoteServer?: PublicRemoteServerConfig } {
  const { remoteServer, ...rest } = workspace
  const projected = publicRemoteServer(remoteServer)
  return projected ? { ...rest, remoteServer: projected } : rest
}

/** Persistence accepts WebSocket URLs only. Never include a rejected value in an error. */
export function normalizeRemoteWorkspaceUrl(value: unknown): string {
  const raw = boundedString(value, 'URL', MAX_URL)
  let url: URL
  try { url = new URL(raw) } catch { throw new Error('Invalid remote URL') }
  if (!['ws:', 'wss:'].includes(url.protocol) || !url.hostname || url.username || url.password || raw.includes('#')) {
    throw new Error('Invalid remote URL')
  }
  return url.href
}

/** A missing token can be retained only for the same normalized server destination. */
export function validateRemoteWorkspaceConfig(value: unknown, previous?: RemoteServerConfig): RemoteServerConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid remote configuration')
  const input = value as Record<string, unknown>
  if (Object.keys(input).some(key => !['url', 'token', 'remoteWorkspaceId'].includes(key))) throw new Error('Invalid remote configuration')
  let url = normalizeRemoteWorkspaceUrl(input.url)
  const remoteWorkspaceId = boundedString(input.remoteWorkspaceId, 'workspace ID', MAX_ID)
  let token: string
  if (input.token === undefined) {
    if (!previous) throw new Error('A token is required for this remote server')
    const savedUrl = normalizeRemoteWorkspaceUrl(previous.url)
    // Public DTOs hide query strings. A reconnect using that exact display URL
    // retains the complete saved destination; it never moves the token elsewhere.
    const displayUrl = new URL(savedUrl)
    displayUrl.search = ''
    if (url !== savedUrl && url !== displayUrl.href) throw new Error('A token is required for this remote server')
    url = savedUrl
    token = boundedString(previous.token, 'token', MAX_TOKEN)
  } else {
    token = boundedString(input.token, 'token', MAX_TOKEN)
    if (previous) {
      try {
        const savedUrl = normalizeRemoteWorkspaceUrl(previous.url)
        const displayUrl = new URL(savedUrl)
        displayUrl.search = ''
        if (url === displayUrl.href) url = savedUrl
      } catch { /* an invalid legacy endpoint cannot be retained */ }
    }
  }
  return { url, token, remoteWorkspaceId }
}
