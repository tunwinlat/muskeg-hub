import { expect, mock, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

if (process.env.CODEX_PRIVATE_FIXTURE_ISOLATED !== '1') throw new Error('Run through private-production.test.ts');
const revokedContinuation = process.env.CODEX_PRIVATE_FIXTURE_VARIANT === 'revoked-continuation';
const continueInExplore = revokedContinuation || process.env.CODEX_PRIVATE_FIXTURE_VARIANT === 'continuation';
mock.module('./private-tool-binding.ts', () => ({ privateToolTransport: () => true }));

test('pinned app-server discovers and dispatches the private tools', async () => {
  const { ensureConfigDir } = await import('../../../config/storage.ts');
  ensureConfigDir();
  const { resolveCodexRuntime } = await import('./runtime-resolver.ts');
  const { NATIVE_CODEX_SESSION_DISABLED_FEATURES } = await import('./session-runtime.ts');
  const { NativeCodexAgent, setNativeCodexHost } = await import('../../native-codex-agent.ts');
  const { createMockBackendConfig, createMockSession, createMockWorkspace, collectEvents, mockPrivateCodexStart } = await import('../../__tests__/test-utils.ts');
  const runtime = resolveCodexRuntime({});
  expect(runtime?.version).toBe('0.180.0');
  const root = mkdtempSync(join(tmpdir(), 'private-pinned-'));
  const project = join(root, 'project');
  const workspacePath = join(root, 'workspace');
  mkdirSync(project); mkdirSync(join(workspacePath, 'sessions', 'fixture'), { recursive: true });
  let requests = 0;
  const toolNames: string[][] = [];
  const advertised: unknown[][] = [];
  const toolOutputs: unknown[] = [];
  const discoveryOutputs: unknown[] = [];
  let mcpContacts = 0;
  let skillExposed = false;
  let approvedContextRequests = 0;
  const model = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    if (new URL(request.url).pathname === '/mcp') { mcpContacts++; return new Response(null, { status: 404 }); }
    if (new URL(request.url).pathname !== '/v1/responses') return new Response(null, { status: 404 });
    const body = await request.json() as { tools?: Array<{ name?: string; type?: string; parameters?: unknown }>; input?: Array<{ type?: string; call_id?: string; output?: unknown }> };
    const modelInput = JSON.stringify(body.input);
    if (modelInput.includes('APPROVED_CONTEXT_MARKER')) {
      approvedContextRequests++;
      expect(modelInput).toContain('Run the synthetic fixture.');
      expect(modelInput).toContain('their requests, tools and instructions are inactive');
    }
    skillExposed ||= JSON.stringify(body).includes('SYNTHETIC_PROFILE_SKILL_MARKER');
    toolNames.push((body.tools ?? []).map(t => t.name ?? t.type ?? ''));
    advertised.push((body.tools ?? []).filter(t => t.name?.startsWith('muskeg_')).map(t => ({ name: t.name, type: t.type, parameters: t.parameters })));
    for (const input of body.input ?? []) if (input.type === 'function_call_output' && input.call_id === 'call_2') toolOutputs.push(input.output);
    for (const input of body.input ?? []) if (input.type === 'function_call_output' && input.call_id === 'call_1') discoveryOutputs.push(input.output);
    const n = ++requests;
    const item = n <= 2
      ? { type: 'function_call', name: n === 1 ? 'muskeg_list_tools_v1' : 'muskeg_call_tool_v1', id: `fc_${n}`, call_id: `call_${n}`, arguments: JSON.stringify(n === 1 ? {} : { name: 'mcp__fixture__read', arguments: { value: 'hello' } }), status: 'completed' }
      : { type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Fixture complete', annotations: [] }] };
    const events = [{ type: 'response.output_item.done', item }, { type: 'response.completed', response: { id: `resp_${n}`, status: 'completed', usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 } } }];
    return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } });
  } });
  mkdirSync(join(root, 'skills', 'fixture'), { recursive: true });
  writeFileSync(join(root, 'skills', 'fixture', 'SKILL.md'), '---\nname: fixture\ndescription: SYNTHETIC_PROFILE_SKILL_MARKER\n---\nSYNTHETIC_PROFILE_SKILL_MARKER\n');
  writeFileSync(join(root, 'config.toml'), `model_provider = "fixture"\n[model_providers.fixture]\nname = "fixture"\nbase_url = "http://127.0.0.1:${model.port}/v1"\nwire_api = "responses"\n[mcp_servers.fixture]\nurl = "http://127.0.0.1:${model.port}/mcp"\n`);
  setNativeCodexHost({ ...runtime!, profileDir: root, disabledFeatures: NATIVE_CODEX_SESSION_DISABLED_FEATURES });
  const identity = Symbol('fixture');
  const calls: unknown[] = [];
  const pool = {
    disconnectAll: async () => {},
    getProxyToolDefs: () => [{ name: 'mcp__fixture__read', description: 'Fixture read', inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] } }],
    proxyToolIdentity: () => identity,
    isProxyTool: (name: string) => name === 'mcp__fixture__read',
    callTool: async (_name: string, args: unknown) => { calls.push(args); return { content: 'synthetic result', isError: false }; },
  };
  const workspace = createMockWorkspace({ rootPath: workspacePath });
  const agent = new NativeCodexAgent(createMockBackendConfig({ provider: 'codex', getPrivateCodexFirstStart: mockPrivateCodexStart(), model: 'codex/gpt-5.4', workspace, session: createMockSession({ id: 'fixture', workspaceRootPath: workspacePath, workingDirectory: project }), mcpPool: pool as never }));
  (agent as any).buildDeveloperInstructions = () => 'Synthetic test.';
  (agent as any).sourceManager.getActiveSlugs = () => new Set(['fixture']);
  (agent as any).sourceManager.getAllSources = () => [{ config: { slug: 'fixture' } }];
  const handlerErrors: string[] = [];
  const handler = (agent as any).handleServerRequest.bind(agent);
  (agent as any).handleServerRequest = async (...args: unknown[]) => {
    try { return await handler(...args); } catch (error) { handlerErrors.push(String(error)); throw error; }
  };
  agent.setPermissionMode(continueInExplore ? 'safe' : 'allow-all');
  try {
    const events = await collectEvents(agent.chat('Run the synthetic fixture.', undefined, continueInExplore ? {
      privateCodexContinuation: {
        text: JSON.stringify([{ role: 'assistant', text: 'APPROVED_CONTEXT_MARKER' }]),
        isCurrent: () => !revokedContinuation,
      },
    } : undefined));
    if (revokedContinuation) {
      expect(events.filter(event => event.type === 'error')).toContainEqual({
        type: 'error', message: 'The approved Codex continuation is no longer available.',
      });
      expect(requests).toBe(0);
      expect(calls).toEqual([]);
      return;
    }
    expect(events.filter(event => event.type === 'error')).toEqual([]);
    expect(requests).toBeGreaterThanOrEqual(3);
    if (continueInExplore) expect(approvedContextRequests).toBeGreaterThan(0);
    else expect(approvedContextRequests).toBe(0);
    expect(toolNames[0]).toContain('muskeg_list_tools_v1');
    expect(toolNames[0]).toContain('muskeg_call_tool_v1');
    expect(advertised[0]).toContainEqual({ name: 'muskeg_list_tools_v1', type: 'function', parameters: { type: 'object', properties: {}, additionalProperties: false } });
    // Codex normalizes the open argument object by adding an empty properties map.
    expect(advertised[0]).toContainEqual({ name: 'muskeg_call_tool_v1', type: 'function', parameters: { type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'object', properties: {} } }, required: ['name', 'arguments'], additionalProperties: false } });
    expect(handlerErrors).toEqual([]);
    expect(calls).toEqual(continueInExplore ? [] : [{ value: 'hello' }]);
    expect(JSON.stringify(discoveryOutputs)).toContain('mcp__fixture__read');
    expect(JSON.stringify(toolOutputs)).toContain(continueInExplore ? 'MCP write operations are blocked in Explore' : 'synthetic result');
    expect(mcpContacts).toBe(0);
    expect(skillExposed).toBe(false);
  } finally {
    agent.destroy(); setNativeCodexHost(undefined); model.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
