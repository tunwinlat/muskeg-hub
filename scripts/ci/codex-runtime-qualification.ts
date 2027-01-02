import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { release, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { CodexAppServerClient, CodexExecutionUnavailableError } from '../../packages/shared/src/agent/backend/codex/app-server-client.ts';

const windows = process.platform === 'win32';
assert(process.arch === 'x64' && (windows || process.platform === 'linux'), 'Requires x64 Windows or x64 Linux');
const args = process.argv.slice(2);
assert(args.length === 0 || (args.length === 1 && ['--require-mxc', '--stdio-only'].includes(args[0] ?? '')),
  'Use at most one of --require-mxc or --stdio-only');
const requireMxc = args[0] === '--require-mxc';
assert(!requireMxc || windows, 'Strict MXC qualification requires Windows');

const versionPin = '0.180.0';
const platform = windows ? 'win32-x64' : 'linux-x64';
const target = windows ? 'x86_64-pc-windows-msvc' : 'x86_64-unknown-linux-musl';
const pkg = resolve(`node_modules/@openai/codex-${platform}`);
const executable = join(pkg, 'vendor', target, 'bin', windows ? 'codex.exe' : 'codex');
const manifest = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));
assert.equal(manifest.version, `${versionPin}-${platform}`, 'Unexpected Codex platform package');

// This fixture owns the entire tool catalog and never dispatches application tools.
const LIST_TOOL = 'qualification_list';
const CALL_TOOL = 'qualification_read';
const dynamicTools = [
  { name: LIST_TOOL, description: 'List the synthetic qualification tool.', inputSchema: {
    type: 'object', properties: {}, additionalProperties: false,
  } },
  { name: CALL_TOOL, description: 'Read a synthetic string.', inputSchema: {
    type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false,
  } },
];

function redactThread(message: string) {
  return message.replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, '<ephemeral-thread>');
}

function git(...args: string[]) {
  const result = spawnSync('git', args, { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, 'Git provenance check failed');
  return result.stdout.trim();
}

function sha256(path: string) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

const source = git('rev-parse', 'HEAD');
if (process.env.GITHUB_ACTIONS === 'true') assert.equal(source, process.env.GITHUB_SHA);
assert.equal(git('status', '--porcelain', '--untracked-files=no'), '');
console.log(JSON.stringify({
  source,
  runtime: manifest.version,
  platform,
  osRelease: release(),
  upstreamCodex: 'cc8ab2ea5654c15673ca3095fee461c88429a0c3',
  exeSha256: sha256(executable),
  lockBlob: git('rev-parse', 'HEAD:bun.lock'),
  lockSha256: sha256('bun.lock'),
  fixtureSha256: sha256(import.meta.path),
}));

const systemRoot = process.env.SystemRoot;
if (windows) {
  assert(systemRoot && process.env.SystemDrive && process.env.LOCALAPPDATA, 'Required Windows platform paths are absent');
}
const root = mkdtempSync(join(tmpdir(), 'codex-qualification-'));
const home = join(root, 'home');
const cwd = join(root, 'work');
const codexHome = join(home, 'codex');
const config = join(codexHome, 'config.toml');
// Use Windows platform paths required by MXC, with all credentials, proxy
// settings, Codex overrides and application config variables omitted.
const env = {
  HOME: home,
  CODEX_HOME: codexHome,
  XDG_CONFIG_HOME: join(home, 'config'),
  XDG_CACHE_HOME: join(home, 'cache'),
  XDG_DATA_HOME: join(home, 'data'),
  XDG_STATE_HOME: join(home, 'state'),
  TMPDIR: root,
  ...(windows ? {
    SystemRoot: systemRoot,
    SystemDrive: process.env.SystemDrive,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    Path: join(systemRoot!, 'System32'),
    COMSPEC: join(systemRoot!, 'System32', 'cmd.exe'),
    USERPROFILE: home,
    APPDATA: join(home, 'appdata'),
    TEMP: root,
    TMP: root,
  } : { PATH: '/usr/bin:/bin' }),
};

function command(file: string, args: string[]) {
  const result = spawnSync(file, args, { cwd, env, encoding: 'utf8', timeout: 25_000, maxBuffer: 1024 * 1024, windowsHide: true });
  if (result.error || result.status === null) throw new Error('Fixture process failed to launch or timed out');
  return result;
}

function resumeSchema() {
  const output = join(root, 'schema');
  const result = command(executable, ['app-server', 'generate-json-schema', '--experimental', '--out', output]);
  assert.equal(result.status, 0, 'Cannot obtain the pinned runtime schema');
  const properties = (type: string) => Object.keys(JSON.parse(readFileSync(join(output, 'v2', `${type}.json`), 'utf8')).properties);
  const start = properties('ThreadStartParams');
  const resume = properties('ThreadResumeParams');
  const response = properties('ThreadResumeResponse');
  assert(start.includes('dynamicTools') && start.includes('isolatedDynamicTools'));
  assert(properties('ThreadStartResponse').includes('isolatedDynamicTools'));
  const resumeFields = ['dynamicTools', 'isolatedDynamicTools', 'effectiveTools', 'toolCatalogDigest'];
  assert(!resumeFields.some(field => resume.includes(field) || response.includes(field)), 'Re-evaluate the pinned resume contract');
  console.log(JSON.stringify({ phase: 'resume-schema', start, resume, response }));
}

async function productionStdio() {
  const client = await CodexAppServerClient.start({ executable, cwd, env });
  try {
    const account = await client.request('account/read', { refreshToken: false }) as { account: unknown };
    assert(account.account === null, 'Expected an isolated signed-out Codex account');
    if (windows) await assert.rejects(client.request('thread/start', { cwd }), CodexExecutionUnavailableError);
  } finally {
    await client.closeAndWait();
  }
  console.log(JSON.stringify({ phase: 'production-stdio', result: 'passed', account: 'signed-out', windowsThreadGuard: windows ? 'refused' : 'not-applicable' }));
}

async function vendorStdio() {
  let modelRequests = 0;
  let phase = 'turn';
  const unexpectedRequests: Array<{
    phase: string; includesPrompt: boolean; includesToolResult: boolean; matchesTurnRequest: boolean;
  }> = [];
  const turnRequests = new Set<string>();
  const model = Bun.serve({
    hostname: '127.0.0.1', port: 0, maxRequestBodySize: 1024 * 1024,
    async fetch(req) {
      if (req.method !== 'POST' || new URL(req.url).pathname !== '/v1/responses') {
        return new Response(null, { status: 404 });
      }
      const body = await req.json() as {
        tools?: Array<{ name?: string }>;
        input?: Array<{ type?: string; call_id?: string; output?: unknown }>;
      };
      if (modelRequests === 0 && (!JSON.stringify(body).includes('HOSTED_PROMPT')
          || body.tools?.length !== dynamicTools.length
          || !dynamicTools.every(tool => body.tools?.some(candidate => candidate.name === tool.name)))) {
        return new Response(null, { status: 400 });
      }
      const n = ++modelRequests;
      const bodyText = JSON.stringify(body);
      const digest = createHash('sha256').update(bodyText).digest('hex');
      if (n <= 3) turnRequests.add(digest);
      else if (unexpectedRequests.length < 8) {
        unexpectedRequests.push({
          phase,
          includesPrompt: bodyText.includes('HOSTED_PROMPT'),
          includesToolResult: bodyText.includes('HOSTED_TOOL_RESULT'),
          matchesTurnRequest: turnRequests.has(digest),
        });
      }
      const priorOutput = body.input?.find(input => input.type === 'function_call_output' && input.call_id === `call_${n - 1}`);
      if ((n === 2 && !JSON.stringify(priorOutput ?? {}).includes(CALL_TOOL)) ||
          (n === 3 && !JSON.stringify(priorOutput ?? {}).includes('HOSTED_TOOL_RESULT')) || n > 3) {
        return new Response(null, { status: 400 });
      }
      const item = n <= 2 ? {
        type: 'function_call', id: `fc_${n}`, call_id: `call_${n}`,
        name: n === 1 ? LIST_TOOL : CALL_TOOL,
        arguments: JSON.stringify(n === 1 ? {} : { value: 'hello' }),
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
    let threadId = '';
    let turnId: string;
    let liveError: { code: number; message: string } | undefined;
    let persistentError: { code: number; message: string } | undefined;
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
          let check = 'parse';
          try {
            const event = JSON.parse(line);
            if (!event.method && (event.id === 4 || event.id === 5)) {
              check = event.id === 4 ? 'live-resume-refusal' : 'persistent-start-refusal';
              assert(event.error && Number.isInteger(event.error.code) && typeof event.error.message === 'string');
              if (event.id === 4) {
                assert.match(event.error.message, /isolated|ephemeral|no rollout/i);
                liveError = { code: event.error.code, message: redactThread(event.error.message) };
                phase = 'persistent-start';
                send('thread/start', {
                  cwd, model: 'gpt-5.4', ephemeral: false, approvalPolicy: 'never', sandbox: 'read-only',
                  baseInstructions: 'Fixed synthetic fixture.', developerInstructions: 'Only use the fixed synthetic fixture.',
                  dynamicTools, isolatedDynamicTools: true, environments: [],
                }, 5);
              } else {
                assert.match(event.error.message, /ephemeral/i);
                persistentError = { code: event.error.code, message: event.error.message };
                resolveTurn();
              }
              return;
            }
            check = 'rpc-error';
            if (event.error) throw new Error('Unexpected vendor RPC failure');
            if (event.method && event.id != null) {
              check = 'dynamic-callback';
              const request = event.params;
              assert(event.method === 'item/tool/call' && request.threadId === threadId && request.turnId === turnId);
              callbacks++;
              const expected = callbacks === 1
                ? { tool: LIST_TOOL, args: {}, output: CALL_TOOL }
                : { tool: CALL_TOOL, args: { value: 'hello' }, output: 'HOSTED_TOOL_RESULT' };
              assert(callbacks <= 2 && request.tool === expected.tool);
              assert.deepEqual(request.arguments, expected.args);
              child.stdin.write(JSON.stringify({
                id: event.id,
                result: { success: true, contentItems: [{ type: 'inputText', text: expected.output }] },
              }) + '\n');
              // Requests and replies have independent ID spaces.
              return;
            }
            if (!event.method && event.id === 1) {
              send('initialized');
              send('thread/start', {
                cwd, model: 'gpt-5.4', ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only',
                baseInstructions: 'Fixed synthetic fixture.', developerInstructions: 'Only use the fixed synthetic fixture.',
                dynamicTools, isolatedDynamicTools: true, environments: [],
              }, 2);
            }
            if (!event.method && event.id === 2) {
              check = 'isolated-start-acknowledgment';
              assert.equal(event.result.isolatedDynamicTools, true, 'Vendor did not acknowledge isolated dynamic tools');
              threadId = event.result.thread.id;
              send('turn/start', {
                threadId, input: [{ type: 'text', text: 'HOSTED_PROMPT', text_elements: [] }],
              }, 3);
            }
            if (event.method === 'turn/started' && event.params.threadId === threadId && !turnId) {
              turnId = event.params.turn.id;
            }
            if (!event.method && event.id === 3) {
              check = 'turn-start-response';
              const started = event.result.turn.id;
              assert(typeof started === 'string' && (!turnId || turnId === started));
              turnId = started;
            }
            if (event.method === 'item/completed' && event.params.threadId === threadId &&
                event.params.turnId === turnId && event.params.item.type === 'agentMessage') {
              reply = event.params.item.text === 'HOSTED_REPLY';
            }
            if (event.method === 'turn/completed' && event.params.threadId === threadId &&
                event.params.turn.id === turnId) {
              check = 'turn-completion';
              assert.equal(event.params.turn.status, 'completed');
              assert(reply && modelRequests === 3 && callbacks === 2, 'Missing exact loopback model response');
              phase = 'live-resume';
              send('thread/resume', { threadId, dynamicTools, isolatedDynamicTools: true }, 4);
            }
          } catch {
            reject(new Error(`Vendor stdio failed: ${JSON.stringify({ check, phase, reply, callbacks, modelRequests, unexpectedRequests })}`));
          }
        });
        send('initialize', {
          clientInfo: { name: 'hosted_fixture', version: '1' },
          capabilities: { experimentalApi: true, requestAttestation: false },
        }, 1);
      });
    } finally {
      phase = 'live-server-close';
      clearTimeout(timeout);
      lines.close();
      child.kill();
      await closed;
    }
    assert(liveError && persistentError);
    phase = 'cold-resume';
    const coldError = await probeColdResume(threadId);
    assert.equal(modelRequests, 3, `A resume probe reached the synthetic model: ${JSON.stringify(unexpectedRequests)}`);
    console.log(JSON.stringify({ phase: 'isolated-codex-resume', live: liveError, persistentStart: persistentError, cold: coldError }));
  } finally {
    model.stop(true);
  }
  console.log(JSON.stringify({ phase: 'vendor-stdio', result: 'passed', isolatedDynamicTools: true, callbacks: 2 }));
}

async function probeColdResume(threadId: string): Promise<{ code: number; message: string }> {
  assert(threadId);
  const child = spawn(executable, ['app-server', '--listen', 'stdio://'], {
    cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const closed = new Promise(resolve => child.once('close', resolve));
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const send = (message: object) => child.stdin.write(JSON.stringify(message) + '\n');
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise((resolveReply, reject) => {
      const failed = () => reject(new Error('Cold app-server resume did not provide a refusal'));
      timeout = setTimeout(failed, 15_000);
      child.once('error', failed);
      child.stdin.on('error', failed);
      void closed.then(failed);
      lines.on('line', line => {
        try {
          const event = JSON.parse(line);
          if (event.id === 1) {
            assert(event.result && !event.error);
            send({ method: 'initialized' });
            send({ id: 2, method: 'thread/resume', params: { threadId, dynamicTools, isolatedDynamicTools: true } });
          } else if (event.id === 2) {
            assert(event.error && Number.isInteger(event.error.code) && typeof event.error.message === 'string');
            assert.match(event.error.message, /not found|no rollout|unknown thread|does not exist/i);
            resolveReply({ code: event.error.code, message: redactThread(event.error.message) });
          }
        } catch { failed(); }
      });
      send({ id: 1, method: 'initialize', params: {
        clientInfo: { name: 'hosted_fixture', version: '1' },
        capabilities: { experimentalApi: true, requestAttestation: false },
      } });
    });
  } finally {
    clearTimeout(timeout);
    lines.close();
    child.kill();
    await closed;
  }
}

function strictMxc() {
  if (!windows) {
    console.log(JSON.stringify({ phase: 'strict-mxc', result: 'not-applicable' }));
    return;
  }
  const allowed = 'HOSTED_ALLOWED';
  const denied = 'HOSTED_DENIED';
  writeFileSync(join(cwd, 'allowed.txt'), allowed);
  const denyPath = join(cwd, 'denied.txt');
  writeFileSync(denyPath, denied);
  const cmd = join(systemRoot!, 'System32', 'cmd.exe');
  const args = (name: 'allowed.txt' | 'denied.txt') => ['/d', '/c', 'type', name];
  for (const [name, marker] of [['allowed.txt', allowed], ['denied.txt', denied]] as const) {
    const control = command(cmd, args(name));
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
  const sandbox = (name: 'allowed.txt' | 'denied.txt') => command(executable, [
    '-c', 'windows.sandbox="mxc"', 'sandbox',
    '--permission-profile', 'fixture', '--include-managed-config', '--', cmd, ...args(name),
  ]);
  const positive = sandbox('allowed.txt');
  if (positive.status !== 0) {
    const result = positive.stdout + positive.stderr;
    const hresult = result.match(/CreateProcessSecurityEnvironment[^\r\n]*?(0x[0-9a-f]{8})/i)?.[1];
    const unavailable = result.match(/native MXC is unavailable on this (?:executor|Windows build)/i)?.[0];
    if (unavailable) {
      console.log(JSON.stringify({ phase: 'strict-mxc', result: 'unavailable', reason: unavailable, exit: positive.status }));
      if (requireMxc) throw new Error('Strict MXC workload is required on this client');
      return;
    }
    console.error(JSON.stringify({ phase: 'strict-mxc', result: 'failed', exit: positive.status, hresult }));
    throw new Error('Strict MXC failed to launch the permitted workload');
  }
  assert.equal(positive.stdout.trim(), allowed, 'Strict MXC allowed-read output did not match');
  const negative = sandbox('denied.txt');
  assert(negative.status === 1 && !negative.stdout.trim() && /access is denied/i.test(negative.stderr),
    'Strict MXC did not demonstrate a child-process access denial');
  console.log(JSON.stringify({ phase: 'strict-mxc', result: 'passed', hostReads: 2, sandboxAllowed: true, sandboxDenied: true }));
}

try {
  mkdirSync(codexHome, { recursive: true });
  if (env.APPDATA) mkdirSync(env.APPDATA, { recursive: true });
  mkdirSync(cwd);
  writeFileSync(config, 'analytics.enabled = false\n');
  const version = command(executable, ['--version']);
  assert(version.status === 0 && version.stdout.trim() === `codex-cli ${versionPin}`, 'Unexpected runtime version');
  const failures = [];
  const phases = [
    ['production-stdio', productionStdio],
    ['resume-schema', resumeSchema],
    ['vendor-stdio', vendorStdio],
    ['strict-mxc', strictMxc],
  ] as const;
  for (const [phase, run] of phases) {
    if (phase === 'strict-mxc' && args[0] === '--stdio-only') continue;
    try {
      await run();
    } catch (error) {
      console.error(JSON.stringify({ phase, result: 'failed', reason: error instanceof Error ? error.message : 'Fixture failed' }));
      failures.push(phase);
    }
  }
  assert.equal(failures.length, 0, `Failed phases: ${failures.join(', ')}`);
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
