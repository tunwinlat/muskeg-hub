import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
// Refuse direct test runs before importing any production modules.
if (process.env.CODEX_UTILITY_FIXTURE_ISOLATED !== '1') {
  throw new Error('Run this fixture through utility-tools.test.ts');
}

test('real utility completions isolate profile MCP and skills', async () => {
  expect(homedir() === process.env.HOME).toBe(true);
  expect(process.env.CRAFT_CONFIG_DIR).toBeDefined();
  for (const key of ['XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'TMPDIR']) {
    expect(process.env[key]).toBeDefined();
  }
  expect(Object.keys(process.env).some(key => /proxy/i.test(key))).toBe(false);
  const { CodexAppServerClient } = await import('./app-server-client.ts');
  const { resolveCodexRuntime } = await import('./runtime-resolver.ts');
  const { NATIVE_CODEX_SESSION_DISABLED_FEATURES } = await import('./session-runtime.ts');
  const { closeNativeCodexUtilityClient } = await import('./utility-client.ts');
  const { NativeCodexAgent, setNativeCodexHost } = await import('../../native-codex-agent.ts');
  const { createMockBackendConfig, createMockSession, createMockWorkspace } = await import('../../__tests__/test-utils.ts');
  const runtime = resolveCodexRuntime({});
  expect(runtime).toBeDefined();
  const root = mkdtempSync(join(tmpdir(), 'codex-utility-production-'));
  const marker = join(root, 'mcp-started');
  const requests: Array<{ toolsEmpty: boolean; hasSkillMarker: boolean; hasInstructionMarker: boolean }> = [];
  let mcpContacts = 0;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    if (new URL(request.url).pathname === '/mcp') { mcpContacts++; return new Response(null, { status: 404 }); }
    if (new URL(request.url).pathname !== '/v1/responses') return new Response(null, { status: 404 });
    const body = await request.json() as { tools: unknown[] };
    const serialized = JSON.stringify(body);
    requests.push({ toolsEmpty: Array.isArray(body.tools) && body.tools.length === 0, hasSkillMarker: serialized.includes('PRIVATE_SKILL_MARKER'), hasInstructionMarker: serialized.includes('PRIVATE_INSTRUCTION_MARKER') });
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
      expect(body.toolsEmpty).toBe(true);
      expect(body.hasSkillMarker).toBe(false);
      expect(body.hasInstructionMarker).toBe(false);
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
      expect(JSON.stringify(skills).includes('PRIVATE_SKILL_MARKER')).toBe(true);
      await control.request('turn/start', { threadId: started.thread.id, input: [{ type: 'text', text: 'Use $fixture-profile and return a title.', text_elements: [] }] }, 15000);
      for (let i = 0; i < 200 && requests.length < 3; i++) await Bun.sleep(50);
      expect(requests).toHaveLength(3);
      expect(requests[2]!.hasInstructionMarker).toBe(true);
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
