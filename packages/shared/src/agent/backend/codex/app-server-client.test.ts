import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexAppServerClient, type CodexAppServerOptions } from './app-server-client.ts';

let home: string | undefined;
let client: CodexAppServerClient | undefined;

async function bounded<T>(promise: Promise<T>, phase: string, timeoutMs = 4000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Fixture timed out during ${phase}`)), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}

afterEach(async () => {
  try {
    if (client) await bounded(client.closeAndWait(), 'child drain');
    if (home) rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } finally {
    client = undefined;
    home = undefined;
  }
});

async function startFixture(disabledFeatures?: readonly string[], onServerRequest?: import("./app-server-client.ts").CodexServerRequestHandler,
  windowsDirect?: Omit<NonNullable<CodexAppServerOptions['windowsDirect']>, 'command'>,
  onSpawn?: CodexAppServerOptions['onSpawn'], waitForInitialized = false) {
  home = mkdtempSync(join(tmpdir(), 'craft-codex-rpc-test-'));
  // Exercise Node's stdio behavior on the Windows runner, the same API the
  // embedded Electron process uses. The fixture is a normal script, not Codex.
  const executable = process.platform === 'win32' || waitForInitialized ? Bun.which('node') : process.execPath;
  if (!executable) throw new Error('The Codex stdio fixture requires Node.');
  writeFileSync(join(home, 'app-server'), String.raw`
const { createInterface } = require('node:readline');
const { appendFileSync } = require('node:fs');
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
let initialized = false;
let checkId;
const seenMethods = [];
createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  const { id, method, params } = message;
  if (method) seenMethods.push(method);
  if (method === 'initialize') send({ id, result: {} });
  if (method === 'initialized') { initialized = true; if (${waitForInitialized}) send({ method: 'fixture/initialized', params: {} }); }
  if (id === 'approval-id') {
    appendFileSync('approval-replies', JSON.stringify(message) + '\n');
    send({ id: checkId, result: {
      initialized, denied: message.error?.code === -32601, home: process.env.CODEX_HOME,
    } });
  }
  if (method === 'turn/start') send({ id, result: 'turn accepted' });
  if ((method === 'model/list' || method === 'account/read') && params?.fixture === 'check') {
    checkId = id;
    send({ id: 'approval-id', method: 'item/permissions/requestApproval', params: {} });
  } else if (method === 'model/list' && params?.fixture === 'fail') {
    appendFileSync('fixture-controls', 'fail\n');
    send({ id, error: { code: -32602, message: 'fixture unredacted secret' } });
  } else if (method === 'model/list' && params?.fixture === 'notify') {
    appendFileSync('fixture-controls', 'notify\n');
    const msg = JSON.stringify({ method: 'fixture/event', params: { ok: true } });
    process.stdout.write(msg.slice(0, 8));
    setTimeout(() => { process.stdout.write(msg.slice(8) + '\n'); send({ id, result: true }); }, 5);
  } else if (method === 'model/list' && params?.fixture === 'bad-line') {
    appendFileSync('fixture-controls', 'bad-line\n');
    console.log('not a JSON line');
  } else if (method === 'model/list' && params?.fixture === 'argv') {
    send({ id, result: ['app-server', ...process.argv.slice(2)] });
  } else if (method === 'model/list' && params?.fixture === 'seen') {
    send({ id, result: seenMethods });
  } else if (['account/read', 'account/login/start', 'account/login/cancel', 'account/logout', 'account/rateLimits/read', 'model/list', 'turn/interrupt', 'thread/unsubscribe', 'thread/backgroundTerminals/clean'].includes(method)) {
    send({ id, result: method });
  }
});
`);
  const initialized = Promise.withResolvers<void>();
  const startAbort = new AbortController();
  const startTimer = waitForInitialized ? setTimeout(() => startAbort.abort(), 6000) : undefined;
  let started: CodexAppServerClient;
  try {
    started = await CodexAppServerClient.start({
      executable, cwd: home, env: { CODEX_HOME: home, ...(process.env.SystemRoot && { SystemRoot: process.env.SystemRoot }) },
      disabledFeatures, onServerRequest, signal: waitForInitialized ? startAbort.signal : undefined,
      onSpawn: instance => {
        client = instance;
        instance.onNotification(method => { if (method === 'fixture/initialized') initialized.resolve(); });
        onSpawn?.(instance);
      },
      windowsDirect: windowsDirect && { ...windowsDirect, command: args => ({ executable, args: [...args] }) },
    });
  } finally { clearTimeout(startTimer); }
  if (waitForInitialized) await bounded(initialized.promise, 'child initialized');
  return started;
}

for (const state of ['current', 'revoked', 'throws'] as const) {
  for (const outcome of ['success', 'error'] as const) {
    test(`direct ${outcome} callback counts every pipe write when authority ${state}`, async () => {
      const entered = Promise.withResolvers<void>();
      const deferred = Promise.withResolvers<unknown>();
      let current = true, boundary = false;
      const counts = { requests: 0, replies: 0, notifications: 0, bytes: 0 };
      const rpc = await startFixture(undefined, () => { entered.resolve(); return deferred.promise; }, {
        operation: 'turn', isCurrent: () => {
          if (!current && state === 'throws') throw new Error('synthetic authority failure');
          return current;
        },
      }, instance => {
        const stdin = (instance as any).child.stdin as import('node:stream').Writable;
        const write = stdin.write.bind(stdin);
        stdin.write = ((data: string | Uint8Array, ...args: unknown[]) => {
          if (boundary) {
            const frame = JSON.parse(data.toString());
            counts.bytes += Buffer.byteLength(data);
            if (typeof frame.method === 'string') counts[frame.id === undefined ? 'notifications' : 'requests']++;
            else counts.replies++;
          }
          return (write as any)(data, ...args);
        }) as typeof stdin.write;
      }, true);
      const pending = rpc.request('account/read', { fixture: 'check' }).then(() => 'completed', () => 'refused');
      try {
        await bounded(entered.promise, 'approval callback entry');
        boundary = true;
        if (state !== 'current') current = false;
        if (outcome === 'success') deferred.resolve({});
        else deferred.reject(new Error('synthetic callback failure'));
        expect(await bounded(pending, 'approval response')).toBe(state === 'current' ? 'completed' : 'refused');
        expect(counts.requests).toBe(0);
        expect(counts.replies).toBe(state === 'current' ? 1 : 0);
        expect(counts.notifications).toBe(0);
        if (state === 'current') expect(counts.bytes).toBeGreaterThan(0);
        else expect(counts.bytes).toBe(0);
      } finally {
        deferred.resolve({});
        rpc.close();
        await bounded(pending, 'pending request cleanup');
      }
      // Each startup, callback, response and cleanup phase has its own shorter deadline.
    }, 22_000);
  }
}

test('a stalled approval response is bounded and its child is drained', async () => {
  const entered = Promise.withResolvers<void>();
  const deferred = Promise.withResolvers<unknown>();
  const rpc = await startFixture(undefined, () => { entered.resolve(); return deferred.promise; }, {
    operation: 'turn', isCurrent: () => true,
  }, undefined, true);
  const pending = rpc.request('account/read', { fixture: 'check' }).then(() => 'completed', () => 'refused');
  try {
    await bounded(entered.promise, 'approval callback entry');
    await expect(bounded(pending, 'approval response', 100)).rejects.toThrow('Fixture timed out during approval response');
  } finally {
    deferred.resolve({});
    rpc.close();
    expect(await bounded(pending, 'pending request cleanup')).toBe('refused');
    await bounded(rpc.exited, 'child drain');
  }
}, 22_000);

function fixtureControls() {
  try { return readFileSync(join(home!, 'fixture-controls'), 'utf8').trim(); }
  catch { return '(no fixture control received)'; }
}

test('initializes stdio, uses the supplied profile, and refuses server permission requests', async () => {
  const rpc = await startFixture();
  expect(await rpc.request('model/list', { fixture: 'check' })).toEqual({ initialized: true, denied: true, home });
});

test('server requests carry the actual stdio client identity', async () => {
  let origin: CodexAppServerClient | undefined;
  const rpc = await startFixture(undefined, (_method, _params, sender) => { origin = sender; return {}; });
  await rpc.request('model/list', { fixture: 'check' });
  expect(origin).toBe(rpc);
});

test('Windows refuses all operational and unknown requests before dispatch, including Execute, while allowing setup and cleanup', async () => {
  const rpc = await startFixture();
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const nativeWindows = process.platform === 'win32';
  const refusedMethods = ['thread/start', 'thread/resume', 'thread/fork', 'thread/compact/start', 'turn/start', 'command/exec', 'config/write', 'future/work'];
  try {
    if (!nativeWindows) Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    for (const method of refusedMethods) {
      await expect(rpc.request(method, { sandboxPolicy: { type: 'dangerFullAccess' } }, 100)).rejects.toThrow("ChatGPT Codex isn't available on Windows yet.");
    }
    for (const method of ['account/read', 'account/login/start', 'account/login/cancel', 'account/logout', 'account/rateLimits/read', 'model/list', 'turn/interrupt', 'thread/unsubscribe', 'thread/backgroundTerminals/clean']) {
      expect(await rpc.request(method, {})).toBe(method);
    }
    const seen = await rpc.request('model/list', { fixture: 'seen' }) as string[];
    for (const method of refusedMethods) expect(seen).not.toContain(method);
  } finally {
    if (!nativeWindows) Object.defineProperty(process, 'platform', original);
  }
});

test('macOS refuses native thread and turn work before dispatch while allowing unrelated RPCs', async () => {
  const rpc = await startFixture();
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const nativeMac = process.platform === 'darwin';
  const refusedMethods = ['thread/start', 'thread/resume', 'thread/fork', 'thread/compact/start', 'turn/start', 'command/exec', 'config/write', 'future/work'];
  try {
    if (!nativeMac) Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    for (const method of refusedMethods) {
      await expect(rpc.request(method, {}, 100)).rejects.toThrow('Private session isolation');
    }
    for (const method of ['account/read', 'account/login/start', 'account/login/cancel', 'account/logout', 'account/rateLimits/read', 'model/list']) {
      expect(await rpc.request(method, {})).toBe(method);
    }
    const seen = await rpc.request('model/list', { fixture: 'seen' }) as string[];
    for (const method of refusedMethods) expect(seen).not.toContain(method);
  } finally {
    if (!nativeMac) Object.defineProperty(process, 'platform', original);
  }
  if (!nativeMac && process.platform !== 'win32') {
    expect(await rpc.request('turn/start')).toBe('turn accepted');
  }
});

test('redacts arbitrary server error messages', async () => {
  const rpc = await startFixture();
  const error = await rpc.request('model/list', { fixture: 'fail' }, 2000).then(() => undefined, error => error);
  expect(error?.message, fixtureControls()).toBe('Codex model/list failed (RPC -32602)');
});

test('the direct account grant cannot send thread requests and closes on revocation', async () => {
  const authority = new AbortController();
  const rpc = await startFixture(undefined, undefined, {
    operation: 'account', signal: authority.signal,
    isCurrent: () => !authority.signal.aborted,
  });
  expect(await rpc.request('model/list')).toBe('model/list');
  await expect(rpc.request('thread/start')).rejects.toThrow('outside its live grant');
  await expect(rpc.request('turn/start')).rejects.toThrow('outside its live grant');
  expect(await rpc.request('model/list', { fixture: 'seen' })).toEqual(['initialize', 'initialized', 'model/list', 'model/list']);
  authority.abort();
  await rpc.exited;
  await expect(rpc.request('account/read')).rejects.toThrow('closed');
});

test('direct server request errors are returned while the grant remains current', async () => {
  const rpc = await startFixture(undefined, async () => { throw new Error('sensitive fixture'); }, {
    operation: 'turn', isCurrent: () => true,
  });
  expect(await rpc.request('account/read', { fixture: 'check' })).toMatchObject({ denied: false });
  const reply = JSON.parse(readFileSync(join(home!, 'approval-replies'), 'utf8'));
  expect(reply.error).toEqual({ code: -32603, message: 'Request failed' });
});

for (const failure of ['revoked', 'throws'] as const) {
  test(`direct async error reply is fenced when authority ${failure}`, async () => {
    const entered = Promise.withResolvers<void>();
    const deferred = Promise.withResolvers<never>();
    let current = true;
    const rpc = await startFixture(undefined, async () => {
      entered.resolve();
      return deferred.promise;
    }, {
      operation: 'turn', isCurrent: () => {
        if (!current && failure === 'throws') throw new Error('expired');
        return current;
      },
    });
    const pending = rpc.request('account/read', { fixture: 'check' }).catch(error => error);
    await entered.promise;
    current = false;
    deferred.reject(new Error('synthetic failure'));
    const result = await pending;
    expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).toBe('Codex app-server disconnected');
    await rpc.exited;
    expect(existsSync(join(home!, 'approval-replies'))).toBe(false);
  });
}

test('dispatches partial JSONL notifications and rejects responses on malformed input', async () => {
  const rpc = await startFixture();
  const received: unknown[] = [];
  const off = rpc.onNotification((method, params) => received.push([method, params]));
  const result = await rpc.request('model/list', { fixture: 'notify' }, 2000).then(value => value, error => error);
  expect(result, fixtureControls()).toBe(true);
  expect(received).toEqual([['fixture/event', { ok: true }]]);
  off();
  const error = await rpc.request('model/list', { fixture: 'bad-line' }, 2000).then(() => undefined, error => error);
  expect(error?.message, fixtureControls()).toBe('Codex app-server disconnected');
});

test('never resolves a global codex executable', async () => {
  await expect(CodexAppServerClient.start({ executable: 'codex', cwd: tmpdir(), env: {} })).rejects.toThrow('absolute paths');
});

test('passes disabled features as --disable flags before the stdio listener', async () => {
  const rpc = await startFixture(['plugins', 'remote_plugin']);
  expect(await rpc.request('model/list', { fixture: 'argv' })).toEqual([
    'app-server', '--disable', 'plugins', '--disable', 'remote_plugin', '--listen', 'stdio://',
  ]);
});

test('rejects malformed feature names before spawning', async () => {
  await expect(CodexAppServerClient.start({
    executable: process.execPath, cwd: tmpdir(), env: {}, disabledFeatures: ['plugins --enable x'],
  })).rejects.toThrow('Invalid Codex feature name');
});

test('an aborted start rejects only after the process has exited', async () => {
  home = mkdtempSync(join(tmpdir(), 'craft-codex-rpc-test-'));
  const executable = process.execPath;
  const pidFile = join(home, 'pid');
  // Never answers initialize; ignores SIGTERM for a moment so the exit is observably later.
  writeFileSync(join(home, 'app-server'), String.raw`
import { writeFileSync } from 'node:fs';
process.on('SIGTERM', () => setTimeout(() => process.exit(0), 200));
writeFileSync(process.env.PID_FILE, String(process.pid));
setInterval(() => {}, 1000);
`);
  const abort = new AbortController();
  const start = CodexAppServerClient.start({ executable, cwd: home, env: { PID_FILE: pidFile, ...(process.env.SystemRoot && { SystemRoot: process.env.SystemRoot }) }, signal: abort.signal });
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
