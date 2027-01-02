import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentEvent } from '@craft-agent/core/types';
import { resolveCodexRuntime } from './runtime-resolver.ts';
import { NATIVE_CODEX_SESSION_DISABLED_FEATURES } from './session-runtime.ts';
import { assertNoManagedRequirements, confirmDirectPrivateThread, DIRECT_CODEX_ID_PREFIX, runWindowsDirectCodex, windowsDirectPrivateCodexQualified } from './windows-direct-turn.ts';
import { tryAcquireWindowsDirectCodexLease } from './windows-direct-lease.ts';

const codex = resolveCodexRuntime({});
const privateDisabledFeatures = ['hooks', 'memories', 'external_agent_memory_import',
  'apps', 'plugins', 'remote_plugin', 'browser_use', 'computer_use'];
const textMessage = (text: string) => ({
  type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed',
  content: [{ type: 'output_text', text, annotations: [] }],
});

test('managed hook requirements reject malformed and unknown hook shapes', () => {
  for (const reply of [{ requirements: null }]) {
    expect(() => assertNoManagedRequirements(reply)).not.toThrow();
  }
  for (const reply of [null, {}, { requirements: undefined }, { requirements: [] }, { requirements: 'unknown' },
    { requirements: {} }, { requirements: { hooks: null } },
    { requirements: { hooks: {} } }, { requirements: { hooks: [] } }, { requirements: { hooks: false } }]) {
    expect(() => assertNoManagedRequirements(reply)).toThrow();
  }
});

test('private thread requires the pinned isolation acknowledgement and human reviewer', () => {
  expect(windowsDirectPrivateCodexQualified()).toBe(false);
  const expected = { cwd: '/fixture', model: 'gpt-5.4', provider: 'fixture' };
  const thread = { id: 'eec07e57-f42f-4e3a-97fa-1042fc8aa205', ephemeral: true, path: null,
    parentThreadId: null, forkedFromId: null, turns: [], cwd: expected.cwd, model: expected.model, modelProvider: expected.provider };
  const valid = { thread, cwd: expected.cwd, model: expected.model, modelProvider: expected.provider,
    isolatedDynamicTools: true, approvalsReviewer: 'user', approvalPolicy: 'untrusted',
    sandbox: { type: 'readOnly', networkAccess: false }, instructionSources: [] };
  expect(confirmDirectPrivateThread(valid, expected)).toBe(thread.id);
  for (const response of [
    { ...valid, isolatedDynamicTools: undefined }, { ...valid, isolatedDynamicTools: false },
    { ...valid, approvalsReviewer: undefined }, { ...valid, approvalsReviewer: 'auto_review' },
    { ...valid, approvalPolicy: 'never' }, { ...valid, sandbox: { type: 'dangerFullAccess' } },
    { ...valid, sandbox: { type: 'readOnly', networkAccess: true } }, { ...valid, sandbox: { type: 'readOnly' } },
    { ...valid, model: 'other' }, { ...valid, modelProvider: 'other' }, { ...valid, cwd: '/other' },
    { ...valid, instructionSources: ['unexpected'] }, { ...valid, instructionSources: undefined },
    ...[ { id: 'invalid' }, { ephemeral: false }, { ephemeral: undefined }, { path: '/saved' }, { path: undefined },
      { parentThreadId: 'parent' }, { parentThreadId: undefined }, { forkedFromId: 'fork' }, { forkedFromId: undefined },
      { turns: [{}] }, { turns: undefined }, { cwd: '/other' }, { model: 'other' }, { modelProvider: 'other' },
    ].map(change => ({ ...valid, thread: { ...thread, ...change } })),
  ]) expect(() => confirmDirectPrivateThread(response, expected)).toThrow('did not confirm');
});

test.skipIf(!codex)('private contradictions refuse prompts and valid threads deny approval callbacks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-private-refusal-'));
  const cwd = realpathSync(root);
  const profileDir = join(cwd, 'profile');
  mkdirSync(profileDir);
  const executable = realpathSync(codex!.executable);
  const fixture = join(import.meta.dir, 'fixtures', 'windows-direct-private-fake.cjs');
  const stop = new AbortController();
  try {
    for (const scenario of ['missing-ephemeral', 'saved-path', 'parent', 'wrong-model', 'wrong-provider',
      'unsafe-sandbox', 'network', 'approval-policy', 'instruction-source', 'no-isolation', 'callback', 'revoke-after-start', 'valid-callback',
      'managed-hook', 'unknown-hooks', 'missing-requirements', 'malformed-requirements']) {
      const trace = join(root, scenario + '.trace');
      let claims = 0, published = 0, approvals = 0;
      const current = () => !stop.signal.aborted && !existsSync(trace + '.revoke');
      const operation = runWindowsDirectCodex({
        host: { ...codex!, executable, profileDir, disabledFeatures: NATIVE_CODEX_SESSION_DISABLED_FEATURES },
        runtime: { executable, cwd, runtimeIdentity: 'fixture', operation: 'turn',
          env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, HOME: root, USERPROFILE: root,
            TMP: root, TEMP: root, TMPDIR: root, MUSKEG_FAKE_TRACE: trace, MUSKEG_FAKE_CASE: scenario },
          signal: stop.signal, isCurrent: current,
          command: () => ({ executable: process.execPath, args: [fixture] }), dispose: async () => {},
        },
        workspaceId: 'workspace', sessionId: scenario, savedId: null, text: 'must not dispatch', model: 'gpt-5.4',
        stop: stop.signal, isCurrent: current, privateFirstStart: async () => { claims++; return true; },
        onThread: () => { published++; }, onEvent: () => {}, approve: async () => { approvals++; return true; },
      });
      if (scenario === 'valid-callback') await expect(operation).resolves.toBeUndefined();
      else await expect(operation).rejects.toThrow();
      const frames = readFileSync(trace, 'utf8');
      expect(frames).toContain('configRequirements/read\n');
      if (['managed-hook', 'unknown-hooks', 'missing-requirements', 'malformed-requirements'].includes(scenario)) {
        expect(frames).not.toContain('thread/start\n');
      } else expect(frames).toContain('thread/start\n');
      if (scenario === 'valid-callback') expect(frames.match(/turn\/start\n/g)).toHaveLength(1);
      else expect(frames).not.toContain('turn/start\n');
      expect(frames).not.toContain('thread/resume\n');
      expect(claims).toBe(1);
      expect(published).toBe(0);
      expect(approvals).toBe(0);
      if (scenario === 'callback' || scenario === 'valid-callback') expect(frames).toContain('approval:{"decision":"decline"}');
      if (scenario === 'valid-callback') expect(existsSync(trace + '.side-effect')).toBe(false);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 30_000);

test.skipIf(!codex)('pinned Codex starts and restores its exact direct thread over stdio', async () => {
  expect(codex?.version).toBe('0.180.0');
  const root = mkdtempSync(join(tmpdir(), 'codex-direct-pinned-'));
  const cwd = realpathSync(root);
  const profileDir = join(root, 'profile');
  mkdirSync(profileDir);
  const inputs: string[] = [];
  const modelRequests: string[] = [];
  const toolLists: unknown[] = [];
  const launches: string[][] = [];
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
      modelRequests.push(JSON.stringify(body));
      toolLists.push(body.tools ?? []);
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
  writeFileSync(join(cwd, 'AGENTS.md'), 'PRIVATE_FIXTURE_PROJECT_INSTRUCTIONS_SENTINEL');
  const mcpMarker = join(root, 'mcp-starts');
  const mcpScript = join(root, 'synthetic-mcp.cjs');
  writeFileSync(mcpScript, `const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(mcpMarker)}, 'start\\n');
require('node:readline').createInterface({input: process.stdin}).on('line', line => {
  const message = JSON.parse(line); if (message.id === undefined) return;
  const result = message.method === 'initialize' ? { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'synthetic', version: '1' } } : message.method === 'tools/list' ? { tools: [] } : {};
  process.stdout.write(JSON.stringify({jsonrpc:'2.0', id: message.id, result}) + '\\n');
});`);
  writeFileSync(mcpMarker, '');
  const profileConfig = `model_provider = "fixture"
approval_policy = "on-request"
sandbox_mode = "workspace-write"
[model_providers.fixture]
name = "fixture"
base_url = "http://127.0.0.1:${server.port}/v1"
wire_api = "responses"
[mcp_servers.synthetic]
command = ${JSON.stringify(process.execPath)}
args = [${JSON.stringify(mcpScript)}]
`;
  writeFileSync(configPath, profileConfig);
  const executable = realpathSync(codex!.executable);
  const authority = new AbortController();
  let current = true;
  const stop = new AbortController();
  const events: AgentEvent[] = [];
  let savedId: string | null = null;
  const run = (text: string, sessionId = 'fixture', privateFirstStart?: () => Promise<boolean>) => runWindowsDirectCodex({
    host: { ...codex!, executable, profileDir, disabledFeatures: NATIVE_CODEX_SESSION_DISABLED_FEATURES,
      ...(privateFirstStart && { enabledFeatures: privateDisabledFeatures }) },
    runtime: {
      executable, cwd, runtimeIdentity: 'pinned-fixture',
      operation: 'turn',
      env: process.platform === 'win32'
        ? { SystemRoot: process.env.SystemRoot, USERPROFILE: root, TMP: root, TEMP: root, PATH: process.env.SystemRoot && join(process.env.SystemRoot, 'System32') }
        : { HOME: root, PATH: '/usr/bin:/bin', TMPDIR: root },
      signal: authority.signal, isCurrent: () => current && !authority.signal.aborted,
      // This fixture owns the real app-server directly. The Windows production contract supplies its job launcher.
      command: args => { launches.push([...args]); return { executable, args: [...args] }; },
      dispose: async () => {},
    },
    workspaceId: 'workspace', sessionId, savedId, text, model: 'gpt-5.4', stop: stop.signal, privateFirstStart,
    isCurrent: () => current && !authority.signal.aborted,
    onThread: id => { savedId = id; },
    onEvent: event => events.push(event),
    approve: async request => { approvalItems.push(request); return false; },
  });
  try {
    await run('Prior public history sentinel.', 'prior-public');
    const mcpStarts = readFileSync(mcpMarker, 'utf8');
    expect(mcpStarts).toContain('start');
    const bindings = readdirSync(join(profileDir, 'muskeg-hub-direct-threads')).sort();
    expect(bindings.some(name => name.endsWith('.thread'))).toBe(true);
    savedId = null;
    inputs.length = 0;
    modelRequests.length = 0;
    toolLists.length = 0;
    let claims = 0;
    const claim = async () => { claims++; return claims === 1; };
    await expect(run('Refused claim.', 'private-refused', async () => false)).rejects.toThrow('first start');
    expect(inputs).toHaveLength(0);
    await expect(run('Revoked claim.', 'private-revoked', async () => { current = false; return true; })).rejects.toThrow('no longer authorized');
    current = true;
    expect(inputs).toHaveLength(0);
    await run('Private first turn sentinel.', 'private-fixture', claim);
    expect(claims).toBe(1);
    expect(savedId).toBeNull();
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).not.toContain('Prior public history sentinel.');
    expect(inputs[0]).not.toContain('PRIVATE_FIXTURE_PROJECT_INSTRUCTIONS_SENTINEL');
    expect(modelRequests[0]).not.toContain('Prior public history sentinel.');
    expect(modelRequests[0]).not.toContain('PRIVATE_FIXTURE_PROJECT_INSTRUCTIONS_SENTINEL');
    expect(toolLists[0]).toEqual([]);
    expect(readFileSync(mcpMarker, 'utf8')).toBe(mcpStarts);
    expect(readdirSync(join(profileDir, 'muskeg-hub-direct-threads')).sort()).toEqual(bindings);
    const privateArgs = launches.at(-1)!;
    for (const feature of privateDisabledFeatures) {
      expect(privateArgs.some((arg, i) => arg === '--disable' && privateArgs[i + 1] === feature)).toBe(true);
      expect(privateArgs.some((arg, i) => arg === '--enable' && privateArgs[i + 1] === feature)).toBe(false);
    }
    savedId = DIRECT_CODEX_ID_PREFIX + 'eec07e57-f42f-4e3a-97fa-1042fc8aa205';
    await expect(run('Private resume must fail.', 'private-fixture', claim)).rejects.toThrow('cannot resume');
    expect(claims).toBe(1);
    expect(inputs).toHaveLength(1);
    savedId = null;
    await expect(run('Private replay must fail.', 'private-fixture', claim)).rejects.toThrow('first start');
    expect(claims).toBe(2);
    expect(inputs).toHaveLength(1);
    inputs.length = 0;
    modelRequests.length = 0;
    toolLists.length = 0;
    await run('First public fixture turn.');
    expect(savedId).toMatch(new RegExp('^' + DIRECT_CODEX_ID_PREFIX));
    await run('Second public fixture turn.');
    expect(inputs).toHaveLength(2);
    expect(inputs[0]).toContain('First public fixture turn.');
    expect(inputs[0]).not.toContain('Private first turn sentinel.');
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
