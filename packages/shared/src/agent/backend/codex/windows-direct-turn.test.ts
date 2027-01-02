import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentEvent } from '@craft-agent/core/types';
import { resolveCodexRuntime } from './runtime-resolver.ts';
import { NATIVE_CODEX_SESSION_DISABLED_FEATURES } from './session-runtime.ts';
import { DIRECT_CODEX_ID_PREFIX, runWindowsDirectCodex } from './windows-direct-turn.ts';
import { tryAcquireWindowsDirectCodexLease } from './windows-direct-lease.ts';

const codex = resolveCodexRuntime({});
const textMessage = (text: string) => ({
  type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed',
  content: [{ type: 'output_text', text, annotations: [] }],
});

test.skipIf(!codex)('pinned Codex starts and restores its exact direct thread over stdio', async () => {
  expect(codex?.version).toBe('0.180.0');
  const root = mkdtempSync(join(tmpdir(), 'codex-direct-pinned-'));
  const cwd = realpathSync(root);
  const profileDir = join(root, 'profile');
  mkdirSync(profileDir);
  const inputs: string[] = [];
  const holdReached = Promise.withResolvers<void>();
  const releaseHold = Promise.withResolvers<void>();
  const approvalItems: unknown[] = [];
  let approvalRequested = false;
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== '/v1/responses') return new Response(null, { status: 404 });
      const body = await request.json() as { input: unknown; tools?: Array<{ name?: string }> };
      expect(body.tools?.some(tool => tool.name?.startsWith('muskeg'))).toBe(false);
      inputs.push(JSON.stringify(body.input));
      const latest = inputs.at(-1)!;
      if (latest.includes('Hold the local fixture turn.')) {
        holdReached.resolve();
        await releaseHold.promise;
      }
      let item: unknown = textMessage('Direct fixture complete.');
      if (!approvalRequested && latest.includes('Ask for the fixture command.')) {
        const name = body.tools?.find(tool => tool.name === 'shell_command' || tool.name === 'exec_command')?.name;
        expect(name).toBeDefined();
        approvalRequested = true;
        item = {
          type: 'function_call', name, id: 'fc_fixture', call_id: 'call_approval', status: 'completed',
          arguments: JSON.stringify({ command: 'echo synthetic approval', cmd: 'echo synthetic approval',
            sandbox_permissions: 'require_escalated', justification: 'Test the approval dialogue.' }),
        };
      }
      const events = [
        { type: 'response.output_item.done', item },
        { type: 'response.completed', response: { id: 'reply-fixture', status: 'completed', usage: { input_tokens: 9, output_tokens: 3, total_tokens: 12 } } },
      ];
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    },
  });
  const configPath = join(profileDir, 'config.toml');
  const profileConfig = `model_provider = "fixture"
approval_policy = "on-request"
sandbox_mode = "workspace-write"
[model_providers.fixture]
name = "fixture"
base_url = "http://127.0.0.1:${server.port}/v1"
wire_api = "responses"
`;
  writeFileSync(configPath, profileConfig);
  const executable = realpathSync(codex!.executable);
  const authority = new AbortController();
  const stop = new AbortController();
  const events: AgentEvent[] = [];
  let savedId: string | null = null;
  const run = (text: string, sessionId = 'fixture') => runWindowsDirectCodex({
    host: { ...codex!, executable, profileDir, disabledFeatures: NATIVE_CODEX_SESSION_DISABLED_FEATURES },
    runtime: {
      executable, cwd, runtimeIdentity: 'pinned-fixture',
      operation: 'turn',
      env: process.platform === 'win32'
        ? { SystemRoot: process.env.SystemRoot, USERPROFILE: root, TMP: root, TEMP: root, PATH: process.env.SystemRoot && join(process.env.SystemRoot, 'System32') }
        : { HOME: root, PATH: '/usr/bin:/bin', TMPDIR: root },
      signal: authority.signal, isCurrent: () => !authority.signal.aborted,
      // This fixture owns the real app-server directly. The Windows production contract supplies its job launcher.
      command: args => ({ executable, args: [...args] }),
      dispose: async () => {},
    },
    workspaceId: 'workspace', sessionId, savedId, text, model: 'gpt-5.4', stop: stop.signal,
    isCurrent: () => !authority.signal.aborted,
    onThread: id => { savedId = id; },
    onEvent: event => events.push(event),
    approve: async request => { approvalItems.push(request); return false; },
  });
  try {
    await run('First public fixture turn.');
    expect(savedId).toMatch(new RegExp('^' + DIRECT_CODEX_ID_PREFIX));
    await run('Second public fixture turn.');
    expect(inputs).toHaveLength(2);
    expect(inputs[0]).toContain('First public fixture turn.');
    expect(inputs[1]).toContain('First public fixture turn.');
    expect(inputs[1]).toContain('Second public fixture turn.');
    expect(events.some(event => event.type === 'text_complete' && event.text.includes('Direct fixture complete.'))).toBe(true);
    await expect(run('This must not reach the model.', 'different-hub-session')).rejects.toThrow();
    writeFileSync(configPath, profileConfig.replace('/v1"', '/another-endpoint/v1"'));
    await expect(run('This must not go to a different endpoint.')).rejects.toThrow('does not match');
    expect(inputs).toHaveLength(2);
    writeFileSync(configPath, profileConfig);
    if (process.platform === 'linux') {
      await run('Ask for the fixture command.');
      expect(approvalItems).toContainEqual(expect.objectContaining({ command: expect.stringContaining('echo synthetic approval'), canRemember: false }));
    }
    const beforeStop = events.length;
    const ongoing = run('Hold the local fixture turn.');
    // Stop while inference is held. The app-server must retire before we let the reply return.
    await Promise.race([holdReached.promise, ongoing.then(() => { throw new Error('Codex did not reach the held inference.'); })]);
    expect(tryAcquireWindowsDirectCodexLease()).toBeUndefined();
    stop.abort();
    await ongoing;
    const afterDrain = tryAcquireWindowsDirectCodexLease();
    expect(afterDrain).toBeDefined();
    afterDrain?.();
    releaseHold.resolve();
    expect(events).toHaveLength(beforeStop);
    const delivered = inputs.length;
    authority.abort();
    await expect(run('This must not run.')).rejects.toThrow('no longer authorized');
    expect(inputs).toHaveLength(delivered);
  } finally {
    releaseHold.resolve();
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
