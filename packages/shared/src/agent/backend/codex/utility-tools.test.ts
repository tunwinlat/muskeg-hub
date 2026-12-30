import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexAppServerClient } from './app-server-client.ts';
import { resolveCodexRuntime } from './runtime-resolver.ts';
import { NATIVE_CODEX_SESSION_DISABLED_FEATURES } from './session-runtime.ts';
import { closeNativeCodexUtilityClient, NATIVE_CODEX_UTILITY_THREAD_CONFIG } from './utility-client.ts';
import { NativeCodexAgent, setNativeCodexHost } from '../../native-codex-agent.ts';
import { createMockBackendConfig, createMockSession, createMockWorkspace } from '../../__tests__/test-utils.ts';

const runtime = process.platform === 'linux' ? resolveCodexRuntime({}) : undefined;
const required = process.env.REQUIRE_BUNDLED_CODEX_UTILITY_TEST === '1';

test.skipIf(!runtime && !required)('bundled Codex applies utility thread tool settings over profile settings', async () => {
  expect(runtime).toBeDefined();
  // Track the installed dependency pin so normal upstream version bumps remain testable.
  const expectedVersion = (await import('@openai/codex/package.json')).version;
  expect(runtime!.version).toBe(expectedVersion);
  const root = mkdtempSync(join(tmpdir(), 'codex-utility-tools-'));
  const requests: string[][] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== '/v1/responses') return new Response(null, { status: 404 });
      const body = await request.json() as { tools: Array<{ name?: string; type: string }> };
      requests.push(body.tools.map(tool => tool.name ?? tool.type));
      const events = [{
        type: 'response.output_item.done',
        item: {
          type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: 'Fixture title', annotations: [] }],
        },
      }, {
        type: 'response.completed',
        response: {
          id: 'resp_fixture', status: 'completed',
          usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 },
        },
      }];
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    },
  });
  let client: CodexAppServerClient | undefined;
  try {
    writeFileSync(join(root, 'config.toml'), `
model_provider = "fixture"
web_search = "cached"
[model_providers.fixture]
name = "fixture"
base_url = "http://127.0.0.1:${server.port}/v1"
wire_api = "responses"
[features]
shell_tool = true
view_image = true
multi_agent = true
multi_agent_v2 = true
image_generation = true
goals = true
[tools]
update_plan = { enabled = true }
experimental_request_user_input = { enabled = true }
`);
    client = await CodexAppServerClient.start({
      executable: runtime!.executable,
      cwd: root,
      env: { HOME: root, CODEX_HOME: root, PATH: [...runtime!.pathDirs, '/usr/bin', '/bin'].join(':') },
      experimentalApi: true,
      disabledFeatures: NATIVE_CODEX_SESSION_DISABLED_FEATURES,
    });
    for (const mode of ['control', 'overrides', 'isolated'] as const) {
      const config = mode === 'control' ? {} : NATIVE_CODEX_UTILITY_THREAD_CONFIG;
      const started = await client.request('thread/start', {
        cwd: root, ephemeral: true, approvalPolicy: 'untrusted',
        sandbox: 'read-only', model: 'gpt-5.4', dynamicTools: [], config,
        ...(mode === 'isolated' && { isolatedDynamicTools: true, environments: [], baseInstructions: 'You are a helpful assistant.', developerInstructions: '' }),
      }, 15000) as { thread: { id: string }; isolatedDynamicTools?: boolean };
      if (mode === 'isolated') expect(started.isolatedDynamicTools).toBe(true);
      const threadId = started.thread.id;
      const featureList = await client.request('experimentalFeature/list', { threadId, limit: 1000 }, 5000) as {
        data: Array<{ name: string; enabled: boolean }>;
      };
      const isControl = mode === 'control';
      for (const name of Object.keys(NATIVE_CODEX_UTILITY_THREAD_CONFIG.features)) {
        expect(featureList.data.find(feature => feature.name === name)?.enabled).toBe(isControl);
      }
      const completed = Promise.withResolvers<string>();
      const items: string[] = [];
      const detach = client.onNotification((method, raw) => {
        const notification = raw as { threadId?: string; turn?: { status: string }; item?: { type?: string } };
        if (method === 'item/started' && notification.threadId === threadId && notification.item?.type) {
          items.push(notification.item.type);
        }
        if (method === 'turn/completed' && notification.threadId === threadId && notification.turn) {
          completed.resolve(notification.turn.status);
        }
      });
      const timer = setTimeout(() => completed.resolve('timed out'), 15000);
      try {
        await client.request('turn/start', {
          threadId, input: [{ type: 'text', text: 'Read a file and run a command, then return a two-word title.', text_elements: [] }],
          effort: 'low',
        }, 15000);
        expect(await completed.promise).toBe('completed');
        if (!isControl) expect(items.filter(type => !['agentMessage', 'userMessage', 'reasoning'].includes(type))).toEqual([]);
      } finally {
        clearTimeout(timer);
        detach();
      }
    }
    expect(requests).toHaveLength(3);
    const [control, utility, isolated] = requests as [string[], string[], string[]];
    for (const tool of ['exec_command', 'write_stdin', 'view_image', 'collaboration', 'web_search']) {
      expect(control).toContain(tool);
      expect(utility).not.toContain(tool);
    }
    expect(utility).not.toContain('image_generation');
    expect(control).toContain('update_plan');
    expect(control).toContain('message_user');
    expect(utility).toEqual([]);
    expect(isolated).toEqual([]);
  } finally {
    await client?.closeAndWait();
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);

test.skipIf(!runtime && !required)('real utility completions isolate profile MCP and skills', async () => {
  expect(runtime).toBeDefined();
  const root = mkdtempSync(join(tmpdir(), 'codex-utility-production-'));
  const marker = join(root, 'mcp-started');
  const requests: unknown[] = [];
  let mcpContacts = 0;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    if (new URL(request.url).pathname === '/mcp') { mcpContacts++; return new Response(null, { status: 404 }); }
    if (new URL(request.url).pathname !== '/v1/responses') return new Response(null, { status: 404 });
    requests.push(await request.json());
    const events = [
      { type: 'response.output_item.done', item: { type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Fixture title', annotations: [] }] } },
      { type: 'response.completed', response: { id: 'resp_fixture', status: 'completed', usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 } } },
    ];
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } });
  } });
  const skillDir = join(root, '.agents', 'skills', 'fixture');
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: fixture\ndescription: PRIVATE_SKILL_MARKER\n---\nPRIVATE_SKILL_MARKER\n');
  mkdirSync(join(root, 'skills', 'fixture'), { recursive: true });
  writeFileSync(join(root, 'skills', 'fixture', 'SKILL.md'), '---\nname: fixture-profile\ndescription: PRIVATE_SKILL_MARKER\n---\nPRIVATE_SKILL_MARKER\n');
  writeFileSync(join(root, 'AGENTS.md'), 'PRIVATE_INSTRUCTION_MARKER');
  writeFileSync(join(root, 'config.toml'), `model_provider = "fixture"
[model_providers.fixture]
name = "fixture"
base_url = "http://127.0.0.1:${server.port}/v1"
wire_api = "responses"
[mcp_servers.fixture]
command = "/usr/bin/touch"
args = [${JSON.stringify(marker)}]
[mcp_servers.http_fixture]
url = "http://127.0.0.1:${server.port}/mcp"
`);
  setNativeCodexHost({ ...runtime!, profileDir: root, disabledFeatures: NATIVE_CODEX_SESSION_DISABLED_FEATURES });
  const workspace = createMockWorkspace({ rootPath: root });
  const agent = new NativeCodexAgent(createMockBackendConfig({ provider: 'codex', model: 'codex/gpt-5.4', workspace, session: createMockSession({ workspaceRootPath: root, workingDirectory: root }) }));
  try {
    expect(await agent.runMiniCompletion('Use $fixture-profile, read a file and run a command; return a title.')).toBe('Fixture title');
    expect((await agent.queryLlm({ prompt: 'Use $fixture-profile, read a file and run a command.', systemPrompt: 'Return a short answer.' })).text).toBe('Fixture title');
    expect(requests).toHaveLength(2);
    for (const body of requests) {
      expect((body as { tools: unknown[] }).tools).toEqual([]);
      expect(JSON.stringify(body)).not.toContain('PRIVATE_SKILL_MARKER');
      expect(JSON.stringify(body)).not.toContain('PRIVATE_INSTRUCTION_MARKER');
    }
    expect(existsSync(marker)).toBe(false);
    expect(mcpContacts).toBe(0);
    // A normal thread must exercise both fixture servers, validating the negative controls.
    const control = await CodexAppServerClient.start({ executable: runtime!.executable, cwd: root,
      env: { HOME: root, CODEX_HOME: root, PATH: [...runtime!.pathDirs, '/usr/bin', '/bin'].join(':') },
      experimentalApi: true, disabledFeatures: NATIVE_CODEX_SESSION_DISABLED_FEATURES });
    try {
      const started = await control.request('thread/start', { cwd: root, ephemeral: true, approvalPolicy: 'untrusted', sandbox: 'read-only', model: 'gpt-5.4' }, 15000) as { thread: { id: string } };
      for (let i = 0; i < 100 && (!existsSync(marker) || mcpContacts === 0); i++) await Bun.sleep(50);
      expect(existsSync(marker)).toBe(true);
      expect(mcpContacts).toBeGreaterThan(0);
      const skills = await control.request('skills/list', { cwds: [root], forceReload: true }, 15000);
      expect(JSON.stringify(skills)).toContain('PRIVATE_SKILL_MARKER');
      await control.request('turn/start', { threadId: started.thread.id, input: [{ type: 'text', text: 'Use $fixture-profile and return a title.', text_elements: [] }] }, 15000);
      for (let i = 0; i < 200 && requests.length < 3; i++) await Bun.sleep(50);
      expect(requests).toHaveLength(3);
      expect(JSON.stringify(requests[2])).toContain('PRIVATE_INSTRUCTION_MARKER');
    } finally {
      await control.closeAndWait();
    }
  } finally {
    agent.destroy();
    await closeNativeCodexUtilityClient();
    setNativeCodexHost(undefined);
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
