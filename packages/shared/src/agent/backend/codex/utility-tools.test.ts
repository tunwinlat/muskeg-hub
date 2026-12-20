import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexAppServerClient } from './app-server-client.ts';
import { resolveCodexRuntime } from './runtime-resolver.ts';
import { NATIVE_CODEX_SESSION_DISABLED_FEATURES } from './session-runtime.ts';
import { NATIVE_CODEX_UTILITY_THREAD_CONFIG } from './utility-client.ts';

const runtime = process.platform === 'linux' ? resolveCodexRuntime({}) : undefined;

test.skipIf(!runtime)('bundled Codex applies utility thread tool settings over profile settings', async () => {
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
`);
    client = await CodexAppServerClient.start({
      executable: runtime!.executable,
      cwd: root,
      env: { HOME: root, CODEX_HOME: root, PATH: [...runtime!.pathDirs, '/usr/bin', '/bin'].join(':') },
      experimentalApi: true,
      disabledFeatures: NATIVE_CODEX_SESSION_DISABLED_FEATURES,
    });
    for (const config of [{}, NATIVE_CODEX_UTILITY_THREAD_CONFIG]) {
      const started = await client.request('thread/start', {
        cwd: root, ephemeral: true, approvalPolicy: 'untrusted',
        sandbox: 'read-only', model: 'gpt-5.4', dynamicTools: [], config,
      }, 5000) as { thread: { id: string } };
      const threadId = started.thread.id;
      const featureList = await client.request('experimentalFeature/list', { threadId, limit: 1000 }, 5000) as {
        data: Array<{ name: string; enabled: boolean }>;
      };
      const isControl = config !== NATIVE_CODEX_UTILITY_THREAD_CONFIG;
      for (const name of Object.keys(NATIVE_CODEX_UTILITY_THREAD_CONFIG.features)) {
        expect(featureList.data.find(feature => feature.name === name)?.enabled).toBe(isControl);
      }
      const completed = Promise.withResolvers<string>();
      const detach = client.onNotification((method, raw) => {
        const notification = raw as { threadId?: string; turn?: { status: string } };
        if (method === 'turn/completed' && notification.threadId === threadId && notification.turn) {
          completed.resolve(notification.turn.status);
        }
      });
      const timer = setTimeout(() => completed.resolve('timed out'), 5000);
      try {
        await client.request('turn/start', {
          threadId, input: [{ type: 'text', text: 'Return a two-word title.', text_elements: [] }],
          effort: 'low',
        }, 5000);
        expect(await completed.promise).toBe('completed');
      } finally {
        clearTimeout(timer);
        detach();
      }
    }
    expect(requests).toHaveLength(2);
    const [control, utility] = requests as [string[], string[]];
    for (const tool of ['exec_command', 'write_stdin', 'view_image', 'collaboration', 'web_search']) {
      expect(control).toContain(tool);
      expect(utility).not.toContain(tool);
    }
    expect(utility).not.toContain('image_generation');
  } finally {
    await client?.closeAndWait();
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 35_000);
