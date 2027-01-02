import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const fixture = fileURLToPath(new URL('./app-server', import.meta.url));
test('synthetic Codex turn correlates approval, interruption and process exit', { timeout: 5000 }, async () => {
  const child = spawn(process.execPath, [fixture], { stdio: ['pipe', 'pipe', 'pipe'], env: {} });
  const messages = [], events = [];
  let wake = () => {};
  for (const [stream, target] of [[child.stdout, messages], [child.stderr, events]]) {
    createInterface({ input: stream }).on('line', line => { target.push(JSON.parse(line)); wake(); });
  }
  const wait = async predicate => {
    const deadline = Date.now() + 3000;
    while (!predicate()) {
      assert.ok(Date.now() < deadline, 'timed out waiting for fixture');
      await new Promise(resolve => { const timer = setTimeout(resolve, 50); wake = () => { clearTimeout(timer); resolve(); }; });
    }
  };
  const send = message => child.stdin.write(JSON.stringify(message) + '\n');
  try {
    send({ id: 1, method: 'initialize', params: {} });
    await wait(() => messages.some(m => m.id === 1));
    send({ method: 'initialized' });
    send({ id: 2, method: 'thread/start', params: {} });
    await wait(() => messages.some(m => m.id === 2));
    send({ id: 3, method: 'turn/start', params: { threadId: 'fixture-thread', input: [{ type: 'text', text: 'synthetic' }] } });
    await wait(() => messages.some(m => m.id === 'fixture-approval'));
    const approval = messages.find(m => m.id === 'fixture-approval');
    assert.equal(approval.params.turnId, 'fixture-turn');
    send({ id: 'fixture-approval', result: { decision: 'decline' } });
    await wait(() => events.some(e => e.type === 'permission-response'));
    send({ id: 4, method: 'turn/interrupt', params: { threadId: 'fixture-thread', turnId: 'wrong' } });
    await wait(() => messages.some(m => m.id === 4));
    assert.equal(messages.find(m => m.id === 4).error.code, -32600);
    send({ id: 5, method: 'turn/interrupt', params: { threadId: 'fixture-thread', turnId: 'fixture-turn' } });
    await wait(() => messages.some(m => m.method === 'turn/completed'));
    assert.deepEqual(messages.find(m => m.method === 'turn/completed').params.turn, { id: 'fixture-turn', status: 'interrupted' });
    child.stdin.end();
    const [code, signal] = await new Promise(resolve => child.once('close', (...args) => resolve(args)));
    assert.equal(code, 0); assert.equal(signal, null);
    assert.deepEqual(events.map(e => e.type), ['turn-started', 'permission-response', 'turn-interrupted', 'stdin-closed']);
    assert.deepEqual(events.slice(0, 3).map(e => e.turnId), ['fixture-turn', 'fixture-turn', 'fixture-turn']);
    assert.equal(events[1].decision, 'decline');
  } finally { if (child.exitCode === null) child.kill(); }
});
