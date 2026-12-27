import { expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexPermissionProfiles, codexPolicy } from '../../native-codex-agent.ts';
import { CodexAppServerClient } from './app-server-client.ts';
import { resolveCodexRuntime } from './runtime-resolver.ts';
import { buildCodexEnv, NATIVE_CODEX_THREAD_CONFIG } from './session-client.ts';
import { NATIVE_CODEX_SESSION_DISABLED_FEATURES } from './session-runtime.ts';

type Mode = 'safe' | 'ask' | 'guarded';
type Started = { thread: { id: string }; activePermissionProfile?: { id: string } };

async function completeLocalTurn(client: CodexAppServerClient, threadId: string, mode: Mode) {
  const completed = Promise.withResolvers<string>();
  const detach = client.onNotification((method, raw) => {
    const event = raw as { threadId?: string; turn?: { status?: string } };
    if (method === 'turn/completed' && event.threadId === threadId) {
      completed.resolve(event.turn?.status ?? 'missing-status');
    }
  });
  const timer = setTimeout(() => completed.resolve('timeout'), 20_000);
  try {
    const { approvalPolicy, permissions } = codexPolicy(mode);
    await client.request('turn/start', {
      threadId,
      input: [{ type: 'text', text: 'Reply to the synthetic test.', text_elements: [] }],
      approvalPolicy,
      permissions,
    });
    expect(await completed.promise).toBe('completed');
  } finally {
    clearTimeout(timer);
    detach();
  }
}

const qualifiedHost = process.platform === 'darwin' && process.env.CRAFT_TEST_INSTALLED_CODEX === '1';

test.skipIf(!qualifiedHost)('packaged app-server handles local turns, mode changes and resume', async () => {
  const runtime = resolveCodexRuntime({ CRAFT_CODEX_BINARY: process.env.CRAFT_CODEX_BINARY });
  expect(runtime?.executable).toBe(process.env.CRAFT_CODEX_BINARY);
  expect(runtime?.version).toBe('0.180.0');
  const resultPath = process.env.CRAFT_CODEX_LIFECYCLE_RESULTS;
  if (!runtime || !resultPath) throw new Error('Packaged lifecycle prerequisites unavailable');

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'codex-lifecycle-')));
  const cwd = join(root, 'workspace');
  const profileDir = join(root, 'profile');
  const tmp = join(root, 'tmp');
  for (const dir of [cwd, profileDir, tmp]) mkdirSync(dir, { mode: 0o700 });

  let requests = 0;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (request.method !== 'POST' || url.pathname !== '/v1/responses') {
        return new Response(null, { status: 404 });
      }
      const n = ++requests;
      const events = [
        { type: 'response.output_item.done', item: {
          type: 'message', id: 'fixture_msg_' + n, role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: 'Synthetic response', annotations: [] }],
        } },
        { type: 'response.completed', response: { id: 'fixture_' + n, status: 'completed',
          usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
        } },
      ];
      return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''), {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    },
  });
  const profiles = codexPermissionProfiles({ cwd, tmp });
  const profileConfig = (mode: Mode) => ({
    ...NATIVE_CODEX_THREAD_CONFIG,
    default_permissions: codexPolicy(mode).permissions,
    permissions: profiles,
    model_provider: 'fixture',
  });
  const config = [
    'model_provider = "fixture"',
    '[model_providers.fixture]',
    'name = "fixture"',
    'base_url = "http://127.0.0.1:' + server.port + '/v1"',
    'wire_api = "responses"',
  ].join('\n');
  const host = { executable: runtime.executable, profileDir, pathDirs: runtime.pathDirs,
    disabledFeatures: NATIVE_CODEX_SESSION_DISABLED_FEATURES };
  const start = () => CodexAppServerClient.start({
    executable: host.executable,
    cwd,
    env: buildCodexEnv(host, {
      HOME: root, LANG: 'en_US.UTF-8', PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    }, { tmpDir: tmp }),
    experimentalApi: true,
    disabledFeatures: NATIVE_CODEX_SESSION_DISABLED_FEATURES,
  });
  const runCase = async (name: string, run: () => Promise<void>) => {
    try {
      await run();
      appendFileSync(resultPath, name + '=pass\n');
    } catch (error) {
      appendFileSync(resultPath, name + '=fail\n');
      throw error;
    }
  };
  let client: CodexAppServerClient | undefined;
  try {
    writeFileSync(join(profileDir, 'config.toml'), config + '\n', { mode: 0o600 });
    await runCase('app_server_initialize', async () => { client = await start(); });
    if (!client) throw new Error('App-server did not start');
    let threadId = '';
    await runCase('explore_start_and_local_turn', async () => {
      const { approvalPolicy, permissions } = codexPolicy('safe');
      const started = await client!.request('thread/start', {
        cwd, model: 'gpt-5.4', modelProvider: 'fixture', approvalPolicy, permissions,
        config: profileConfig('safe'),
      }, 30_000) as Started;
      expect(started.activePermissionProfile?.id).toBe(permissions);
      expect(started.thread.id).toBeTruthy();
      threadId = started.thread.id;
      await completeLocalTurn(client!, threadId, 'safe');
      expect(requests).toBe(1);
    });
    await runCase('ask_turn_transition', async () => {
      await completeLocalTurn(client!, threadId, 'ask');
      expect(requests).toBe(2);
    });
    await runCase('resume_on_fresh_app_server', async () => {
      await client!.closeAndWait();
      client = await start();
      const { approvalPolicy, permissions } = codexPolicy('guarded');
      const resumed = await client.request('thread/resume', {
        threadId, cwd, approvalPolicy, permissions, config: profileConfig('guarded'), excludeTurns: true,
      }, 30_000) as Started;
      expect(resumed.thread.id).toBe(threadId);
      expect(resumed.activePermissionProfile?.id).toBe(permissions);
      await completeLocalTurn(client, threadId, 'guarded');
      expect(requests).toBe(3);
    });
    await runCase('explore_mode_after_resume', async () => {
      await completeLocalTurn(client!, threadId, 'safe');
      expect(requests).toBe(4);
    });
  } finally {
    await client?.closeAndWait();
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 180_000);
