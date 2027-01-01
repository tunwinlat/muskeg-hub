/**
 * Native Codex (ChatGPT) sign-in helpers shared by the settings page and the onboarding hook.
 * Both run in Electron and in the browser Web UI, so neither may assume the server could open a
 * browser for the device code (the Web UI has no `client:openExternal` capability).
 */

export type NativeCodexSignOutResult = { ok: true } | { ok: false; error: string }

/**
 * Sign out of ChatGPT on the server. The RPC reports failure as `{ success: false, error }`
 * rather than rejecting, so callers must not treat a resolved promise as success.
 */
export async function signOutOfNativeCodex(
  api: { logoutCodex(): Promise<{ success: boolean; error?: string }> },
  /** Shown when the server gives no error text. Callers pass the translated string. */
  fallbackError = 'Sign-out failed',
): Promise<NativeCodexSignOutResult> {
  try {
    const result = await api.logoutCodex()
    if (result?.success) return { ok: true }
    return { ok: false, error: result?.error?.trim() || fallbackError }
  } catch (error) {
    return { ok: false, error: error instanceof Error && error.message ? error.message : fallbackError }
  }
}

export type NativeCodexSignInResult = { ok: true } | { ok: false; error: string }

export interface NativeCodexSignInApi {
  startCodexOAuth(): Promise<{ success: boolean; error?: string; connectionSlug?: string }>
  testLlmConnection(slug: string): Promise<{ success: boolean; error?: string }>
}

/**
 * Run the ChatGPT device sign-in and check the new connection is usable. The server creates the
 * connection itself, so nothing is saved here.
 *
 * `onConnectionSaved` fires as soon as sign-in succeeded (the connection now exists, whether or
 * not the readiness check passes) so the caller can refresh its connection list at once instead
 * of waiting for a config-watcher push. Both it and the returned result are skipped once
 * `isCurrent()` is false (the user cancelled or closed the dialog): that outcome is stale, and so
 * is a rejection that arrives after it. A stale outcome is reported as `null`. A rejection of the
 * current attempt is rethrown.
 */
export async function runNativeCodexSignIn(
  api: NativeCodexSignInApi,
  options: {
    isCurrent: () => boolean
    onConnectionSaved?: () => void
    /** Translated fallbacks for when the server gives no error text. */
    messages: { signInFailed: string; notReady: string }
  },
): Promise<NativeCodexSignInResult | null> {
  const { isCurrent, onConnectionSaved, messages } = options
  try {
    const result = await api.startCodexOAuth()
    if (!isCurrent()) return null
    if (!result.success) return { ok: false, error: result.error || messages.signInFailed }
    onConnectionSaved?.()
    let test: { success: boolean; error?: string }
    try {
      test = await api.testLlmConnection(result.connectionSlug ?? 'chatgpt-codex-native')
    } catch (error) {
      if (!isCurrent()) return null
      const detail = error instanceof Error ? error.message.trim() : ''
      return { ok: false, error: detail ? `${messages.notReady}: ${detail}` : messages.notReady }
    }
    if (!isCurrent()) return null
    return test.success ? { ok: true } : { ok: false, error: test.error?.trim() ? `${messages.notReady}: ${test.error.trim()}` : messages.notReady }
  } catch (error) {
    // A cancelled attempt can still reject (e.g. the transport drops while the server tears the
    // flow down). The user already left that flow, so it must not surface as an error.
    if (!isCurrent()) return null
    throw error
  }
}

/**
 * The device-code verification page as a link target: an absolute https URL, or null.
 * The value comes from the server, so anything else is not rendered as a link.
 */
export function nativeCodexVerificationUrl(uri: string | undefined): string | null {
  if (!uri) return null
  try {
    const url = new URL(uri.trim())
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null
  } catch {
    return null
  }
}
