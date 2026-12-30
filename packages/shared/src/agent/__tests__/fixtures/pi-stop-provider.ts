import { AgentSession } from '@earendil-works/pi-coding-agent';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.env.CRAFT_SESSION_DIR!;
const proto = AgentSession.prototype as any;
const prepare = proto._prepareRun;
let first = true;
proto._prepareRun = async function (...args: any[]) {
  const result = await prepare.apply(this, args);
  if (first) {
    first = false;
    writeFileSync(join(dir, 'prepared'), 'yes');
    while (!existsSync(join(dir, 'release'))) await Bun.sleep(10);
  }
  return result;
};
const abort = proto.abort;
proto.abort = function () {
  writeFileSync(join(dir, 'aborted'), 'yes');
  return abort.call(this);
};
const setThinkingLevel = proto.setThinkingLevel;
proto.setThinkingLevel = function (level: string) {
  const result = setThinkingLevel.call(this, level);
  if (level === 'off') writeFileSync(join(dir, 'next-received'), 'yes');
  return result;
};

globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  if (!url.startsWith('https://llm.example.com/')) throw new Error('Unexpected network request');
  const body = input instanceof Request ? await input.clone().text() : String(init?.body ?? '');
  appendFileSync(join(dir, 'requests'), `${body}\n`);
  const base = { id: 'fixture', object: 'chat.completion.chunk', created: 0, model: 'endpoint-model' };
  return new Response([
    { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n', {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}, { preconnect: () => { throw new Error('Unexpected preconnect'); } }) as typeof fetch;
