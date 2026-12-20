import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { cleanupModeState } from '../mode-manager.ts';
import { permissionsConfigCache } from '../permissions-config.ts';
import { NativeCodexAgent, setNativeCodexHost } from '../native-codex-agent.ts';
import { PiAgent } from '../pi-agent.ts';
import { nativeCodexSessionHost, nativeCodexSupportsWorkerSessions, NATIVE_CODEX_WORKER_DISABLED_FEATURES } from '../backend/codex/session-runtime.ts';
import { getSessionToolProxyDefs } from '../backend/pi/session-tool-defs.ts';
import { setSessionRoleResolver, WORKER_SESSION_TOOLS } from '../session-role.ts';
import type { BackendConfig } from '../backend/types.ts';
import { CodexTurnEventMapper } from '../backend/codex/event-mapper.ts';
import { EventQueue } from '../backend/event-queue.ts';
import { createMockBackendConfig, createMockSession, createMockWorkspace } from './test-utils.ts';

// Team workers, R7 through each backend's own dispatch (not only the gate): a worker session is shown
// and can run only the worker allowlist of session tools, on Claude (the in-process MCP server),
// native Codex (the muskeg bridge, `mcp__muskeg__session__*` names) and Pi (the proxied call). And a
// native Codex worker session starts its app-server with the built-in sub-agents off.

const WORKER = 'worker-dispatch-worker';
const MEMBER = 'worker-dispatch-member';
const THREAD = '01a263b5-a144-7103-af44-1830a1c1b3e8';
const TURN = '01a263b5-a162-7e83-8f01-c164de4d9811';
const FORBIDDEN = ['spawn_session', 'create_task', 'send_agent_message', 'assign_team', 'delegate_to_member', 'create_page', 'browser_tool', 'archive_session', 'create_project', 'read_session'];

let dir: string;
const originalConfigDir = process.env.CRAFT_CONFIG_DIR;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'worker-dispatch-'));
  mkdirSync(join(dir, 'config', 'permissions'), { recursive: true });
  writeFileSync(join(dir, 'config', 'permissions', 'default.json'), JSON.stringify({
    version: '2026-09-27', allowedBashPatterns: [], allowedMcpPatterns: [], allowedApiEndpoints: [], allowedWritePaths: [],
  }));
  process.env.CRAFT_CONFIG_DIR = join(dir, 'config');
  permissionsConfigCache.clear();
  setSessionRoleResolver(id => (id === WORKER ? 'worker' : id === MEMBER ? 'delegated' : 'user'));
});

afterAll(() => {
  setSessionRoleResolver(null);
  if (originalConfigDir === undefined) delete process.env.CRAFT_CONFIG_DIR;
  else process.env.CRAFT_CONFIG_DIR = originalConfigDir;
  permissionsConfigCache.clear();
  rmSync(dir, { recursive: true, force: true });
});

const bare = (name: string) => name.replace(/^mcp__session__/, '');

describe('Claude: the in-process session tool server', () => {
  async function listTools(sessionId: string): Promise<string[]> {
    const { getSessionScopedTools } = await import('../session-scoped-tools.ts');
    const server = getSessionScopedTools(sessionId, join(dir, 'workspace'), 'ws') as unknown as { instance: { connect(t: unknown): Promise<void> } };
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.instance.connect(serverSide);
    const client = new Client({ name: 'test-cli', version: '0' });
    await client.connect(clientSide);
    const { tools } = await client.listTools();
    await client.close();
    return tools.map(t => t.name);
  }

  test('a worker session is given only the allowlist; a member session still gets the delegation tools', async () => {
    const worker = await listTools(WORKER);
    expect(worker.length).toBeGreaterThan(0);
    for (const name of worker) expect(WORKER_SESSION_TOOLS).toContain(name);
    for (const name of FORBIDDEN) expect(worker).not.toContain(name);
    expect(worker).toContain('transform_data');

    const member = await listTools(MEMBER);
    for (const name of ['spawn_session', 'assign_team', 'delegate_to_member']) expect(member).toContain(name);
  });
});

describe('Pi: the proxied tool set and its dispatch', () => {
  test('the tool definitions sent to the subprocess are the allowlist for a worker', () => {
    const worker = getSessionToolProxyDefs(undefined, { worker: true }).map(d => bare(d.name));
    for (const name of worker) expect(WORKER_SESSION_TOOLS).toContain(name);
    for (const name of FORBIDDEN) expect(worker).not.toContain(name);
    const all = getSessionToolProxyDefs().map(d => bare(d.name));
    for (const name of ['spawn_session', 'assign_team']) expect(all).toContain(name);
  });

  test('a proxied call to a tool off the list is refused in the backend even if the model names it', async () => {
    const config = {
      provider: 'pi',
      workspace: { id: 'ws-test', name: 'Test', rootPath: join(dir, 'workspace') },
      session: { id: WORKER, workspaceRootPath: join(dir, 'workspace'), createdAt: Date.now(), lastUsedAt: Date.now() },
      isHeadless: true,
      mcpPool: { getProxyToolDefs: () => [] },
    } as unknown as BackendConfig;
    const agent = new PiAgent(config);
    try {
      const route = (name: string) => (agent as any).routeToolCall(name, {}) as Promise<{ content: string; isError: boolean }>;
      for (const name of ['mcp__session__spawn_session', 'mcp__session__delegate_to_worker', 'mcp__session__browser_tool', 'mcp__session__create_task']) {
        const result = await route(name);
        expect(result.isError).toBe(true);
        expect(result.content).toMatch(/Worker sessions can't use/);
      }
    } finally {
      agent.destroy();
    }
  });
});

describe('native Codex: the muskeg bridge and the app-server features', () => {
  let profile: string;
  const agentFor = (sessionId: string) => {
    const workspace = createMockWorkspace({ rootPath: join(dir, 'workspace') });
    return new NativeCodexAgent(createMockBackendConfig({
      provider: 'codex', model: 'codex/gpt-6.2-sol', thinkingLevel: 'high', workspace,
      session: createMockSession({ id: sessionId, workspaceRootPath: workspace.rootPath, workingDirectory: join(dir, 'project') }),
    }));
  };
  const liveTurn = (agent: NativeCodexAgent) => {
    const internals = agent as unknown as { active: unknown; threadId: string | null };
    internals.threadId = THREAD;
    internals.active = {
      events: new EventQueue(), mapper: new CodexTurnEventMapper(THREAD, TURN), turnId: TURN, threadId: THREAD,
      early: [], stopped: false, settled: false, turnKnown: Promise.resolve(), markTurnKnown: () => {}, resolve: () => {},
    };
  };

  beforeEach(() => {
    profile = join(dir, `profile-${Math.random().toString(36).slice(2)}`);
    mkdirSync(profile);
    mkdirSync(join(dir, 'project'), { recursive: true });
    mkdirSync(join(dir, 'workspace', 'sessions', WORKER), { recursive: true });
    mkdirSync(join(dir, 'workspace', 'sessions', MEMBER), { recursive: true });
    // A stand-in `codex app-server`: logs its argv, answers initialize, ignores the rest
    const executable = join(dir, 'codex');
    writeFileSync(executable, `#!${process.execPath}
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
appendFileSync(process.env.CODEX_HOME + '/argv.jsonl', JSON.stringify(process.argv.slice(2)) + '\\n');
createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method) process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
});
`, { mode: 0o700 });
    setNativeCodexHost({ executable, profileDir: profile, pathDirs: [dir], disabledFeatures: ['plugins'], enabledFeatures: ['mcp_tool_list_changed'] });
  });
  afterEach(() => {
    setNativeCodexHost(undefined);
    cleanupModeState(WORKER);
    cleanupModeState(MEMBER);
  });

  const argvOfStarts = () => (existsSync(join(profile, 'argv.jsonl')) ? readFileSync(join(profile, 'argv.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as string[]) : []);

  test('a worker session starts its app-server with both sub-agent features off; another session does not', async () => {
    const worker = agentFor(WORKER);
    const member = agentFor(MEMBER);
    try {
      await (worker as any).ensureClient();
      await (member as any).ensureClient();
      const [workerArgv = [], memberArgv = []] = argvOfStarts();
      for (const feature of NATIVE_CODEX_WORKER_DISABLED_FEATURES) {
        expect(workerArgv.join(' ')).toContain(`--disable ${feature}`);
        expect(memberArgv.join(' ')).not.toContain(`--disable ${feature}`);
      }
      expect(workerArgv.join(' ')).toContain('--disable plugins'); // the host's own list is kept
    } finally {
      worker.destroy();
      member.destroy();
    }
  });

  test('the worker runtime prompt drops the sub-agent line', () => {
    const worker = agentFor(WORKER);
    const member = agentFor(MEMBER);
    const ordinary = agentFor('ordinary');
    try {
      const workerPrompt = (worker as any).buildDeveloperInstructions() as string;
      const memberPrompt = (member as any).buildDeveloperInstructions() as string;
      expect(memberPrompt).toContain('team delegation guidance');
      expect(memberPrompt).not.toContain('To delegate or parallelize work');
      expect((ordinary as any).buildDeveloperInstructions()).toContain('To delegate or parallelize work');
      expect(workerPrompt).not.toContain('built-in sub-agents');
      expect(workerPrompt).toContain('You are a team worker');
    } finally {
      worker.destroy();
      member.destroy();
      ordinary.destroy();
    }
  });

  test('a bridge call (mcp__muskeg__session__x → mcp__session__x) off the list is refused for a worker, in Execute too', async () => {
    const worker = agentFor(WORKER);
    worker.setPermissionMode('allow-all');
    try {
      liveTurn(worker);
      const bridge = (name: string) => (worker as unknown as { runBridgeTool(n: string, a: object, m?: object): Promise<{ text: string; isError: boolean }> })
        .runBridgeTool(name, {}, { callId: 'c', threadId: THREAD, 'x-codex-turn-metadata': { thread_id: THREAD, turn_id: TURN } });
      for (const name of ['session__spawn_session', 'session__delegate_to_worker', 'session__create_task', 'session__browser_tool']) {
        const result = await bridge(name);
        expect(result.isError).toBe(true);
        expect(result.text).toMatch(/Worker sessions can't use/);
      }
      // the tool list the bridge serves is the allowlist
      const listed = ((worker as any).availableTools() as Array<{ name: string }>).map(t => bare(t.name));
      for (const name of FORBIDDEN) expect(listed).not.toContain(name);
    } finally {
      worker.destroy();
    }
  });

  test('pure helpers: the session host and the support check', () => {
    const host = { executable: '/x/codex', profileDir: '/x/p', pathDirs: ['/x'], disabledFeatures: ['plugins'], enabledFeatures: ['multi_agent_v2', 'mcp_tool_list_changed'] };
    expect(nativeCodexSessionHost(host)).toBe(host);
    const worker = nativeCodexSessionHost(host, { worker: true, extraDisabled: ['image_generation'] });
    expect(worker.disabledFeatures).toEqual(['plugins', 'image_generation', 'multi_agent', 'multi_agent_v2']);
    expect(worker.enabledFeatures).toEqual(['mcp_tool_list_changed']); // never enabled again for a worker
    expect(nativeCodexSupportsWorkerSessions()).toEqual({ ok: true });
    setNativeCodexHost(undefined);
    expect(nativeCodexSupportsWorkerSessions()).toMatchObject({ ok: false });
  });
});
