import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { PRIVATE_TOOLS, PRIVATE_LIST_TOOL, PRIVATE_CALL_TOOL } from '../../packages/shared/src/agent/backend/codex/private-tool-contract.ts';
import { CodexAppServerClient, CodexExecutionUnavailableError } from '../../packages/shared/src/agent/backend/codex/app-server-client.ts';

assert(process.platform === 'win32' && process.arch === 'x64' && process.env.RUNNER_ENVIRONMENT === 'github-hosted',
  'Requires a disposable hosted Windows x64 runner');
const pkg = resolve('node_modules/@openai/codex-win32-x64');
const executable = join(pkg, 'vendor/x86_64-pc-windows-msvc/bin/codex.exe');
assert.equal(JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')).version, '0.180.0-win32-x64');

function git(...args: string[]) {
  const result = spawnSync('git', args, { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, 'Git provenance check failed');
  return result.stdout.trim();
}

function sha256(path: string) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

const source = git('rev-parse', 'HEAD');
assert.equal(source, process.env.GITHUB_SHA);
assert.equal(git('status', '--porcelain', '--untracked-files=no'), '');
console.log(JSON.stringify({
  source,
  privateCallerSource: 'ec6eeb00a9015898564823fe6e5c3b108a2a1dee',
  upstreamCodex: 'cc8ab2ea5654c15673ca3095fee461c88429a0c3',
  exeSha256: sha256(executable),
  lockSha256: sha256('bun.lock'),
  fixtureSha256: sha256(import.meta.path),
}));

const root = mkdtempSync(join(tmpdir(), 'codex-hosted-'));
const home = join(root, 'home');
const cwd = join(root, 'work');
const codexHome = join(home, 'codex');
const config = join(codexHome, 'config.toml');
const systemRoot = process.env.SystemRoot!;
const cmd = join(systemRoot, 'System32', 'cmd.exe');
// Use Windows platform paths required by MXC, with all credentials, proxy
// settings, Codex overrides and application config variables omitted.
const env = {
  SystemRoot: systemRoot,
  SystemDrive: process.env.SystemDrive!,
  LOCALAPPDATA: process.env.LOCALAPPDATA!,
  Path: join(systemRoot, 'System32'),
  COMSPEC: cmd,
  HOME: home,
  USERPROFILE: home,
  APPDATA: join(home, 'appdata'),
  CODEX_HOME: codexHome,
  TEMP: root,
  TMP: root,
};

function command(file: string, args: string[]) {
  const result = spawnSync(file, args, { cwd, env, encoding: 'utf8', timeout: 25_000, windowsHide: true });
  if (result.error || result.status === null) throw new Error('Fixture process failed to launch or timed out');
  return result;
}

async function productionStdio() {
  const client = await CodexAppServerClient.start({ executable, cwd, env });
  try {
    const account = await client.request('account/read', { refreshToken: false }) as { account: unknown };
    assert(account.account === null, 'Expected an isolated signed-out Codex account');
    await assert.rejects(client.request('thread/start', { cwd }), CodexExecutionUnavailableError);
  } finally {
    await client.closeAndWait();
  }
  console.log('production-stdio: signed-out account/read and guarded thread/start verified');
}

async function vendorStdio() {
  let modelRequests = 0;
  const model = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      if (req.method !== 'POST' || new URL(req.url).pathname !== '/v1/responses') {
        return new Response(null, { status: 404 });
      }
      const body = await req.json() as {
        tools?: Array<{ name?: string }>;
        input?: Array<{ type?: string; call_id?: string; output?: unknown }>;
      };
      if (modelRequests === 0 && (!JSON.stringify(body).includes('HOSTED_PROMPT')
          || body.tools?.length !== PRIVATE_TOOLS.length
          || !PRIVATE_TOOLS.every(tool => body.tools?.some(candidate => candidate.name === tool.name)))) {
        return new Response(null, { status: 400 });
      }
      const n = ++modelRequests;
      const priorOutput = body.input?.find(input => input.type === 'function_call_output' && input.call_id === `call_${n - 1}`);
      if ((n === 2 && !JSON.stringify(priorOutput ?? {}).includes('mcp__fixture__read')) ||
          (n === 3 && !JSON.stringify(priorOutput ?? {}).includes('HOSTED_TOOL_RESULT')) || n > 3) {
        return new Response(null, { status: 400 });
      }
      const item = n <= 2 ? {
        type: 'function_call', id: `fc_${n}`, call_id: `call_${n}`,
        name: n === 1 ? PRIVATE_LIST_TOOL : PRIVATE_CALL_TOOL,
        arguments: JSON.stringify(n === 1 ? {} : { name: 'mcp__fixture__read', arguments: { value: 'hello' } }),
        status: 'completed',
      } : {
        type: 'message', id: 'fixture-message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: 'HOSTED_REPLY', annotations: [] }],
      };
      const events = [
        { type: 'response.output_item.done', item },
        { type: 'response.completed', response: { id: `resp_${n}`, status: 'completed' } },
      ];
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  });
  try {
    writeFileSync(config, `model_provider = "fixture"
analytics.enabled = false
[model_providers.fixture]
name = "fixture"
wire_api = "responses"
base_url = "http://127.0.0.1:${model.port}/v1"
`);
    // The vendor protocol fixture has no application bridge and offers no
    // execution permissions. The production client's Windows guard stays on.
    const child = spawn(executable, ['app-server', '--listen', 'stdio://'], {
      cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    const closed = new Promise(resolve => child.once('close', resolve));
    child.stderr.resume();
    child.stdin.on('error', () => child.kill());
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let reply = false;
    let callbacks = 0;
    let threadId: string;
    let turnId: string;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolveTurn, reject) => {
        timeout = setTimeout(() => reject(new Error('Vendor stdio turn timed out')), 30_000);
        const send = (method: string, params?: object, id?: number) => {
          child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
        };
        child.on('error', () => reject(new Error('Vendor stdio launch failed')));
        void closed.then(() => reject(new Error('Vendor stdio exited before turn completion')));
        lines.on('line', line => {
          try {
            const event = JSON.parse(line);
            if (event.error) throw new Error('Unexpected vendor RPC failure');
            if (event.method && event.id != null) {
              const request = event.params;
              assert(event.method === 'item/tool/call' && request.threadId === threadId && request.turnId === turnId);
              callbacks++;
              const expected = callbacks === 1
                ? { tool: PRIVATE_LIST_TOOL, args: {}, output: 'mcp__fixture__read' }
                : { tool: PRIVATE_CALL_TOOL, args: { name: 'mcp__fixture__read', arguments: { value: 'hello' } }, output: 'HOSTED_TOOL_RESULT' };
              assert(callbacks <= 2 && request.tool === expected.tool);
              assert.deepEqual(request.arguments, expected.args);
              child.stdin.write(JSON.stringify({
                id: event.id,
                result: { success: true, contentItems: [{ type: 'inputText', text: expected.output }] },
              }) + '\n');
            }
            if (event.id === 1) {
              send('initialized');
              send('thread/start', {
                cwd, model: 'gpt-5.4', ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only',
                baseInstructions: 'Fixed synthetic fixture.', developerInstructions: 'Only use the fixed synthetic fixture.',
                dynamicTools: PRIVATE_TOOLS, isolatedDynamicTools: true, environments: [],
              }, 2);
            }
            if (event.id === 2) {
              assert.equal(event.result.isolatedDynamicTools, true, 'Vendor did not acknowledge isolated dynamic tools');
              threadId = event.result.thread.id;
              send('turn/start', {
                threadId, input: [{ type: 'text', text: 'HOSTED_PROMPT', text_elements: [] }],
              }, 3);
            }
            if (event.method === 'turn/started') turnId = event.params.turn.id;
            if (event.method === 'item/completed' && event.params.item.type === 'agentMessage') {
              reply = event.params.item.text === 'HOSTED_REPLY';
            }
            if (event.method === 'turn/completed') {
              assert.equal(event.params.turn.status, 'completed');
              assert(reply && modelRequests === 3 && callbacks === 2, 'Missing exact loopback model response');
              resolveTurn();
            }
          } catch {
            reject(new Error('Vendor stdio protocol or model assertion failed'));
          }
        });
        send('initialize', {
          clientInfo: { name: 'hosted_fixture', version: '1' },
          capabilities: { experimentalApi: true, requestAttestation: false },
        }, 1);
      });
    } finally {
      clearTimeout(timeout);
      lines.close();
      child.kill();
      await closed;
    }
  } finally {
    model.stop(true);
  }
  console.log('vendor-stdio: ephemeral synthetic loopback turn completed with two thread-and-turn-bound callbacks');
}

function strictMxc() {
  const allowed = 'HOSTED_ALLOWED';
  const denied = 'HOSTED_DENIED';
  writeFileSync(join(cwd, 'allowed.txt'), allowed);
  const denyPath = join(cwd, 'denied.txt');
  writeFileSync(denyPath, denied);
  const args = (name: string) => ['/d', '/c', 'type', name];
  for (const [name, marker] of [['allowed.txt', allowed], ['denied.txt', denied]]) {
    const control = command(cmd, args(name!));
    assert(control.status === 0 && control.stdout.trim() === marker, 'Unsandboxed fixture control failed');
  }
  writeFileSync(config, `default_permissions = "fixture"
[windows]
sandbox = "mxc"
[permissions.fixture.filesystem]
":root" = "read"
${JSON.stringify(denyPath)} = "deny"
[permissions.fixture.network]
enabled = false
`);
  const sandbox = (name: string) => command(executable, [
    '-c', 'windows.sandbox="mxc"', 'sandbox',
    '--permission-profile', 'fixture', '--include-managed-config', '--', cmd, ...args(name),
  ]);
  const positive = sandbox('allowed.txt');
  if (positive.status !== 0) {
    const result = positive.stdout + positive.stderr;
    const hresult = result.match(/CreateProcessSecurityEnvironment[^\r\n]*?(0x[0-9a-f]{8})/i)?.[1];
    const unavailable = result.match(/native MXC is unavailable on this (?:executor|Windows build)/i)?.[0];
    const reason = hresult ? 'CreateProcessSecurityEnvironment failed' : unavailable;
    if (reason) {
      console.log(JSON.stringify({ phase: 'strict-mxc', result: 'blocked', reason, exit: positive.status, hresult }));
      console.log('::warning::Strict MXC workload did not execute on this hosted image');
      return;
    }
    console.error(JSON.stringify({ phase: 'strict-mxc', result: 'unexpected-launch-failure', exit: positive.status }));
    throw new Error('Strict MXC launch failed without a recognized capability diagnostic');
  }
  assert.equal(positive.stdout.trim(), allowed, 'Strict MXC allowed-read output did not match');
  const negative = sandbox('denied.txt');
  assert(negative.status === 1 && !negative.stdout.trim() && /access is denied/i.test(negative.stderr),
    'Strict MXC did not demonstrate a child-process access denial');
  console.log('strict-mxc: both host controls passed, allowed sandbox read passed, denied sandbox read refused');
}

try {
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(env.APPDATA, { recursive: true });
  mkdirSync(cwd);
  writeFileSync(config, 'analytics.enabled = false\n');
  const version = command(executable, ['--version']);
  assert(version.status === 0 && version.stdout.trim() === 'codex-cli 0.180.0', 'Unexpected runtime version');
  const failures = [];
  for (const phase of [productionStdio, vendorStdio, strictMxc]) {
    try {
      await phase();
    } catch (error) {
      console.error(phase.name, error instanceof Error ? error.message : 'Fixture failed');
      failures.push(phase.name);
    }
  }
  assert.equal(failures.length, 0, `Failed phases: ${failures.join(', ')}`);
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
