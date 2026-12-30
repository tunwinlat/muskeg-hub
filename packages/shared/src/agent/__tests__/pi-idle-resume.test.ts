import { afterAll, afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentEvent } from '@craft-agent/core/types';
import type { BackendConfig } from '../backend/types.ts';

// The production startup initializes defaults before constructing an agent. Keep this
// test self-contained, including on hosted Windows runners with no app profile.
const previousConfigDir = process.env.CRAFT_CONFIG_DIR;
const configDir = mkdtempSync(join(tmpdir(), 'pi-idle-profile-'));
process.env.CRAFT_CONFIG_DIR = configDir;
(await import('../../config/storage.ts')).ensureConfigDir();
const { PiAgent } = await import('../pi-agent.ts');
type PiAgent = InstanceType<typeof PiAgent>;

afterAll(() => {
  if (previousConfigDir === undefined) delete process.env.CRAFT_CONFIG_DIR;
  else process.env.CRAFT_CONFIG_DIR = previousConfigDir;
  rmSync(configDir, { recursive: true, force: true });
});

const timeout = 20_000;
const roots: string[] = [];
const agents: PiAgent[] = [];
const children: Array<import('node:child_process').ChildProcess> = [];

async function until(label: string, predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

afterEach(async () => {
  for (const agent of agents.splice(0)) {
    const child = (agent as any).subprocess;
    if (child && !children.includes(child)) children.push(child);
    agent.destroy();
  }
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await until('child exit during cleanup', () => child.exitCode !== null || child.signalCode !== null);
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function createAgent(idleMs = 250): PiAgent {
  const root = mkdtempSync(join(tmpdir(), 'pi-idle-resume-'));
  roots.push(root);
  mkdirSync(join(root, 'sessions', 'session-test'), { recursive: true });
  const config: BackendConfig = {
    provider: 'pi', providerType: 'pi_compat', authType: 'api_key_with_endpoint',
    model: 'endpoint-model', isHeadless: true,
    workspace: { id: 'ws-test', name: 'Test', rootPath: root } as any,
    session: { id: 'session-test', workspaceRootPath: root, createdAt: Date.now(), lastUsedAt: Date.now() } as any,
    runtime: {
      paths: {
        node: process.execPath,
        piServer: join(import.meta.dir, '../../../../pi-agent-server/src/index.ts'),
        interceptor: join(import.meta.dir, 'fixtures/pi-idle-provider.ts'),
      },
      piAuthProvider: 'openai', baseUrl: 'https://llm.example.com/v1',
      customEndpoint: { api: 'openai-completions' }, customModels: ['endpoint-model'],
    },
  };
  const agent = new PiAgent(config);
  agents.push(agent);
  (agent as any).idleShutdownMs = idleMs;
  // Synthetic credential only; the preload blocks all non-fixture requests.
  (agent as any).getPiAuth = async () => ({ provider: 'openai', credential: { type: 'api_key', key: 'fixture-key' } });
  return agent;
}

async function collect(agent: PiAgent, message: string) {
  const events: AgentEvent[] = [];
  const run = (async () => { for await (const event of agent.chat(message)) events.push(event); })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([run, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Turn ${message} timed out: ${JSON.stringify(events)}\n${agent.getRecentStderr()}`)), timeout);
    })]);
  } finally { if (timer) clearTimeout(timer); }
  return events;
}

describe('PiAgent real subprocess session continuity', () => {
  it('does not dispatch a stopped prompt and accepts the next prompt immediately', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pi-stop-'));
    roots.push(root);
    const session = join(root, 'sessions', 'test');
    mkdirSync(session, { recursive: true });
    const child = Bun.spawn([
      process.execPath, '--no-env-file', '--preload', join(import.meta.dir, 'fixtures/pi-stop-provider.ts'),
      join(import.meta.dir, '../../../../pi-agent-server/src/index.ts'),
    ], {
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
        HOME: root, USERPROFILE: root, TMPDIR: root, TEMP: root, TMP: root,
        CRAFT_CONFIG_DIR: join(root, 'config'), CRAFT_SESSION_DIR: session,
      },
      stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
    });
    const lines: any[] = [];
    let stderr = '';
    const read = async (stream: ReadableStream<Uint8Array>, consume: (s: string) => void) => {
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const result = await reader.read();
        if (result.done) break;
        consume(decoder.decode(result.value, { stream: true }));
      }
    };
    let pending = '';
    void read(child.stdout, chunk => {
      pending += chunk;
      const parts = pending.split('\n');
      pending = parts.pop()!;
      for (const line of parts) { try { lines.push(JSON.parse(line)); } catch {} }
    });
    void read(child.stderr, chunk => { stderr += chunk; });
    const send = (message: object) => { child.stdin.write(`${JSON.stringify(message)}\n`); child.stdin.flush(); };
    const wait = async (label: string, predicate: () => boolean) => {
      await until(`${label}; stderr: ${stderr}`, () => predicate() || child.exitCode !== null);
      if (!predicate()) throw new Error(`Child exited waiting for ${label}: ${stderr}`);
    };
    try {
      send({ type: 'init', model: 'endpoint-model', cwd: root, thinkingLevel: 'low', workspaceRootPath: root,
        sessionId: 'test', sessionPath: session, workingDirectory: root, plansFolderPath: join(root, 'plans'),
        providerType: 'pi_compat', authType: 'api_key_with_endpoint', piAuthProvider: 'openai',
        piAuth: { provider: 'openai', credential: { type: 'api_key', key: 'fixture-key' } },
        baseUrl: 'https://llm.example.com/v1', customEndpoint: { api: 'openai-completions' }, customModels: ['endpoint-model'] });
      await wait('ready', () => lines.some(x => x.type === 'ready'));
      send({ type: 'prompt', id: '1', message: 'stopped marker', systemPrompt: 'test' });
      await wait('SDK preparation', () => existsSync(join(session, 'prepared')));
      send({ type: 'abort' });
      await wait('abort', () => existsSync(join(session, 'aborted')));
      send({ type: 'prompt', id: '2', message: 'future marker', systemPrompt: 'test' });
      send({ type: 'set_thinking_level', level: 'off' });
      await wait('next prompt received', () => existsSync(join(session, 'next-received')));
      expect(existsSync(join(session, 'requests'))).toBe(false);
      writeFileSync(join(session, 'release'), 'yes');
      await wait('future completion', () => lines.some(x => x.type === 'event' && x.event.type === 'agent_end'));
      const requests = readFileSync(join(session, 'requests'), 'utf8').trim().split('\n');
      expect(requests).toHaveLength(1);
      expect(requests[0]).toContain('future marker');
      expect(requests[0]).not.toContain('stopped marker');
    } finally {
      child.kill();
      await child.exited;
    }
  }, timeout * 3);

  it('resumes the same persisted conversation after the idle timer exits the child', async () => {
    const agent = createAgent();
    const first = await collect(agent, 'first marker');
    expect(first).toContainEqual(expect.objectContaining({ type: 'text_complete', text: 'first reply' }));
    const sessionId = agent.getSessionId();
    expect(sessionId).toBeTruthy();
    const child = (agent as any).subprocess as import('node:child_process').ChildProcess;
    expect(child?.pid).toBeGreaterThan(0);
    children.push(child);
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    await Promise.race([exited, Bun.sleep(timeout).then(() => { throw new Error('First child did not exit'); })]);

    const second = await collect(agent, 'second marker');
    expect(second).toContainEqual(expect.objectContaining({ type: 'text_complete', text: 'saw first marker' }));
    expect(agent.getSessionId()).toBe(sessionId);
    const next = (agent as any).subprocess as import('node:child_process').ChildProcess;
    expect(next?.pid).toBeGreaterThan(0);
    expect(next).not.toBe(child);
    expect(next.pid).not.toBe(child.pid);
    children.push(next);
  }, timeout * 3);

  it('defers a shutdown request while a real child is streaming a turn', async () => {
    const agent = createAgent(60_000);
    const turn = collect(agent, 'hold marker');
    const dir = join(roots[roots.length - 1]!, 'sessions', 'session-test');
    await until('provider start', () => existsSync(join(dir, 'fixture-started')));
    const child = (agent as any).subprocess as import('node:child_process').ChildProcess;
    children.push(child);
    let output = '';
    child.stdout!.on('data', (data: Buffer) => { output += data.toString(); });
    child.stdin!.write(`${JSON.stringify({ type: 'shutdown_if_idle', id: 'streaming-offer' })}\n`);
    await until('idle shutdown refusal', () => output.split('\n').some(line => {
      try {
        const message = JSON.parse(line);
        return message.type === 'idle_shutdown_deferred' && message.id === 'streaming-offer';
      } catch { return false; }
    }));
    expect(child.exitCode).toBeNull();
    expect((agent as any)._isProcessing).toBe(true);
    writeFileSync(join(dir, 'fixture-release'), 'release');
    const events = await turn;
    expect(events).toContainEqual(expect.objectContaining({ type: 'text_complete', text: 'first reply' }));
    expect((agent as any).subprocess).toBe(child);
  }, timeout * 3);

  it('waits for the retiring child before starting a concurrent utility query', async () => {
    const agent = createAgent(60_000);
    await collect(agent, 'first marker');
    const journals = join(roots[roots.length - 1]!, 'sessions', 'session-test', '.pi-sessions');
    const originalJournals = readdirSync(journals).sort();
    expect(originalJournals).toHaveLength(1);
    const sessionId = agent.getSessionId();
    const oldChild = (agent as any).subprocess as import('node:child_process').ChildProcess;
    children.push(oldChild);
    (agent as any).offerIdleShutdown();
    const result = await agent.runMiniCompletion('utility marker');
    expect(result).toBe('first reply');
    expect(oldChild.exitCode !== null || oldChild.signalCode !== null).toBe(true);
    const replacement = (agent as any).subprocess as import('node:child_process').ChildProcess;
    expect(replacement).not.toBe(oldChild);
    children.push(replacement);
    let output = '';
    replacement.stdout!.on('data', (data: Buffer) => { output += data.toString(); });
    (agent as any).offerIdleShutdown();
    await until('replacement idle handshake and exit', () => replacement.exitCode !== null || replacement.signalCode !== null);
    expect(output).toContain('"type":"idle_shutdown_ready"');
    expect(replacement.exitCode).toBe(0);
    expect(agent.getSessionId()).toBe(sessionId);
    expect(readdirSync(journals).sort()).toEqual(originalJournals);
  }, timeout * 3);

  it('evicts the oldest idle child when the pool exceeds its limit', async () => {
    const previous = (PiAgent as any).MAX_IDLE_SUBPROCESSES;
    (PiAgent as any).MAX_IDLE_SUBPROCESSES = 2;
    try {
      const first = createAgent(60_000);
      await collect(first, 'first marker');
      const child = (first as any).subprocess as import('node:child_process').ChildProcess;
      children.push(child);
      await collect(createAgent(60_000), 'first marker');
      expect(child.exitCode).toBeNull();
      await collect(createAgent(60_000), 'first marker');
      await until('oldest idle child exit', () => child.exitCode !== null || child.signalCode !== null);
      expect((first as any).subprocess).toBeNull();
    } finally {
      (PiAgent as any).MAX_IDLE_SUBPROCESSES = previous;
    }
  }, timeout * 4);
});
