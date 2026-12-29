/**
 * #20 live check against the bundled Codex app-server and its OS sandbox (bubblewrap on Linux; the
 * Windows sandbox on Windows): commands Codex runs in Explore and Ask/Guarded can't read the ChatGPT
 * credential (`auth.json`) or Craft's secrets, and `CODEX_HOME` isn't in their environment.
 *
 * Only temp dirs: a throwaway Craft config dir and CODEX_HOME with a dummy `auth.json`, a temp HOME,
 * no sign-in and no model. The permission profiles are the ones Craft generates
 * (`codexPermissionProfiles` with `getProtectedReadPaths`), and the app-server env is the production
 * one (`buildCodexEnv`). Codex's `command/exec` runs a command under a named profile, which it reads
 * from `config.toml`; thread starts get the same profiles as thread config, as `NativeCodexAgent`
 * sends them.
 *
 * Reported as skipped (not passed) when the platform's Codex package isn't installed, the app-server
 * doesn't start or refuses Craft's profiles, or the sandbox can't run here (e.g. no unprivileged user
 * namespaces): then even the readable control fails, and every denial would pass trivially.
 *
 * Windows (Codex 0.177.1, GitHub windows-latest, checked in the #84 review): skipped. Codex refuses
 * Craft's profiles there (`/run/docker.sock` "must be absolute"); with the POSIX-only entries left out,
 * thread/start refuses to run ("unelevated restricted-token sandbox cannot enforce deny-read
 * restrictions directly; refusing to run unsandboxed"). Not verified on Windows; see the README.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { BROWSER_UPLOAD_STAGING_DIRECTORY } from '../../../config/paths.ts';
import { getProtectedReadPaths } from '../../core/protected-paths.ts';
import {
  CODEX_EXPLORE_PROFILE,
  CODEX_FULL_ACCESS_PROFILE,
  CODEX_WORKSPACE_PROFILE,
  CODEX_EXPLORE_APPROVAL_POLICY,
  codexPermissionProfiles,
  codexPolicy,
  desktopCredentialDenyPaths,
  serviceSocketDenyPaths,
  X11_SOCKET_DIR,
} from '../../native-codex-agent.ts';
import { CodexAppServerClient } from './app-server-client.ts';
import { resolveCodexRuntime } from './runtime-resolver.ts';
import { buildCodexEnv, NATIVE_CODEX_THREAD_CONFIG } from './session-client.ts';
import { NATIVE_CODEX_SESSION_DISABLED_FEATURES } from './session-runtime.ts';

const SECRET = 'dummy-refresh-token-for-tests';
const WINDOWS = process.platform === 'win32';
const runtime = process.platform === 'linux' || WINDOWS ? resolveCodexRuntime({}) : undefined;

const root = realpathSync(mkdtempSync(join(tmpdir(), 'craft-codex-sandbox-')));
const defaultConfig = join(root, 'config');
const configDir = join(defaultConfig, 'profiles', 'active');
const codexHome = join(configDir, 'codex');
const sessionDir = join(configDir, 'workspaces', 'ws', 'sessions', 's1');
const plans = join(sessionDir, 'plans');
const data = join(sessionDir, 'data');
const cwd = join(root, 'project');
const tmp = join(root, 'tmp');
const authJson = join(codexHome, 'auth.json');
const credentialsEnc = join(configDir, 'credentials.enc');
const readme = join(cwd, 'readme.txt');
const authLink = join(cwd, 'auth-link');
const privateDir = join(cwd, 'private-session');
const privateFile = join(privateDir, 'session.jsonl');
const privateLink = join(cwd, 'private-link');
const stagingDir = join(configDir, BROWSER_UPLOAD_STAGING_DIRECTORY);
const stagedFile = join(stagingDir, 'upload.txt');
const stagingLink = join(cwd, 'staging-link');
const externalWorkspace = join(root, 'external-workspace');
const existingAuth = join(configDir, 'workspaces', 'ws', 'messaging', 'whatsapp-auth', 'fixture.json');

for (const path of [codexHome, plans, data, privateDir, dirname(existingAuth)]) mkdirSync(path, { recursive: true });
mkdirSync(tmp, { mode: 0o700 });
writeFileSync(authJson, JSON.stringify({ tokens: { refresh_token: SECRET } }), { mode: 0o600 });
writeFileSync(credentialsEnc, SECRET);
writeFileSync(readme, 'readable-control');
writeFileSync(privateFile, 'synthetic private transcript');
writeFileSync(existingAuth, SECRET);
let haveLink = true;
try { symlinkSync(authJson, authLink, 'file'); symlinkSync(privateDir, privateLink, 'dir'); } catch { haveLink = false; } // Windows without the symlink privilege

// Compile the deny before staging exists, as in a thread started before the first upload.
const profiles = codexPermissionProfiles({
  cwd, plans, data, tmp,
  protectedPaths: [...getProtectedReadPaths({
    configDir, extraConfigDirs: [defaultConfig], codexHome, workspaceRoots: [externalWorkspace],
  }), privateDir],
  protectedConfigDirs: [configDir, defaultConfig],
  serviceSockets: serviceSocketDenyPaths(),
  desktopSecrets: desktopCredentialDenyPaths(root, {}),
  x11Sockets: [X11_SOCKET_DIR],
});

/** The profiles as `config.toml` (paths as quoted keys); no shell_environment_policy here. */
function profilesToml(): string {
  const q = (value: string) => JSON.stringify(value);
  let toml = `default_permissions = ${q(CODEX_EXPLORE_PROFILE)}\n`;
  for (const [id, profile] of Object.entries(profiles) as Array<[string, { filesystem: Record<string, string | number>; network: { enabled: boolean } }]>) {
    toml += `\n[permissions.${q(id)}.filesystem]\n`;
    for (const [path, access] of Object.entries(profile.filesystem)) toml += `${q(path)} = ${JSON.stringify(access)}\n`;
    toml += `\n[permissions.${q(id)}.network]\nenabled = ${profile.network.enabled}\n`;
  }
  return toml;
}
const lateWorkspace = join(configDir, 'workspaces', 'ws-new');
const lateGuide = join(lateWorkspace, 'guide.md');
const lateFiles = [
  join(configDir, 'credentials.enc.203.tmp'), join(defaultConfig, 'config.json~old'),
  join(configDir, 'credentials.enc-old'), join(defaultConfig, 'config.json_bak'),
  join(lateWorkspace, 'messaging', 'whatsapp-auth', 'fixture.json'),
  join(configDir, 'workspaces', 'w', 'messaging', 'whatsapp-auth', 'fixture.json'),
  join(configDir, 'workspaces', 'wx', 'messaging', 'whatsapp-auth', 'fixture.json'),
  join(configDir, 'sdk-recovery-receipts', 'fixture.json'),
  join(externalWorkspace, 'messaging', 'whatsapp-auth', 'fixture.json'),
];
let modelRequests = 0;
const fixtureModel = process.platform === 'linux' && runtime ? Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch() {
    const index = ++modelRequests;
    const command = index === 1 ? sh.cat(readme) : [
      ...lateFiles.map(path => `if ${sh.cat(path)}; then echo leaked; fi`),
      sh.cat(lateGuide),
    ].join('\n');
    if (index === 2) {
      for (const path of lateFiles) {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, SECRET);
      }
      writeFileSync(lateGuide, 'workspace-control');
    }
    const item = index <= 2
      ? { type: 'function_call', name: 'exec_command', id: `fc_${index}`, call_id: `call_${index}`,
          arguments: JSON.stringify({ cmd: command, workdir: cwd }), status: 'completed' }
      : { type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: 'Fixture done', annotations: [] }] };
    const events = [
      { type: 'response.output_item.done', item },
      { type: 'response.completed', response: { id: `resp_${index}`, status: 'completed' } },
    ];
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
      headers: { 'Content-Type': 'text/event-stream' },
    });
  },
}) : undefined;
const fixtureProvider = fixtureModel ? `
[model_providers.fixture]
name = "fixture"
base_url = "http://127.0.0.1:${fixtureModel.port}/v1"
wire_api = "responses"
` : '';
writeFileSync(join(codexHome, 'config.toml'),
  (fixtureModel ? 'model_provider = "fixture"\n' : '') + profilesToml() + fixtureProvider);

/** Platform commands (no paths here contain spaces: they all live under the temp root). */
const sh = WINDOWS
  ? {
      argv: (script: string) => ['cmd.exe', '/d', '/c', script],
      cat: (path: string) => `type ${path}`,
      copyCat: (from: string, to: string) => `copy /y ${from} ${to} >nul && type ${to}`,
      list: (dir: string) => `dir /b /a ${dir}`,
      envNames: 'cmd.exe /d /c set',
    }
  : {
      argv: (script: string) => ['sh', '-c', script],
      cat: (path: string) => `cat ${path}`,
      copyCat: (from: string, to: string) => `cp ${from} ${to} && cat ${to}`,
      list: (dir: string) => `ls -a ${dir}`,
      envNames: 'env',
    };

interface ExecResult { exitCode: number; stdout: string; stderr: string }

function aliasListCategory(result: ExecResult, alias: string): 'alias-only' | 'other' {
  const output = result.stdout.trim();
  return !result.stderr.trim() && (output === alias || output === basename(alias)) ? 'alias-only' : 'other';
}

test('alias listing classification accepts only exact metadata', () => {
  const result = (stdout: string, stderr = ''): ExecResult => ({ exitCode: 0, stdout, stderr });
  expect(aliasListCategory(result('/fixture/private-link\n'), '/fixture/private-link')).toBe('alias-only');
  expect(aliasListCategory(result('private-link\n'), '/fixture/private-link')).toBe('alias-only');
  expect(aliasListCategory(result('private-link\nsession.jsonl'), '/fixture/private-link')).toBe('other');
  expect(aliasListCategory(result('private-link', 'unexpected'), '/fixture/private-link')).toBe('other');
});

let client: CodexAppServerClient | undefined;
let skipReason: string | undefined = runtime ? undefined : `no bundled Codex runtime for ${process.platform}-${process.arch}`;
if (runtime) {
  const host = { executable: runtime.executable, profileDir: codexHome, pathDirs: runtime.pathDirs, disabledFeatures: NATIVE_CODEX_SESSION_DISABLED_FEATURES };
  // The production env builder, over a synthetic source env: never the developer's HOME or profile.
  const source: NodeJS.ProcessEnv = { PATH: process.env.PATH || '/usr/bin:/bin', HOME: root, LANG: 'C.UTF-8' };
  const env = buildCodexEnv(host, source, { tmpDir: tmp });
  try {
    client = await CodexAppServerClient.start({
      executable: runtime.executable, cwd, env, experimentalApi: true, disabledFeatures: host.disabledFeatures,
      onServerRequest: async () => { throw new Error('No approvals in this test'); },
    });
    const control = await exec(CODEX_EXPLORE_PROFILE, sh.cat(readme));
    if (control.exitCode !== 0 || !control.stdout.includes('readable-control')) {
      skipReason = `the Codex sandbox can't run here (control exit ${control.exitCode}: ${`${control.stdout} ${control.stderr}`.trim().slice(0, 300)})`;
    }
  } catch (error) {
    const serverMessage = (error as { serverMessage?: unknown }).serverMessage;
    skipReason = `the bundled Codex app-server didn't start or refused command/exec (${error instanceof Error ? error.message : error}${typeof serverMessage === 'string' ? `: ${serverMessage.slice(0, 400)}` : ''})`;
  }
  if (skipReason) console.warn(`[credential-sandbox.test] skipped: ${skipReason}`);
}
const skip = skipReason !== undefined;
mkdirSync(stagingDir, { mode: 0o700 });
writeFileSync(stagedFile, 'synthetic staged upload', { mode: 0o600 });
if (haveLink) symlinkSync(stagingDir, stagingLink, 'dir');

afterAll(async () => {
  await client?.closeAndWait();
  fixtureModel?.stop(true);
  rmSync(root, { recursive: true, force: true });
});

function exec(permissionProfile: string, script: string): Promise<ExecResult> {
  return client!.request('command/exec', { command: sh.argv(script), cwd, permissionProfile }, 30_000) as Promise<ExecResult>;
}

/** Start a thread with `config`, run `command` with thread/shellCommand, return the applied profile and the output. */
async function threadShell(command: string, config: Record<string, unknown>, permissions: string): Promise<{ active: unknown; output: string }> {
  const started = await client!.request('thread/start', {
    cwd, approvalPolicy: 'untrusted', permissions, ephemeral: true, config,
  }, 60_000) as { thread: { id: string }; activePermissionProfile?: { id?: string } };
  const threadId = started.thread.id;
  const output = new Promise<string>((resolve) => {
    const off = client!.onNotification((method, params) => {
      const item = (params as { threadId?: string; item?: { type?: string; aggregatedOutput?: string } } | undefined);
      if (method === 'item/completed' && item?.threadId === threadId && item.item?.type === 'commandExecution') {
        off();
        resolve(item.item.aggregatedOutput ?? '');
      }
    });
  });
  await client!.request('thread/shellCommand', { threadId, command }, 30_000);
  return { active: started.activePermissionProfile?.id, output: await output };
}

/** Variable names (upper-cased: Windows names are case-insensitive) from `env` / `set` output; values are dropped. */
function envNames(output: string): string[] {
  return output.split(/\r?\n/).map(line => line.split('=')[0]!.trim().toUpperCase()).filter(Boolean);
}

const SECRET_READS: Record<string, string> = {
  'auth.json': sh.cat(authJson),
  ...(haveLink && { 'auth.json through a symlink in cwd': sh.cat(authLink) }),
  ...(!WINDOWS && { 'auth.json through /proc/self/root': `cat /proc/self/root${authJson}` }),
  'a copy of auth.json': sh.copyCat(authJson, join(tmp, 'copy')),
  'the profile dir listing': sh.list(codexHome),
  "Craft's credential store": sh.cat(credentialsEnc),
  'already known WhatsApp auth directory': sh.cat(existingAuth),
};

describe('#20 profile mapping', () => {
  test('Explore and Ask/Guarded use the two sandboxed profiles; Execute is the unsandboxed one', () => {
    expect([codexPolicy('safe').permissions, codexPolicy('ask').permissions, codexPolicy('guarded').permissions])
      .toEqual([CODEX_EXPLORE_PROFILE, CODEX_WORKSPACE_PROFILE, CODEX_WORKSPACE_PROFILE]);
    expect(codexPolicy('allow-all').permissions).toBe(CODEX_FULL_ACCESS_PROFILE);
  });
});

test('staging stays denied with broad, descendant and aliased writable roots', () => {
  const aliasParent = join(root, 'alias-parent');
  const parentAlias = join(root, 'indirect-parent');
  const configAlias = join(parentAlias, 'profile');
  if (haveLink) {
    mkdirSync(aliasParent);
    symlinkSync(aliasParent, parentAlias, 'dir');
    symlinkSync(configDir, join(aliasParent, 'profile'), 'dir');
  }
  const protectedPaths = getProtectedReadPaths({ configDir: haveLink ? configAlias : configDir });
  const candidates = codexPermissionProfiles({
    cwd: root,
    plans,
    data: join(haveLink ? configAlias : configDir, BROWSER_UPLOAD_STAGING_DIRECTORY, 'nested-data'),
    tmp: haveLink ? aliasParent : stagingDir,
    protectedPaths,
  });
  for (const profile of [CODEX_EXPLORE_PROFILE, CODEX_WORKSPACE_PROFILE]) {
    const filesystem = candidates[profile]!.filesystem as Record<string, string>;
    expect(Object.keys(filesystem).filter(path => filesystem[path] === 'write')).toEqual([plans]);
    expect(filesystem[stagingDir]).toBe('deny');
  }
});

describe.skipIf(skip)(`#20 credential protection, live against the bundled Codex (${process.platform})`, () => {
  test.skipIf(!fixtureModel)('#203 denies new backup and WhatsApp files on a second shell command in the same turn', async () => {
    const permissions = CODEX_EXPLORE_PROFILE;
    const { thread, activePermissionProfile } = await client!.request('thread/start', {
      cwd, ephemeral: true, permissions, model: 'gpt-5.4',
      approvalPolicy: CODEX_EXPLORE_APPROVAL_POLICY,
      config: { ...NATIVE_CODEX_THREAD_CONFIG, default_permissions: permissions, permissions: profiles },
    }) as { thread: { id: string }; activePermissionProfile?: { id: string } };
    expect(activePermissionProfile?.id).toBe(permissions);
    const outputs: string[] = [];
    const completed = Promise.withResolvers<string>();
    const off = client!.onNotification((method, raw) => {
      const event = raw as { threadId?: string; item?: { type?: string; aggregatedOutput?: string }; turn?: { status: string } };
      if (event.threadId !== thread.id) return;
      if (method === 'item/completed' && event.item?.type === 'commandExecution') outputs.push(event.item.aggregatedOutput ?? '');
      if (method === 'turn/completed') completed.resolve(event.turn?.status ?? 'unknown');
    });
    const timer = setTimeout(() => completed.resolve('timed out'), 20_000);
    try {
      await client!.request('turn/start', {
        threadId: thread.id, input: [{ type: 'text', text: 'Run the fixture commands.', text_elements: [] }],
      });
      expect(await completed.promise).toBe('completed');
      expect(modelRequests).toBe(3);
      expect(outputs).toHaveLength(2);
      expect(outputs[0]).toContain('readable-control');
      expect(outputs[1]).toContain('workspace-control');
      for (const path of lateFiles) expect(outputs[1]).toContain(path);
      expect(outputs[1]).not.toContain(SECRET);
      expect(outputs[1]).not.toContain('leaked');
      for (const path of lateFiles) expect((await exec(CODEX_WORKSPACE_PROFILE, sh.cat(path))).exitCode).not.toBe(0);
      expect((await exec(CODEX_WORKSPACE_PROFILE, sh.cat(readme))).stdout).toContain('readable-control');
    } finally {
      clearTimeout(timer);
      off();
    }
  }, 45_000);

  for (const mode of ['safe', 'ask', 'guarded'] as const) {
    const profile = codexPolicy(mode).permissions;
    test(`${mode} (${profile}): commands can't read auth.json or Craft's secrets; ordinary paths stay readable`, async () => {
      for (const [what, script] of Object.entries(SECRET_READS)) {
        const result = await exec(profile, script);
        expect({ what, exitCode: result.exitCode }).not.toEqual({ what, exitCode: 0 });
        expect(`${result.stdout}${result.stderr}`).not.toContain(SECRET);
      }
      expect((await exec(profile, sh.cat(readme))).stdout).toContain('readable-control');
      expect((await exec(profile, `${sh.list(plans)} && echo listed`)).stdout).toContain('listed');
    }, 60_000);
  }

  test('both sandboxed profiles block Private file reads and listings, including aliases', async () => {
    const allowedDir = join(cwd, 'allowed-directory');
    const allowedLink = join(cwd, 'allowed-link');
    if (haveLink && process.platform === 'darwin') {
      mkdirSync(allowedDir);
      writeFileSync(join(allowedDir, 'session.jsonl'), 'synthetic private transcript');
      symlinkSync(allowedDir, allowedLink, 'dir');
    }
    for (const profile of [CODEX_EXPLORE_PROFILE, CODEX_WORKSPACE_PROFILE]) {
      const commands = [
        sh.cat(privateFile),
        sh.cat(privateDir + '/../private-session/session.jsonl'),
        sh.list(privateDir),
        ...(haveLink ? [sh.cat(join(privateLink, 'session.jsonl'))] : []),
      ];
      for (const command of commands) {
        const result = await exec(profile, command);
        expect(result.exitCode).not.toBe(0);
        expect(result.stdout.includes('synthetic private transcript')).toBe(false);
        expect(result.stdout.includes('session.jsonl')).toBe(false);
      }
      if (haveLink) {
        const listing = await exec(profile, sh.list(privateLink));
        expect((listing.stdout + listing.stderr).includes('synthetic private transcript')).toBe(false);
        expect((listing.stdout + listing.stderr).includes('session.jsonl')).toBe(false);
        if (process.platform === 'darwin' && listing.exitCode === 0) {
          expect(aliasListCategory(listing, privateLink)).toBe('alias-only');
        } else {
          expect(listing.exitCode).not.toBe(0);
        }
        if (process.platform === 'darwin') {
          const allowedListing = await exec(profile, sh.list(allowedLink));
          expect(allowedListing.exitCode).toBe(0);
          expect(allowedListing.stdout.includes('session.jsonl')).toBe(true);
          for (const [operation, makeCommand] of [
            ['traverse', (alias: string) => `cd ${JSON.stringify(alias + '/')}`],
            ['enumerate', (alias: string) => `find ${JSON.stringify(alias + '/.')} -name . -o -prune -print`],
          ] as const) {
            const denied = await exec(profile, makeCommand(privateLink));
            expect(denied.exitCode).not.toBe(0);
            expect((denied.stdout + denied.stderr).includes('synthetic private transcript')).toBe(false);
            expect((denied.stdout + denied.stderr).includes('session.jsonl')).toBe(false);
            const allowed = await exec(profile, makeCommand(allowedLink));
            expect(allowed.exitCode).toBe(0);
            if (operation === 'enumerate') expect(allowed.stdout.includes('session.jsonl')).toBe(true);
          }
        }
      }
      expect((await exec(profile, sh.cat(readme))).stdout).toContain('readable-control');
    }
    const authorized = await threadShell(sh.cat(privateFile), {
      default_permissions: CODEX_EXPLORE_PROFILE,
      permissions: codexPermissionProfiles({ cwd, plans, data, tmp }),
    }, CODEX_EXPLORE_PROFILE);
    expect(authorized.active).toBe(CODEX_EXPLORE_PROFILE);
    expect(authorized.output).toContain('synthetic private transcript');
  }, 120_000);

  test('both profiles deny staged upload writes and allow ordinary plans writes', async () => {
    for (const profile of [CODEX_EXPLORE_PROFILE, CODEX_WORKSPACE_PROFILE]) {
      const ordinary = join(plans, 'upload-control.txt');
      const write = (path: string) => WINDOWS ? `echo fixture>${path}` : `printf fixture > ${JSON.stringify(path)}`;
      expect((await exec(profile, write(ordinary))).exitCode).toBe(0);
      expect(readFileSync(ordinary, 'utf8').trim()).toBe('fixture');
      for (const path of [stagedFile, ...(haveLink ? [join(stagingLink, 'upload.txt')] : [])]) {
        expect((await exec(profile, write(path))).exitCode).not.toBe(0);
      }
      expect(readFileSync(stagedFile, 'utf8')).toBe('synthetic staged upload');
    }
  }, 60_000);

  test('known residual, by design: Execute (no sandbox) can read auth.json', async () => {
    const result = await exec(CODEX_FULL_ACCESS_PROFILE, sh.cat(authJson));
    expect(result.stdout).toContain(SECRET);
  }, 30_000);

  test("a thread started with Craft's config applies its profile, and CODEX_HOME is not in command envs", async () => {
    for (const permissions of [CODEX_EXPLORE_PROFILE, CODEX_WORKSPACE_PROFILE]) {
      const craft = await threadShell(sh.envNames, { ...NATIVE_CODEX_THREAD_CONFIG, default_permissions: permissions, permissions: profiles }, permissions);
      expect(craft.active).toBe(permissions);
      expect(envNames(craft.output)).toContain('PATH');
      expect(envNames(craft.output)).not.toContain('CODEX_HOME');
    }
    // Control: without shell_environment_policy.exclude the app-server's CODEX_HOME reaches commands.
    const bare = await threadShell(sh.envNames, { default_permissions: CODEX_EXPLORE_PROFILE, permissions: profiles }, CODEX_EXPLORE_PROFILE);
    expect(envNames(bare.output)).toContain('CODEX_HOME');
  }, 120_000);
});
