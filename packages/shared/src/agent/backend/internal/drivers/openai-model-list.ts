import type { ModelDefinition } from '../../../../config/models.ts';

/** OpenAI's list has no protocol or capability metadata: intersect it with the SDK catalog. */
export async function listOpenAiChatModels(
  apiKey: string,
  catalog: ModelDefinition[],
  timeoutMs: number,
): Promise<ModelDefinition[]> {
  const known = new Set<string>();
  const cursors = new Set<string>();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let after: string | undefined;
    for (let page = 0; page < 100; page++) {
      const url = new URL('https://api.openai.com/v1/models');
      if (after) url.searchParams.set('after', after);
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: controller.signal,
        redirect: 'error',
      });
      if (!response.ok) throw new Error(`OpenAI model list failed (${response.status})`);
      const result: unknown = await response.json();
      if (!result || typeof result !== 'object') throw new Error('Invalid OpenAI model list');
      const data = result as { data?: unknown; has_more?: unknown; last_id?: unknown };
      if (!Array.isArray(data.data) || (data.has_more !== undefined && typeof data.has_more !== 'boolean')) {
        throw new Error('Invalid OpenAI model list');
      }
      if (known.size + data.data.length > 100_000) throw new Error('OpenAI model list exceeded size limit');
      for (const model of data.data) {
        if (!model || typeof model.id !== 'string' || model.object !== 'model') throw new Error('Invalid OpenAI model entry');
        known.add(model.id);
      }
      if (!data.has_more) return catalog.filter(model => known.has(model.id.replace(/^pi\//, '')));
      if (typeof data.last_id !== 'string' || !data.last_id || cursors.has(data.last_id)) throw new Error('Invalid OpenAI model cursor');
      cursors.add(data.last_id);
      after = data.last_id;
    }
    throw new Error('OpenAI model list exceeded page limit');
  } finally {
    clearTimeout(timer);
  }
}
