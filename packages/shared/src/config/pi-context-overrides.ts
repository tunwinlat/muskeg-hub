/**
 * Context-window overrides for Pi catalog models (#37 / #38 D5).
 *
 * Replaces the vendor patch of `@earendil-works/pi-ai`, which rewrote the imported
 * `openai-codex.json` catalog at module load. The catalog is never touched now: the picker
 * (`models-pi.ts`) and the Pi worker (`pi-agent-server` `resolvePiModel`) both ask this module for the
 * effective window, so they cannot disagree, and a pi-ai upgrade cannot silently stop applying it.
 *
 * Pure and browser-safe (no pi-ai import).
 */

/** Set to `1` to raise the windows of the default override map. Same gate the vendor patch used. */
export const CODEX_EXTENDED_CONTEXT_ENV = 'CRAFT_CODEX_EXTENDED_CONTEXT';

/** Window of the ChatGPT-account Codex models once the extended window is on. */
export const CODEX_EXTENDED_CONTEXT_WINDOW = 872_000;

/** Pi provider id → model id (bare, without `pi/`) → context window in tokens. */
export type PiContextOverrideMap = Readonly<Record<string, Readonly<Record<string, number>>>>;

/**
 * Models whose window is raised while the env gate is on. These are the ids the vendor patch listed:
 * a model that is not here keeps the catalog's window, so a new Codex model needs an entry (and a live
 * check that the backend accepts the window, see scripts/check-codex-context.mjs).
 */
export const DEFAULT_PI_CONTEXT_OVERRIDES: PiContextOverrideMap = Object.freeze({
  'openai-codex': Object.freeze(Object.fromEntries([
    'gpt-5.6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra',
    'gpt-6-astra', 'gpt-6-luna', 'gpt-6-sol',
    'gpt-6.1-sol', 'gpt-6.1-terra',
    'gpt-6.2-astra', 'gpt-6.2-sol',
  ].map(id => [id, CODEX_EXTENDED_CONTEXT_WINDOW]))),
});

let configuredOverrides: PiContextOverrideMap = DEFAULT_PI_CONTEXT_OVERRIDES;

/** Replace the override map (a host or a test). Pass nothing to go back to the default map. */
export function setPiContextOverrides(map?: PiContextOverrideMap): void {
  configuredOverrides = map ?? DEFAULT_PI_CONTEXT_OVERRIDES;
}

export function getPiContextOverrides(): PiContextOverrideMap {
  return configuredOverrides;
}

function gateOn(env: Record<string, string | undefined>): boolean {
  return env[CODEX_EXTENDED_CONTEXT_ENV] === '1';
}

/**
 * The window to use for `provider/modelId`, or undefined to keep the catalog's. Never lowers a window:
 * an override at or below the catalog value is ignored, as the patch did.
 */
export function resolvePiContextWindowOverride(
  provider: string | undefined,
  modelId: string,
  catalogWindow: number | undefined,
  env: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env : {},
  map: PiContextOverrideMap = configuredOverrides,
): number | undefined {
  if (!provider || !gateOn(env)) return undefined;
  const bareId = modelId.startsWith('pi/') ? modelId.slice(3) : modelId;
  const window = map[provider]?.[bareId];
  if (typeof window !== 'number' || !Number.isFinite(window) || window <= 0) return undefined;
  if (typeof catalogWindow === 'number' && catalogWindow >= window) return undefined;
  return window;
}

/** `model` with its override applied, as a copy. The same object when nothing applies. */
export function withPiContextOverride<T extends { id: string; provider?: string; contextWindow?: number }>(
  model: T,
  env?: Record<string, string | undefined>,
  map?: PiContextOverrideMap,
): T {
  const window = resolvePiContextWindowOverride(model.provider, model.id, model.contextWindow, env, map);
  return window === undefined ? model : { ...model, contextWindow: window };
}
