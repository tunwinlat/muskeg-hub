// Applies the synthetic transport only in the disposable macOS Actions checkout.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dryRun = process.argv.length === 3 && process.argv[2] === '--check';
assert(dryRun || (process.argv.length === 2 && process.platform === 'darwin' && process.env.GITHUB_ACTIONS === 'true'
  && process.env.GITHUB_REF?.startsWith('refs/heads/test/258-') && process.env.MUSKEG_MAC_FIXTURE_BUILD === '1'),
'Use a disposable macOS verification checkout');

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const source = 'packages/shared/src/agent/';
const changes = new Map();
function substitute(file, before, after) {
  const path = join(root, source, file);
  const content = changes.get(path) ?? readFileSync(path, 'utf8');
  assert.equal(content.split(before).length, 2, `Fixture patch context changed in ${file}`);
  changes.set(path, content.replace(before, after));
}

const transport = 'backend/codex/app-server-client.ts';
substitute(transport, "import { isAbsolute } from 'node:path';",
  "import { isAbsolute } from 'node:path';\nimport type { InstalledFixture } from './fixture-installed.ts';");
substitute(transport, 'export interface CodexAppServerOptions {',
  'export interface CodexAppServerOptions {\n  installedFixture?: InstalledFixture;');
substitute(transport, 'private readonly onServerRequest?: CodexServerRequestHandler,',
  'private readonly onServerRequest?: CodexServerRequestHandler,\n    private readonly installedFixture?: InstalledFixture,');
substitute(transport, 'new CodexAppServerClient(child, options.onServerRequest)',
  'new CodexAppServerClient(child, options.onServerRequest, options.installedFixture)');
substitute(transport, "    if (process.platform === 'darwin' && !MACOS_SETUP_RPC.has(method)) {",
  "    if (process.platform === 'darwin' && !MACOS_SETUP_RPC.has(method)) {\n"
  + '      if (this.installedFixture) return this.installedFixture.request(method, params,\n'
  + '        scoped => this.requestAuthorized(method, scoped, timeoutMs));');
substitute(transport, '    const id = ++this.nextId;',
  '    return this.requestAuthorized(method, params, timeoutMs);\n  }\n\n'
  + '  private requestAuthorized(method: string, params: object | undefined, timeoutMs: number): Promise<unknown> {\n'
  + '    if (this.closed) return Promise.reject(new Error(\'Codex app-server is closed\'));\n'
  + '    const id = ++this.nextId;');

const client = 'backend/codex/session-client.ts';
substitute(client, 'export interface CodexSessionClientOptions extends CodexEnvOptions {',
  "import type { InstalledFixture } from './fixture-installed.ts';\n\n"
  + 'export interface CodexSessionClientOptions extends CodexEnvOptions {\n  installedFixture?: InstalledFixture;');
substitute(client, '    cwd,\n    env: buildCodexEnv(host, process.env, opts),',
  '    cwd: opts.installedFixture?.controllerHome ?? cwd,\n'
  + '    env: opts.installedFixture ? {\n'
  + "      HOME: opts.installedFixture.controllerHome, CODEX_HOME: opts.installedFixture.controllerHome,\n"
  + "      TMPDIR: opts.installedFixture.controllerHome, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8',\n"
  + "      HTTPS_PROXY: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1',\n"
  + "      ALL_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost',\n"
  + '    } : buildCodexEnv(host, process.env, opts),\n'
  + '    installedFixture: opts.installedFixture,');

const agent = 'native-codex-agent.ts';
substitute(agent, 'export class NativeCodexAgent extends BaseAgent {',
  "import { claimInstalledFixture, type InstalledFixture } from './backend/codex/fixture-installed.ts';\n\n"
  + 'export class NativeCodexAgent extends BaseAgent {\n  private installedFixture?: InstalledFixture;');
substitute(agent, '    const cwd = this.runCwd();\n    if (this.client && !this.client.isClosed) {',
  '    this.installedFixture ??= await claimInstalledFixture(() => ({\n'
  + '      sessionId: this._sessionId, workspaceId: this.config.workspace.id,\n'
  + "      connectionSlug: this.config.connectionSlug, stage: this.workingDirectory ?? '',\n"
  + '      permissionMode: this.permissionManager.getPermissionMode(),\n'
  + '    }));\n'
  + '    const cwd = this.installedFixture?.stage ?? this.runCwd();\n'
  + '    if (this.client && !this.client.isClosed) {');
substitute(agent, '      const sessionHost = nativeCodexSessionHost(host, {',
  '      const sessionHost = this.installedFixture ? { ...host, enabledFeatures: [\'deferred_executor\'] } : nativeCodexSessionHost(host, {');
substitute(agent, '        client = await startCodexSessionClient(sessionHost, cwd, (method, params) => this.handleServerRequest(method, params), {',
  '        client = await startCodexSessionClient(sessionHost, cwd, this.installedFixture\n'
  + "          ? () => { throw new Error('Synthetic Codex server request refused'); }\n"
  + '          : (method, params) => this.handleServerRequest(method, params), {\n'
  + '          installedFixture: this.installedFixture,');
substitute(agent, '...NATIVE_CODEX_THREAD_CONFIG, ...await this.craftMcpConfig(client, this.writableRoots(cwd)),',
  '...NATIVE_CODEX_THREAD_CONFIG, ...(!this.installedFixture && await this.craftMcpConfig(client, this.writableRoots(cwd))),');
substitute(agent, "    checkActiveProfile(result, policy.permissions);\n    const threadId = object(result?.thread)?.id;",
  '    if (!this.installedFixture) checkActiveProfile(result, policy.permissions);\n'
  + '    const threadId = object(result?.thread)?.id;');

const fixturePath = join(root, source, 'backend/codex');
const fixtureSource = new URL('./transport.ts', import.meta.url);
const claimSource = new URL('./claim.mjs', import.meta.url);
const added = new Map([
  [join(fixturePath, 'fixture-installed.ts'), readFileSync(fixtureSource, 'utf8')],
  [join(fixturePath, 'claim.mjs'), readFileSync(claimSource, 'utf8')],
]);
if (!dryRun) {
  for (const [path, content] of added) writeFileSync(path, content, { flag: 'wx' });
  for (const [path, content] of changes) writeFileSync(path, content);
}
console.log('Validated isolated macOS fixture overlay');
