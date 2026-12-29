const authorizationEndpoint = 'https://accounts.google.com/o/oauth2/auth'
export const ANTIGRAVITY_AUTHORIZATION_CALLBACK = 'https://antigravity.google/oauth-callback'

export function isAntigravityAuthorizationUrl(value: string): boolean {
  if (!value.startsWith(authorizationEndpoint + '?') || value.length > 4096 || /[\s\x00-\x1f]/.test(value)) return false
  try {
    const url = new URL(value)
    const fields = url.searchParams
    const getUnique = (key: string) => fields.getAll(key).length === 1 ? fields.get(key) ?? '' : ''
    return !url.hash && getUnique('redirect_uri') === ANTIGRAVITY_AUTHORIZATION_CALLBACK &&
      getUnique('response_type') === 'code' && getUnique('code_challenge_method') === 'S256' &&
      /^[a-zA-Z0-9_-]{43}$/.test(getUnique('code_challenge')) &&
      /^[a-zA-Z0-9_.~-]{12,256}$/.test(getUnique('state')) &&
      /^[a-zA-Z0-9.-]{1,256}$/.test(getUnique('client_id'))
  } catch {
    return false
  }
}

export function secureNativeAuthorizationTransport(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'wss:' || url.protocol === 'ws:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  } catch { return false }
}
