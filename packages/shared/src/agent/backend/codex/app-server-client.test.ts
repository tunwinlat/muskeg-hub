import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexAppServerClient } from './app-server-client.ts';

let home: string | undefined;
let client: CodexAppServerClient | undefined;

afterEach(() => {
  client?.close();
  if (home) rmSync(home, { recursive: true, force: true });
  client = undefined;
  home = undefined;
});

async function startFixture(disabledFeatures?: readonly string[]) {
  home = mkdtempSync(join(tmpdir(), 'craft-codex-rpc-test-'));
  const executable = join(home, 'codex');
  writeFileSync(executable, `#!${process.execPath}\n${String.raw`
import { createInterface } from 'node:readline';
const send = value => console.log(JSON.stringify(value));
let initialized = false;
let checkId;
const seen = [];
createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  const { id, method } = message;
  if (method) seen.push(method);
  if (method === 'initialize') send({ id, result: {} });
  if (method === 'initialized') initialized = true;
  if (method === 'check') {
    checkId = id;
    send({ id: 'approval-id', method: 'item/permissions/requestApproval', params: {} });
  }
  if (id === 'approval-id') send({ id: checkId, result: {
    initialized, denied: message.error?.code === -32601, home: process.env.CODEX_HOME,
  } });
  if (method === 'fail') send({ id, error: { code: -32602, message: 'fixture unredacted secret' } });
  if (method === 'notify') {
    const msg = JSON.stringify({ method: 'fixture/event', params: { ok: true } });
    process.stdout.write(msg.slice(0, 8));
    setTimeout(() => { process.stdout.write(msg.slice(8) + '\n'); send({ id, result: true }); }, 5);
  }
  if (method === 'bad-line') console.log('not a JSON line');
  if (method === 'argv') send({ id, result: process.argv.slice(2) });
  if (method === 'turn/start') send({ id, result: 'turn accepted' });
  if (method === 'model/list' && message.params?.fixtureSeen) send({ id, result: seen });
  else if (['account/read', 'account/login/start', 'account/login/cancel', 'account/logout', 'account/rateLimits/read', 'model/list'].includes(method)) send({ id, result: method });
});
`}`, { mode: 0o700 });
  client = await CodexAppServerClient.start({ executable, cwd: home, env: { CODEX_HOME: home }, disabledFeatures });
  return client;
}

test('initializes stdio, uses the supplied profile, and refuses server permission requests', async () => {
  const rpc = await startFixture();
  expect(await rpc.request('check')).toEqual({ initialized: true, denied: true, home });
});

test('macOS refuses native thread and turn work before dispatch while allowing unrelated RPCs', async () => {
  const rpc = await startFixture();
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    for (const method of ['thread/start', 'thread/resume', 'thread/fork', 'thread/compact/start', 'turn/start', 'command/exec', 'config/write', 'future/work']) {
      await expect(rpc.request(method, {}, 100)).rejects.toThrow('Private session isolation');
    }
    for (const method of ['account/read', 'account/login/start', 'account/login/cancel', 'account/logout', 'account/rateLimits/read', 'model/list']) {
      expect(await rpc.request(method, {})).toBe(method);
    }
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
  if (process.platform !== 'darwin') {
    expect(await rpc.request('turn/start')).toBe('turn accepted');
  }
});

test.skipIf(process.platform !== 'darwin')('native macOS transport refuses work before child dispatch', async () => {
  const rpc = await startFixture();
  expect(await rpc.request('account/read', {})).toBe('account/read');
  expect(await rpc.request('model/list', {})).toBe('model/list');
  const refused = ['thread/start', 'thread/resume', 'thread/fork', 'thread/compact/start', 'turn/start', 'command/exec', 'config/write', 'future/work'];
  for (const method of refused) {
    await expect(rpc.request(method, {}, 100)).rejects.toThrow('Private session isolation');
  }
  const seen = await rpc.request('model/list', { fixtureSeen: true }) as string[];
  expect(seen).toContain('account/read');
  expect(seen.filter(method => method === 'model/list')).toHaveLength(2);
  for (const method of refused) expect(seen).not.toContain(method);
});

test('redacts arbitrary server error messages', async () => {
  const rpc = await startFixture();
  await expect(rpc.request('fail')).rejects.toThrow('Codex fail failed (RPC -32602)');
});

test('dispatches partial JSONL notifications and rejects responses on malformed input', async () => {
  const rpc = await startFixture();
  const received: unknown[] = [];
  const off = rpc.onNotification((method, params) => received.push([method, params]));
  expect(await rpc.request('notify')).toBe(true);
  expect(received).toEqual([['fixture/event', { ok: true }]]);
  off();
  await expect(rpc.request('bad-line')).rejects.toThrow('Codex app-server disconnected');
});

test('never resolves a global codex executable', async () => {
  await expect(CodexAppServerClient.start({ executable: 'codex', cwd: tmpdir(), env: {} })).rejects.toThrow('absolute paths');
});

test('passes disabled features as --disable flags before the stdio listener', async () => {
  const rpc = await startFixture(['plugins', 'remote_plugin']);
  expect(await rpc.request('argv')).toEqual([
    'app-server', '--disable', 'plugins', '--disable', 'remote_plugin', '--listen', 'stdio://',
  ]);
});

test('rejects malformed feature names before spawning', async () => {
  await expect(CodexAppServerClient.start({
    executable: '/bin/false', cwd: tmpdir(), env: {}, disabledFeatures: ['plugins --enable x'],
  })).rejects.toThrow('Invalid Codex feature name');
});

test('an aborted start rejects only after the process has exited', async () => {
  home = mkdtempSync(join(tmpdir(), 'craft-codex-rpc-test-'));
  const executable = join(home, 'codex');
  const pidFile = join(home, 'pid');
  // Never answers initialize; ignores SIGTERM for a moment so the exit is observably later.
  writeFileSync(executable, `#!${process.execPath}\n${String.raw`
import { writeFileSync } from 'node:fs';
process.on('SIGTERM', () => setTimeout(() => process.exit(0), 200));
writeFileSync(process.env.PID_FILE, String(process.pid));
setInterval(() => {}, 1000);
`}`, { mode: 0o700 });
  const abort = new AbortController();
  const start = CodexAppServerClient.start({ executable, cwd: home, env: { PID_FILE: pidFile }, signal: abort.signal });
  let pid = 0;
  for (let i = 0; i < 300 && !pid; i++) {
    await new Promise(r => setTimeout(r, 10));
    try { pid = Number(readFileSync(pidFile, 'utf8')) || 0; } catch { /* not yet */ }
  }
  expect(pid).toBeGreaterThan(0);
  abort.abort();
  await expect(start).rejects.toThrow();
  expect(() => process.kill(pid, 0)).toThrow(); // already gone, not just signalled
});
