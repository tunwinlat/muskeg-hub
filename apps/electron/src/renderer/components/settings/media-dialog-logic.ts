import type { MediaApiConfig, MediaModelDefinition } from '@craft-agent/shared/media/types'

/** Where the dialog's seeded state came from: reseed only when this changes. */
export interface SeedKey {
  open: boolean
  slug: string | null
}

/**
 * The dialog seeds its edit state from the connection when it opens or when it switches to another
 * connection. A background `llmConnections` refresh hands in a new `connection` object but must not
 * wipe the user's unsaved edits.
 */
export function shouldReseed(prev: SeedKey | null, next: SeedKey): boolean {
  if (!next.open || !next.slug) return false
  if (!prev || !prev.open) return true
  return prev.slug !== next.slug
}

type RpcResult = { success?: boolean; ok?: boolean; error?: string } | null | undefined | void

/** An RPC result reports failure as `{ success: false }`, `{ ok: false }` or an `error` without a success flag. */
export function rpcFailure(result: RpcResult): string | null {
  if (!result || typeof result !== 'object') return null
  const failed = result.success === false || result.ok === false
    || (result.success !== true && result.ok !== true && !!result.error)
  return failed ? (result.error ?? '') : null
}

export interface MediaDialogApi {
  setConnectionMedia(slug: string, media: { mediaModels?: MediaModelDefinition[]; mediaApi?: MediaApiConfig }): Promise<RpcResult>
  setDefaultMediaConnection(slug: string | null): Promise<RpcResult>
  discoverConnectionMedia(slug: string, mediaApi?: MediaApiConfig): Promise<{ success: boolean; models?: MediaModelDefinition[]; error?: string }>
}

export type SaveOutcome =
  | { ok: true }
  /** `stage: 'default'` means the models were saved but the default-provider change was not. */
  | { ok: false; stage: 'models' | 'default'; error: string }

const message = (err: unknown) => err instanceof Error ? err.message : String(err)

/** Save the models, then the default-provider switch. Never throws; never reports success on failure. */
export async function saveMediaSettings(
  api: MediaDialogApi,
  slug: string,
  media: { mediaModels: MediaModelDefinition[]; mediaApi: MediaApiConfig },
  defaultChange: { want: boolean; was: boolean },
): Promise<SaveOutcome> {
  try {
    const failure = rpcFailure(await api.setConnectionMedia(slug, media))
    if (failure !== null) return { ok: false, stage: 'models', error: failure }
  } catch (err) {
    return { ok: false, stage: 'models', error: message(err) }
  }
  if (defaultChange.want !== defaultChange.was) {
    try {
      const failure = rpcFailure(await api.setDefaultMediaConnection(defaultChange.want ? slug : null))
      if (failure !== null) return { ok: false, stage: 'default', error: failure }
    } catch (err) {
      return { ok: false, stage: 'default', error: message(err) }
    }
  }
  return { ok: true }
}

export type DiscoverOutcome =
  | { ok: true; models: MediaModelDefinition[] }
  | { ok: false; error: string }

/** Ask the provider for its media models. Never throws. */
export async function discoverMedia(api: MediaDialogApi, slug: string, mediaApi: MediaApiConfig): Promise<DiscoverOutcome> {
  try {
    const result = await api.discoverConnectionMedia(slug, mediaApi)
    const failure = rpcFailure(result)
    if (failure !== null) return { ok: false, error: failure }
    return { ok: true, models: result?.models ?? [] }
  } catch (err) {
    return { ok: false, error: message(err) }
  }
}

/**
 * Media models need a base URL and a credential the media client can send as an API key. OAuth-only
 * connections (Claude / ChatGPT accounts) have none, so they don't get the "Media models…" entry.
 * API-key and `authType: 'none'` connections keep it.
 */
export function canHostMediaModels(connection: { baseUrl?: string; authType?: string }): boolean {
  return !!connection.baseUrl && connection.authType !== 'oauth'
}
