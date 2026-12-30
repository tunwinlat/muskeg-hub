import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexAppServerClient } from './app-server-client.ts';
import { resolveCodexRuntime } from './runtime-resolver.ts';
import { NATIVE_CODEX_SESSION_DISABLED_FEATURES } from './session-runtime.ts';
import { NATIVE_CODEX_UTILITY_THREAD_CONFIG } from './utility-client.ts';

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
  // Bun caches homedir at startup. Never import the production agent in this process.
  const root = mkdtempSync(join(tmpdir(), 'codex-utility-env-'));
  const home = join(root, 'home');
  const temp = join(root, 'tmp');
  mkdirSync(home, { recursive: true });
  mkdirSync(temp, { recursive: true });
  try {
    const child = Bun.spawn([process.execPath, 'test', '--no-env-file', join(import.meta.dir, 'utility-production.fixture.ts')], {
      cwd: root,
      env: {
        CODEX_UTILITY_FIXTURE_ISOLATED: '1',
        HOME: home,
        CRAFT_CONFIG_DIR: join(root, 'app-config'),
        XDG_CONFIG_HOME: join(root, 'xdg-config'),
        XDG_CACHE_HOME: join(root, 'xdg-cache'),
        XDG_DATA_HOME: join(root, 'xdg-data'),
        XDG_STATE_HOME: join(root, 'xdg-state'),
        TMPDIR: temp,
        PATH: '/usr/bin:/bin',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    if (exitCode !== 0) throw new Error(`Isolated utility fixture failed (${exitCode}):\n${stdout}\n${stderr}`);
    expect((stdout + stderr).includes('(pass) real utility completions isolate profile MCP and skills')).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
