import { test, expect } from 'bun:test';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodexAppServerClient } from '../../../../packages/shared/src/agent/backend/codex/app-server-client.ts';

// Exercises the checked-in production stdio client against the synthetic peer, not an installed app.
test.skipIf(process.platform !== 'linux')('production client receives a synthetic completed turn and approval', async () => {
  const cwd = dirname(fileURLToPath(import.meta.url));
  let approval: unknown;
  const client = await CodexAppServerClient.start({ executable: process.execPath, cwd, env: {}, onServerRequest(method, params) {
    expect(method).toBe('item/commandExecution/requestApproval');
    approval = params;
    return { decision: 'decline' };
  } });
  try {
    const complete = new Promise<any>(resolve => client.onNotification((method, params) => {
      if (method === 'turn/completed') resolve(params);
    }));
    const thread = await client.request('thread/start', {}) as any;
    const turn = await client.request('turn/start', { threadId: thread.thread.id, input: [{ type: 'text', text: 'fixture-complete' }] }) as any;
    const done = await complete;
    expect(turn.turn.id).toBe('fixture-turn');
    expect((approval as any).turnId).toBe(turn.turn.id);
    expect(done).toEqual({ threadId: 'fixture-thread', turn: { id: 'fixture-turn', status: 'completed' } });
  } finally { await client.closeAndWait(); }
});
