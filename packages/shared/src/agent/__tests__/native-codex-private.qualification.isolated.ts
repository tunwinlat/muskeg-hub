import { mock, test, expect } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// The production binding is a constant false. Only this isolated fixture replaces it.
mock.module('../backend/codex/private-tool-binding.ts', () => ({ privateToolTransport: () => true }));
const { NativeCodexAgent, setNativeCodexHost } = await import('../native-codex-agent.ts');
const { createMockBackendConfig, createMockSession, createMockWorkspace, collectEvents, mockPrivateCodexStart } = await import('./test-utils.ts');
const { PRIVATE_TOOLS, boundedPrivateJson } = await import('../backend/codex/private-tool-contract.ts');

test('private session admission refuses saved or forked state before starting a client', async () => {
  const workspace = createMockWorkspace({ rootPath: '/fixture/workspace' });
  for (const saved of ['codex:01a263b5-a144-7103-af44-1830a1c1b3e8', 'codex:malformed', 'other-provider-id']) {
    const session = createMockSession({ id: 'fixture', workspaceRootPath: workspace.rootPath, sdkSessionId: saved });
    const agent = new NativeCodexAgent(createMockBackendConfig({ provider: 'codex', getPrivateCodexFirstStart: mockPrivateCodexStart(), workspace, session, isHeadless: true }));
    let starts = 0;
    (agent as any).ensureClient = async () => { starts++; throw new Error('fixture start'); };
    try {
      await expect((agent as any).runTurn({}, 'hello')).rejects.toThrow('cannot resume or fork');
      expect(starts).toBe(0);
      agent.setSessionId(null);
      await expect((agent as any).runTurn({}, 'hello')).rejects.toThrow('cannot resume or fork');
      expect(starts).toBe(0);
    } finally { agent.destroy(); }
  }
  const session = createMockSession({ id: 'fixture', workspaceRootPath: workspace.rootPath, branchFromMessageId: 'branch' });
  const agent = new NativeCodexAgent(createMockBackendConfig({ provider: 'codex', getPrivateCodexFirstStart: mockPrivateCodexStart(), workspace, session, isHeadless: true }));
  try { await expect(agent.ensureBranchReady()).rejects.toThrow('cannot resume or fork'); }
  finally { agent.destroy(); }
});

test('private qualification binding does not admit a Windows host', () => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const agent = new NativeCodexAgent(createMockBackendConfig({ provider: 'codex', getPrivateCodexFirstStart: mockPrivateCodexStart(), isHeadless: true }));
  try {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    expect(() => (agent as any).assertPrivateSessionEligible()).toThrow("ChatGPT Codex isn't available on Windows yet.");
  } finally {
    Object.defineProperty(process, 'platform', original);
    agent.destroy();
  }
});

test('private first thread needs a durable claim which live continuation does not need', async () => {
  for (const check of [undefined, mockPrivateCodexStart(() => false), () => { throw new Error('unavailable'); }, () => undefined]) {
    const agent = new NativeCodexAgent(createMockBackendConfig({ provider: 'codex', isHeadless: true, getPrivateCodexFirstStart: check }));
    let starts = 0;
    (agent as any).ensureClient = async () => { starts++; throw new Error('unexpected start'); };
    try {
      expect(() => (agent as any).assertPrivateSessionEligible()).toThrow('durable first-start claim');
      await expect((agent as any).runTurn({}, 'hello')).rejects.toThrow('durable first-start claim');
      expect(starts).toBe(0);
      (agent as any).threadId = '01a263b5-a144-7103-af44-1830a1c1b3e8';
      (agent as any).loadedThreadId = (agent as any).threadId;
      (agent as any).qualifiedPrivateThread = (agent as any).threadId;
      (agent as any).client = { isClosed: false };
      expect(() => (agent as any).assertPrivateSessionEligible()).not.toThrow();
      (agent as any).client = undefined;
      expect(() => (agent as any).assertPrivateSessionEligible()).toThrow('no longer live');
    } finally { (agent as any).client = undefined; agent.destroy(); }
  }
});

test('private dispatch rechecks its permit after building thread settings', async () => {
  let current = true;
  let starts = 0;
  const agent = new NativeCodexAgent(createMockBackendConfig({ provider: 'codex', isHeadless: true, getPrivateCodexFirstStart: mockPrivateCodexStart(() => current) }));
  (agent as any).runCwd = () => '/fixture';
  (agent as any).permissionProfiles = () => ({});
  (agent as any).buildDeveloperInstructions = () => { current = false; return 'synthetic'; };
  const client = { request: async () => { starts++; return {}; } };
  try {
    await expect((agent as any).ensureThread(client)).rejects.toThrow('durable first-start claim');
    expect(starts).toBe(0);
  } finally { agent.destroy(); }
});

test('private catalog serialization is bounded before compilation', () => {
  expect(boundedPrivateJson({ key: 'value' }, 100)).toBe('{"key":"value"}');
  expect(boundedPrivateJson({ key: 'x'.repeat(200) }, 100)).toBeUndefined();
  let deep: unknown = 'x';
  for (let i = 0; i < 26; i++) deep = { child: deep };
  expect(boundedPrivateJson(deep, 10000)).toBeUndefined();
  expect(boundedPrivateJson(Array.from({ length: 4100 }, () => 1), 100000)).toBeUndefined();
});

const server = String.raw`
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync } from 'node:fs';
const send = x => process.stdout.write(JSON.stringify(x) + '\n');
const log = x => {
  if (x.method === 'thread/start') x = { method: x.method, params: { dynamicTools: x.params.dynamicTools, isolatedDynamicTools: x.params.isolatedDynamicTools, environments: x.params.environments, ephemeral: x.params.ephemeral, baseInstructions: x.params.baseInstructions } };
  else if (x.method === 'turn/start') x = { method: x.method };
  else if (!['list', 'revoked', 'invalid', 'rewritten', 'call', 'duplicate', 'held', 'held-duplicate'].includes(x.id)) return;
  appendFileSync(process.env.CODEX_HOME + '/wire', JSON.stringify(x) + '\n');
};
const thread = '01a263b5-a144-7103-af44-1830a1c1b3e8';
const turn = '01a263b5-a162-7e83-8f01-c164de4d9811';
const call = (id, tool, args, callId = id) => send({ id, method: 'item/tool/call', params: { threadId: thread, turnId: turn, callId, tool, arguments: args } });
createInterface({input: process.stdin}).on('line', line => {
  const m = JSON.parse(line); log(m);
  if (m.method === 'initialize') return send({id:m.id,result:{}});
  if (m.method === 'model/list') return send({id:m.id,result:{data:[]}});
  if (m.method === 'thread/start') return send({id:m.id,result:{thread:{id:thread},isolatedDynamicTools:existsSync(process.env.CODEX_HOME + '/no-ack') ? false : m.params.isolatedDynamicTools,approvalsReviewer:'user',activePermissionProfile:{id:m.params.permissions,extends:null}}});
  if (m.method === 'turn/start') {
    send({id:m.id,result:{turn:{id:turn,status:'inProgress'}}});
    send({method:'turn/started',params:{threadId:thread,turn:{id:turn,status:'inProgress'}}});
    return call('list','muskeg_list_tools_v1',{});
  }
  if (m.id === 'list') return call('revoked','muskeg_call_tool_v1',{name:'mcp__old__read',arguments:{value:'no'}});
  if (m.id === 'revoked') return call('invalid','muskeg_call_tool_v1',{name:'mcp__fixture__read',arguments:{value:42}});
  if (m.id === 'invalid') return call('rewritten','muskeg_call_tool_v1',{name:'mcp__fixture__read',arguments:{value:'rewrite'}});
  if (m.id === 'rewritten') return call('call','muskeg_call_tool_v1',{name:'mcp__fixture__read',arguments:{value:'hello'}});
  if (m.id === 'call') return call('duplicate','muskeg_call_tool_v1',{name:'mcp__fixture__read',arguments:{value:'duplicate'}},'call');
  if (m.id === 'duplicate') {
    call('held','muskeg_call_tool_v1',{name:'mcp__fixture__read',arguments:{value:'held'}});
    return call('held-duplicate','muskeg_call_tool_v1',{name:'mcp__fixture__read',arguments:{value:'duplicate'}},'held');
  }
  if (m.id === 'held') return send({method:'turn/completed',params:{threadId:thread,turn:{id:turn,status:'completed'}}});
  if (m.method === 'turn/interrupt') { send({id:m.id,result:{}}); return send({method:'turn/completed',params:{threadId:thread,turn:{id:turn,status:'interrupted'}}}); }
  if (m.id !== undefined && m.method) send({id:m.id,result:{}});
});
`;

test.each(['normal', 'missing isolation'] as const)('qualification: private stdio %s', async scenario => {
  const root = mkdtempSync(join(tmpdir(), 'muskeg-private-qualification-'));
  const profile = join(root, 'profile');
  const project = join(root, 'project');
  const workspacePath = join(root, 'workspace');
  const sessionId = 'qualification';
  mkdirSync(profile); mkdirSync(project); mkdirSync(join(workspacePath, 'sessions', sessionId), { recursive: true });
  if (scenario === 'missing isolation') writeFileSync(join(profile, 'no-ack'), '');
  const executable = join(root, 'codex');
  writeFileSync(executable, `#!${process.execPath}\n${server}`, { mode: 0o700 });
  setNativeCodexHost({ executable, profileDir: profile, pathDirs: [root], disabledFeatures: ['plugins'] });
  let identity = Symbol('source');
  const calls: unknown[] = [];
  let entered!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  let scopedListings = 0;
  const pool = {
    disconnectAll: async () => {},
    getProxyToolDefs: (slugs?: string[]) => {
      if (slugs) scopedListings++;
      const defs = [{ name: 'mcp__fixture__read', description: 'Synthetic tool', inputSchema: { type: 'object', properties: { value: { type: 'string' } } } }];
      if (!slugs || (scopedListings === 1 && slugs.includes('old'))) defs.push({ name: 'mcp__old__read', description: 'Revoked tool', inputSchema: { type: 'object', properties: { value: { type: 'string' } } } });
      if (!slugs) defs.push({ name: 'mcp__hidden__read', description: 'Out of scope', inputSchema: { type: 'object', properties: { value: { type: 'string' } } } });
      return defs;
    },
    proxyToolIdentity: (name: string) => name === 'mcp__fixture__read' ? identity : undefined,
    isProxyTool: (name: string) => name === 'mcp__fixture__read',
    callTool: async (_name: string, args: unknown) => {
      calls.push(args);
      if ((args as { value?: string }).value === 'held') { entered(); await new Promise<void>(resolve => { release = resolve; }); }
      return { content: 'fixture result', isError: false };
    },
  };
  const workspace = createMockWorkspace({ rootPath: workspacePath });
  const persisted: string[] = [];
  const agent = new NativeCodexAgent(createMockBackendConfig({ provider: 'codex', getPrivateCodexFirstStart: mockPrivateCodexStart(), model: 'codex/fixture', workspace, session: createMockSession({ id: sessionId, workspaceRootPath: workspacePath, workingDirectory: project }), mcpPool: pool as never, onSdkSessionIdUpdate: (id: string) => persisted.push(id) }));
  (agent as any).buildDeveloperInstructions = () => 'Synthetic qualification.';
  (agent as any).sourceManager.getActiveSlugs = () => new Set(['fixture', 'old']);
  (agent as any).sourceManager.getAllSources = () => [{ config: { slug: 'fixture' } }];
  const authorize = (agent as any).authorize.bind(agent);
  (agent as any).authorize = async (name: string, input: { value?: unknown }, options: unknown) => {
    const result = await authorize(name, input, options);
    return input.value === 'rewrite' && result.ok ? { ...result, input: { value: 123 } } : result;
  };
  agent.setPermissionMode('allow-all');
  try {
    const turn = collectEvents(agent.chat('welcome'));
    if (scenario === 'normal') {
      await Promise.race([waiting, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Fixture did not dispatch held call')), 3000))]);
      for (let i = 0; i < 100 && !readFileSync(join(profile, 'wire'), 'utf8').includes('held-duplicate'); i++) await Bun.sleep(10);
      agent.stopTurn();
      release();
    }
    await Promise.race([turn, new Promise<void>(resolve => setTimeout(resolve, 500))]);
    const wire = readFileSync(join(profile, 'wire'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(wire.find(m => m.method === 'thread/start').params.dynamicTools).toEqual(PRIVATE_TOOLS);
    expect(wire.find(m => m.method === 'thread/start').params).toMatchObject({ isolatedDynamicTools: true, environments: [], ephemeral: true, baseInstructions: 'You are a helpful assistant.' });
    if (scenario === 'missing isolation') {
      expect(wire.some(m => m.method === 'turn/start')).toBe(false);
      expect(calls).toHaveLength(0);
      agent.clearHistory();
      await collectEvents(agent.chat('retry'));
      const afterRetry = readFileSync(join(profile, 'wire'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
      expect(afterRetry.filter(m => m.method === 'thread/start')).toHaveLength(1);
      expect(afterRetry.some(m => m.method === 'turn/start')).toBe(false);
      return;
    }
    expect(wire.find(m => m.id === 'list').result.contentItems[0].text).toContain('mcp__fixture__read');
    expect(wire.find(m => m.id === 'list').result.contentItems[0].text).toContain('mcp__old__read');
    expect(wire.find(m => m.id === 'list').result.contentItems[0].text).not.toContain('mcp__hidden__read');
    expect(wire.find(m => m.id === 'revoked').result).toMatchObject({ success: false });
    expect(wire.find(m => m.id === 'invalid').result).toMatchObject({ success: false });
    expect(wire.find(m => m.id === 'rewritten').result).toMatchObject({ success: false, contentItems: [{ text: 'Authorized tool arguments do not match its schema.' }] });
    expect(calls).toEqual([{ value: 'hello' }, { value: 'held' }]);
    expect(wire.find(m => m.id === 'call').result).toMatchObject({ success: true, contentItems: [{ text: 'fixture result' }] });
    expect(wire.find(m => m.id === 'duplicate')?.result).toMatchObject({ success: false, contentItems: [{ text: expect.stringContaining('already issued') }] });
    expect(wire.find(m => m.id === 'held-duplicate')?.result).toMatchObject({ success: false, contentItems: [{ text: expect.stringContaining('already issued') }] });
    expect(wire.find(m => m.id === 'held')?.result).toMatchObject({ success: false, contentItems: [{ text: expect.stringContaining('may have completed') }] });
    expect(agent.getSessionId()).toBeNull();
    expect(persisted).toEqual([]);
    (agent as any).qualifiedPrivateThread = '01a263b5-a144-7103-af44-1830a1c1b3e8';
    const authWaiting = new Promise<void>(resolve => { entered = resolve; });
    (agent as any).authorize = async (_name: string, input: unknown) => {
      entered();
      await new Promise<void>(resolve => { release = resolve; });
      return { ok: true, input };
    };
    const pending = (agent as any).runPrivateDynamicTool({
      threadId: '01a263b5-a144-7103-af44-1830a1c1b3e8', tool: 'muskeg_call_tool_v1', arguments: { name: 'mcp__fixture__read', arguments: { value: 'later' } },
    }, () => true, 'later');
    await authWaiting;
    identity = Symbol('replacement');
    release();
    expect(await pending).toMatchObject({ success: false });
    expect(calls).toEqual([{ value: 'hello' }, { value: 'held' }]);
    const oldActive = (agent as any).active;
    (agent as any).active = {
      threadId: '01a263b5-a144-7103-af44-1830a1c1b3e8', turnId: '01a263b5-a162-7e83-8f01-c164de4d9811',
      turnKnown: Promise.resolve(), stopped: false, settled: false,
      privateCallIds: new Set(Array.from({ length: 1024 }, (_, i) => `id-${i}`)),
    };
    const request = { threadId: '01a263b5-a144-7103-af44-1830a1c1b3e8', turnId: '01a263b5-a162-7e83-8f01-c164de4d9811', tool: 'muskeg_list_tools_v1', arguments: {} };
    expect(await (agent as any).handleServerRequest('item/tool/call', { ...request, callId: 'overflow' })).toMatchObject({ success: false, contentItems: [{ text: expect.stringContaining('limit') }] });
    expect(await (agent as any).handleServerRequest('item/tool/call', { ...request, callId: 'id-0' })).toMatchObject({ success: false, contentItems: [{ text: expect.stringContaining('already issued') }] });
    expect(await (agent as any).handleServerRequest('item/tool/call', { ...request, turnId: 'old-turn', callId: 'late' })).toMatchObject({ success: false, contentItems: [{ text: expect.stringContaining('Earlier requests may have completed') }] });
    (agent as any).active = oldActive;
  } finally {
    agent.destroy(); setNativeCodexHost(undefined);
    rmSync(root, { recursive: true, force: true });
  }
});
