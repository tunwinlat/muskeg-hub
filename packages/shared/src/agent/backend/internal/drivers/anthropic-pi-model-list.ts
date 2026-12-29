import type { ModelDefinition } from '../../../../config/models.ts';

/** Only direct Anthropic API-key connections use this endpoint. */
export async function listAnthropicPiModels(key: string, timeoutMs: number, catalog: ModelDefinition[] = []): Promise<ModelDefinition[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const cursors = new Set<string>();
  const models: ModelDefinition[] = [];
  const known = new Map(catalog.map(model => [model.id, model]));
  const seen = new Set<string>();
  try {
    let after: string | undefined;
    for (let page = 0; page < 100; page++) {
      const url = new URL('https://api.anthropic.com/v1/models');
      url.searchParams.set('limit', '1000');
      if (after) url.searchParams.set('after_id', after);
      const response = await fetch(url, {
        headers: { 'x-api-key': key, 'anthropic-version': '2026-10-21' },
        redirect: 'error', signal: controller.signal,
      });
      if (!response.ok) throw new Error(`Anthropic model list failed (${response.status})`);
      const value = await response.json() as any;
      if (!value || !Array.isArray(value.data) || typeof value.has_more !== 'boolean') throw new Error('Invalid Anthropic model list');
      if (seen.size + value.data.length > 10_000) throw new Error('Anthropic model list exceeded size limit');
      for (const m of value.data) {
        if (m?.type !== 'model' || typeof m.id !== 'string' || seen.has(m.id) ||
            (m.lifecycle !== 'active' && m.lifecycle !== 'deprecated')) continue;
        seen.add(m.id);
        const bundled = known.get(`pi/${m.id}`);
        if (bundled) { models.push(bundled); continue; }
        // Current documented Claude lines support messages and ordinary tool use.
        // Null or incomplete capability records cannot establish a safe runtime model.
        if (m.lifecycle !== 'active' ||
            !['opus', 'sonnet', 'haiku', 'fable', 'mythos'].includes(m.line) ||
            typeof m.id !== 'string' || !/^[a-zA-Z0-9._-]{1,200}$/.test(m.id) ||
            typeof m.display_name !== 'string' || !m.display_name || m.display_name.length > 256 ||
            !Number.isSafeInteger(m.max_input_tokens) || m.max_input_tokens <= 0 ||
            !Number.isSafeInteger(m.max_tokens) || m.max_tokens <= 0 ||
            typeof m.capabilities?.image_input?.supported !== 'boolean' ||
            m.capabilities?.thinking?.types?.disabled?.supported !== true) continue;
        models.push({
          id: `pi/${m.id}`, name: m.display_name, shortName: m.display_name,
          description: 'Anthropic model via Muskeg Hub Backend', provider: 'pi',
          contextWindow: m.max_input_tokens, supportsThinking: false,
          supportsImages: m.capabilities.image_input.supported,
          piRuntime: { api: 'anthropic-messages', maxTokens: m.max_tokens, supportsImages: m.capabilities.image_input.supported },
        });
      }
      if (!value.has_more) return models;
      if (typeof value.last_id !== 'string' || !value.last_id || cursors.has(value.last_id)) throw new Error('Invalid Anthropic model cursor');
      cursors.add(value.last_id);
      after = value.last_id;
    }
    throw new Error('Anthropic model list exceeded page limit');
  } finally { clearTimeout(timer); }
}
