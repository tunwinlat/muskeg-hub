import { mock, test, expect } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// The production binding is a constant false. Only this isolated fixture replaces it.
mock.module('../backend/codex/private-tool-binding.ts', () => ({ privateToolTransport: () => true }));
const { NativeCodexAgent, setNativeCodexHost } = await import('../native-codex-agent.ts');
const { createMockBackendConfig, createMockSession, createMockWorkspace, collectEvents } = await import('./test-utils.ts');
const { PRIVATE_TOOLS } = await import('../backend/codex/private-tool-contract.ts');

const server = String.raw`
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
const send = x => process.stdout.write(JSON.stringify(x) + '\n');
const log = x => {
  if (x.method === 'thread/start') x = { method: x.method, params: { dynamicTools: x.params.dynamicTools } };
  else if (!['list', 'revoked', 'invalid', 'call'].includes(x.id)) return;
  appendFileSync(process.env.CODEX_HOME + '/wire', JSON.stringify(x) + '\n');
};
const thread = '01a263b5-a144-7103-af44-1830a1c1b3e8';
const turn = '01a263b5-a162-7e83-8f01-c164de4d9811';
const call = (id, tool, args) => send({ id, method: 'item/tool/call', params: { threadId: thread, turnId: turn, callId: id, tool, arguments: args } });
createInterface({input: process.stdin}).on('line', line => {
  const m = JSON.parse(line); log(m);
  if (m.method === 'initialize') return send({id:m.id,result:{}});
  if (m.method === 'model/list') return send({id:m.id,result:{data:[]}});
  if (m.method === 'thread/start') return send({id:m.id,result:{thread:{id:thread},approvalsReviewer:'user',activePermissionProfile:{id:m.params.permissions,extends:null}}});
  if (m.method === 'turn/start') {
    send({id:m.id,result:{turn:{id:turn,status:'inProgress'}}});
    send({method:'turn/started',params:{threadId:thread,turn:{id:turn,status:'inProgress'}}});
    return call('list','muskeg_list_tools_v1',{});
  }
  if (m.id === 'list') return call('revoked','muskeg_call_tool_v1',{name:'mcp__old__read',arguments:{value:'no'}});
  if (m.id === 'revoked') return call('invalid','muskeg_call_tool_v1',{name:'mcp__fixture__read',arguments:{value:42}});
  if (m.id === 'invalid') return call('call','muskeg_call_tool_v1',{name:'mcp__fixture__read',arguments:{value:'hello'}});
  if (m.id === 'call') return send({method:'turn/completed',params:{threadId:thread,turn:{id:turn,status:'completed'}}});
  if (m.id !== undefined && m.method) send({id:m.id,result:{}});
});
`;

test('qualification: private stdio discovery and dispatch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'muskeg-private-qualification-'));
  const profile = join(root, 'profile');
  const project = join(root, 'project');
  const workspacePath = join(root, 'workspace');
  const sessionId = 'qualification';
  mkdirSync(profile); mkdirSync(project); mkdirSync(join(workspacePath, 'sessions', sessionId), { recursive: true });
  const executable = join(root, 'codex');
  writeFileSync(executable, `#!${process.execPath}\n${server}`, { mode: 0o700 });
  setNativeCodexHost({ executable, profileDir: profile, pathDirs: [root], disabledFeatures: ['plugins'] });
  const identity = Symbol('source');
  const calls: unknown[] = [];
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
      return { content: 'fixture result', isError: false };
    },
  };
  const workspace = createMockWorkspace({ rootPath: workspacePath });
  const agent = new NativeCodexAgent(createMockBackendConfig({ provider: 'codex', model: 'codex/fixture', workspace, session: createMockSession({ id: sessionId, workspaceRootPath: workspacePath, workingDirectory: project }), mcpPool: pool as never }));
  (agent as any).buildDeveloperInstructions = () => 'Synthetic qualification.';
  (agent as any).sourceManager.getActiveSlugs = () => new Set(['fixture', 'old']);
  (agent as any).sourceManager.getAllSources = () => [{ config: { slug: 'fixture' } }];
  agent.setPermissionMode('allow-all');
  try {
    await collectEvents(agent.chat('welcome'));
    const wire = readFileSync(join(profile, 'wire'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(wire.find(m => m.method === 'thread/start').params.dynamicTools).toEqual(PRIVATE_TOOLS);
    expect(wire.find(m => m.id === 'list').result.contentItems[0].text).toContain('mcp__fixture__read');
    expect(wire.find(m => m.id === 'list').result.contentItems[0].text).toContain('mcp__old__read');
    expect(wire.find(m => m.id === 'list').result.contentItems[0].text).not.toContain('mcp__hidden__read');
    expect(wire.find(m => m.id === 'revoked').result).toMatchObject({ success: false });
    expect(wire.find(m => m.id === 'invalid').result).toMatchObject({ success: false });
    expect(calls).toEqual([{ value: 'hello' }]);
    expect(wire.find(m => m.id === 'call').result).toMatchObject({ success: true, contentItems: [{ text: 'fixture result' }] });
    let release!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    (agent as any).authorize = async (_name: string, input: unknown) => {
      entered();
      await new Promise<void>(resolve => { release = resolve; });
      return { ok: true, input };
    };
    let current = true;
    const pending = (agent as any).runPrivateDynamicTool({
      threadId: '01a263b5-a144-7103-af44-1830a1c1b3e8', tool: 'muskeg_call_tool_v1', arguments: { name: 'mcp__fixture__read', arguments: { value: 'late' } },
    }, () => current, 'late');
    await waiting;
    current = false;
    release();
    expect(await pending).toMatchObject({ success: false });
    expect(calls).toEqual([{ value: 'hello' }]);
    (agent as any).loadedThreadId = null;
    await expect((agent as any).ensureThread({})).rejects.toThrow('cannot resume or fork');
  } finally {
    agent.destroy(); setNativeCodexHost(undefined);
    rmSync(root, { recursive: true, force: true });
  }
});
