import type { StoredConfig } from '@craft-agent/shared/config'
import { NATIVE_CODEX_MODEL_ID } from '@craft-agent/shared/config'

export const NATIVE_CODEX_CONNECTION_SLUG = 'chatgpt-codex-native'

interface SwitchOptions {
  makeDefault: boolean
  now: number
}

/** Build the explicit new-connection/default change without touching prior connections or history. */
export function prepareNativeCodexConnection(current: StoredConfig, options: SwitchOptions): StoredConfig {
  const connections = current.llmConnections ?? []
  const existing = connections.find(entry => entry.slug === NATIVE_CODEX_CONNECTION_SLUG)
  if (existing && existing.providerType !== 'codex') throw new Error('The native Codex connection ID is already in use.')
  const native = existing ?? {
    slug: NATIVE_CODEX_CONNECTION_SLUG,
    name: 'ChatGPT / Codex (native)',
    providerType: 'codex' as const,
    // The native runtime manages ChatGPT credentials; no Craft API/OAuth token.
    authType: 'none' as const,
    models: [NATIVE_CODEX_MODEL_ID],
    defaultModel: NATIVE_CODEX_MODEL_ID,
    midStreamBehavior: 'steer' as const,
    createdAt: options.now,
  }
  return {
    ...current,
    llmConnections: existing ? connections : [...connections, native],
    defaultLlmConnection: options.makeDefault
      ? NATIVE_CODEX_CONNECTION_SLUG
      : current.defaultLlmConnection ?? connections[0]?.slug ?? NATIVE_CODEX_CONNECTION_SLUG,
  }
}
