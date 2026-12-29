import type { ModelRegistry } from '@earendil-works/pi-coding-agent';

export type DiscoveredEntry = string | { id: string; contextWindow?: number; supportsImages?: boolean; piRuntime?: { api: 'anthropic-messages'; maxTokens: number; supportsImages: boolean } };

/** Register a connection-local extension while retaining the SDK's built-in models. */
export function registerDiscoveredAnthropicModels(registry: ModelRegistry, entries: DiscoveredEntry[]): Set<string> {
  const bundled = registry.getAll().filter(m => m.provider === 'anthropic');
  const known = new Set(bundled.map(m => m.id));
  const added = new Set<string>();
  const extra = entries.flatMap(entry => {
    if (typeof entry === 'string' || !entry.piRuntime || entry.piRuntime.api !== 'anthropic-messages') return [];
    const id = entry.id.replace(/^pi\//, '');
    if (!/^[a-zA-Z0-9._-]{1,200}$/.test(id) || known.has(id) || added.has(id) ||
        !Number.isSafeInteger(entry.contextWindow) || entry.contextWindow! <= 0 ||
        !Number.isSafeInteger(entry.piRuntime.maxTokens) || entry.piRuntime.maxTokens <= 0 ||
        typeof entry.piRuntime.supportsImages !== 'boolean') return [];
    added.add(id);
    return [{ id, name: id, api: 'anthropic-messages' as const, reasoning: false,
      input: entry.piRuntime.supportsImages ? ['text', 'image'] as ('text' | 'image')[] : ['text'] as ('text' | 'image')[],
      contextWindow: entry.contextWindow!, maxTokens: entry.piRuntime.maxTokens,
      // SDK requires numeric rates. This sentinel is never reported as an actual price.
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }];
  });
  if (extra.length) registry.registerProvider('anthropic', { models: [...bundled, ...extra] });
  return added;
}
