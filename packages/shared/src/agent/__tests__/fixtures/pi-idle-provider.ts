import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Offline provider for the PiAgent lifecycle integration. Reject all other traffic.
const fetchFixture = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  if (!url.startsWith('https://llm.example.com/')) throw new Error(`Unexpected network request: ${url}`);
  const raw = input instanceof Request ? await input.clone().text() : String(init?.body ?? '');
  const body = JSON.parse(raw);
  const messages = body.messages as Array<{ role: string; content: unknown }>;
  const has = (marker: string) => messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes(marker));
  if (has('hold marker')) {
    const dir = process.env.CRAFT_SESSION_DIR!;
    writeFileSync(join(dir, 'fixture-started'), 'started');
    while (!existsSync(join(dir, 'fixture-release'))) await new Promise(resolve => setTimeout(resolve, 20));
  }
  const text = has('second marker') ? (has('first marker') ? 'saw first marker' : 'lost first marker') : 'first reply';
  const base = { id: 'fixture', object: 'chat.completion.chunk', created: 0, model: 'endpoint-model' };
  const chunks = [
    { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ];
  return new Response(chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n', {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}, { preconnect: () => { throw new Error('Unexpected preconnect'); } }) as typeof fetch;
globalThis.fetch = fetchFixture;
export {};
