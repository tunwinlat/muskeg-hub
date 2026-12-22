import type { LlmConnection } from './llm-connections.ts';
import type { ModelDefinition } from './models.ts';

// Server-owned live/cache provenance. Config-provided metadata alone is not authority to
// register a new vendor model. The server installs this resolver at startup.
let resolver: ((connection: LlmConnection) => ModelDefinition[] | undefined) | undefined;
export function registerPiDiscoveredModelResolver(next: typeof resolver): void { resolver = next; }
export function resolvePiDiscoveredModels(connection: LlmConnection): ModelDefinition[] {
  return resolver?.(connection) ?? [];
}

export function getPiRuntimeModels(connection: LlmConnection): Array<string | { id: string; contextWindow?: number; supportsImages?: boolean; piRuntime?: ModelDefinition['piRuntime'] }> {
  const validated = connection.providerType === 'pi' && connection.piAuthProvider === 'anthropic' && connection.authType === 'api_key' && !connection.baseUrl && !connection.customEndpoint
    ? resolvePiDiscoveredModels(connection).filter(m => m.piRuntime) : [];
  const permitted = new Map(validated.map(m => [m.id, m]));
  const entries = (connection.models ?? []).map(m => typeof m === 'string'
    ? (permitted.get(m) ?? m) : (permitted.get(m.id) ?? { ...m, piRuntime: undefined }));
  for (const model of validated) if (!entries.some(m => (typeof m === 'string' ? m : m.id) === model.id)) entries.push(model);
  return entries.map(m => {
    if (typeof m === 'string') return m;
    if (m.piRuntime) return { id: m.id, contextWindow: m.contextWindow, supportsImages: m.supportsImages, piRuntime: m.piRuntime };
    const supportsImages = typeof m.supportsImages === 'boolean' ? m.supportsImages : undefined;
    if (m.contextWindow || supportsImages !== undefined) return {
      id: m.id, ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
      ...(supportsImages !== undefined ? { supportsImages } : {}),
    };
    return m.id;
  });
}
