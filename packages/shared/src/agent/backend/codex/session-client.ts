import { realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter } from 'node:path';
import { CHILD_ENV_DENY_RULES, isDeniedEnvName } from '@craft-agent/session-tools-core/secret-env';
import type { ModelDefinition } from '../../../config/models.ts';
import { CodexAppServerClient, type CodexAppServerOptions, type CodexServerRequestHandler } from './app-server-client.ts';
import type { NativeCodexHost } from './session-runtime.ts';
import type { PreparedWindowsDirectRuntime } from '../windows-direct/runtime.ts';
import { resolveCodexRuntime } from './runtime-resolver.ts';
import { isNativeCodexAuthChangeBlocking, NATIVE_CODEX_AUTH_CHANGE_WAIT_MS, trackNativeCodexClient, waitForNativeCodexAuthChange } from './auth-change.ts';
import { borrowWindowsDirectCodexAccountOperation, endWindowsDirectCodexAccountOperation, tryBeginWindowsDirectCodexAccountOperation, type WindowsDirectCodexAccountOperation } from './windows-direct-lease.ts';

/** Craft model IDs for Native Codex are `codex/<codex model slug>`. */
export const NATIVE_CODEX_MODEL_PREFIX = 'codex/';

// Only ordinary user/locale/terminal/proxy variables reach Codex and the commands it runs.
// Craft's own server variables (tokens, ports, feature flags) are never inherited.
const PASSTHROUGH_ENV = /^(?:USER|LOGNAME|LANG|LANGUAGE|LC_[A-Z_]+|TERM|COLORTERM|TZ|TMPDIR|SHELL|SSH_AUTH_SOCK|DISPLAY|WAYLAND_DISPLAY|DBUS_SESSION_BUS_ADDRESS|XDG_[A-Z_]+|(?:HTTP|HTTPS|NO|ALL)_PROXY|(?:http|https|no|all)_proxy|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR|GIT_[A-Z_]+|EDITOR|VISUAL|PAGER)$/;

/**
 * Restricted profile allowlist (Explore and short-lived helper runtimes). Leaves out ssh-agent, the
 * session D-Bus, XDG_RUNTIME_DIR (the default home of those sockets), DISPLAY/WAYLAND_DISPLAY and
 * GIT_*; HOME, CODEX_HOME, PATH and Craft's private TMPDIR are added separately.
 */
const RESTRICTED_ENV = /^(?:USER|LOGNAME|LANG|LANGUAGE|LC_[A-Z_]+|TERM|COLORTERM|TZ|SHELL|(?:HTTP|HTTPS|NO|ALL)_PROXY|(?:http|https|no|all)_proxy|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR|EDITOR|VISUAL|PAGER|XDG_CONFIG_HOME|XDG_DATA_HOME|XDG_CACHE_HOME)$/;

export interface CodexEnvOptions {
  /**
   * Restricted profile (Explore, and short-lived helper runtimes): only RESTRICTED_ENV variables. The
   * standard profile passes PASSTHROUGH_ENV so git over ssh works in Ask/Guarded/Execute.
   */
  restricted?: boolean;
  /** Private temp dir for this runtime; becomes TMPDIR, overriding any inherited value. */
  tmpDir?: string;
}

/**
 * Config every Craft thread passes on thread/start, thread/resume and thread/fork (`config`).
 *
 * `shell_environment_policy.exclude` (Codex 0.177.1) drops CODEX_HOME from the environment of the
 * commands Codex runs, so a command can't find the profile (and its auth.json) through the
 * environment. The app-server itself still needs CODEX_HOME (buildCodexEnv). This hides the path;
 * it does not deny reads (see the Native Codex README).
 */
export const NATIVE_CODEX_THREAD_CONFIG: Readonly<{ shell_environment_policy: { exclude: readonly string[] } }> = Object.freeze({
  shell_environment_policy: Object.freeze({ exclude: Object.freeze(['CODEX_HOME']) }),
});

export function buildCodexEnv(host: NativeCodexHost, source: NodeJS.ProcessEnv = process.env, opts: CodexEnvOptions = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || !(opts.restricted ? RESTRICTED_ENV : PASSTHROUGH_ENV).test(key)) continue;
    // Defence in depth: an allowlisted family (GIT_*, XDG_*, LC_*) never carries an OAuth client
    // credential or a release build secret either (#72).
    if (isDeniedEnvName(key, CHILD_ENV_DENY_RULES)) continue;
    env[key] = value;
  }
  const basePath = process.platform === 'win32'
    ? Object.entries(source).find(([key]) => key.toUpperCase() === 'PATH')?.[1]
    : source.PATH || '/usr/local/bin:/usr/bin:/bin';
  return {
    ...env,
    ...(opts.tmpDir && { TMPDIR: opts.tmpDir }),
    HOME: source.HOME || homedir(),
    CODEX_HOME: host.profileDir,
    PATH: [...host.pathDirs, ...(basePath ? [basePath] : [])].join(delimiter),
  };
}

export interface CodexSessionClientOptions extends CodexEnvOptions {
  signal?: AbortSignal;
  /** The account service's own app-server during a sign-in change: passes the gate (auth-change.ts). */
  authChange?: symbol;
  windowsDirect?: NonNullable<CodexAppServerOptions['windowsDirect']> & { executable: string; env: NodeJS.ProcessEnv };
}

/**
 * The one place Craft starts a Codex app-server. While a ChatGPT sign-in change is running the start
 * waits (up to NATIVE_CODEX_AUTH_CHANGE_WAIT_MS, or until `signal` aborts), then reads the new
 * credentials; the process is registered as soon as it spawns so a sign-in change can close it.
 */
export async function startCodexSessionClient(
  host: NativeCodexHost,
  cwd: string,
  onServerRequest?: CodexServerRequestHandler,
  opts: CodexSessionClientOptions = {},
): Promise<CodexAppServerClient> {
  const deadline = Date.now() + NATIVE_CODEX_AUTH_CHANGE_WAIT_MS;
  // Re-checked synchronously before the spawn: no await between this check and the registration.
  while (isNativeCodexAuthChangeBlocking(opts.authChange)) await waitForNativeCodexAuthChange(deadline, opts.signal);
  if (opts.windowsDirect) {
    const pinned = resolveCodexRuntime({});
    const key = (executable: string) => {
      const canonical = realpathSync(executable);
      return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
    };
    if (!pinned || key(host.executable) !== key(pinned.executable) || key(opts.windowsDirect.executable) !== key(host.executable)) {
      throw new Error('Windows direct Codex requires the approved bundled runtime.');
    }
  }
  return CodexAppServerClient.start({
    signal: opts.signal,
    executable: host.executable,
    cwd,
    env: opts.windowsDirect ? {
      ...opts.windowsDirect.env,
      CODEX_HOME: host.profileDir,
      PATH: [...host.pathDirs, opts.windowsDirect.env.PATH].filter(Boolean).join(delimiter),
    } : buildCodexEnv(host, process.env, opts),
    windowsDirect: opts.windowsDirect,
    experimentalApi: true,
    disabledFeatures: host.disabledFeatures,
    enabledFeatures: host.enabledFeatures,
    // Without a handler, server requests are refused (safe for model listing / mini completions).
    onServerRequest: onServerRequest ?? (async () => { throw new Error('Not supported in this context'); }),
    onSpawn: client => trackNativeCodexClient(client, opts.authChange),
  });
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export interface NativeCodexModelInfo {
  definition: ModelDefinition;
  isDefault: boolean;
  defaultEffort?: string;
  efforts: string[];
}

/** Map one `model/list` entry to Craft's model definition. Returns undefined for hidden/invalid. */
export function toNativeCodexModel(raw: unknown, contextWindows: Record<string, number> = {}): NativeCodexModelInfo | undefined {
  const model = object(raw);
  const slug = typeof model?.model === 'string' ? model.model : typeof model?.id === 'string' ? model.id : undefined;
  if (!model || !slug || model.hidden === true || !/^[\w.:-]{1,100}$/.test(slug)) return undefined;
  const efforts = (Array.isArray(model.supportedReasoningEfforts) ? model.supportedReasoningEfforts : [])
    .map(entry => object(entry)?.reasoningEffort)
    .filter((e): e is string => typeof e === 'string');
  const modalities = Array.isArray(model.inputModalities) ? model.inputModalities : ['text', 'image'];
  const name = typeof model.displayName === 'string' && model.displayName ? model.displayName : slug;
  return {
    isDefault: model.isDefault === true,
    defaultEffort: typeof model.defaultReasoningEffort === 'string' ? model.defaultReasoningEffort : undefined,
    efforts,
    definition: {
      id: `${NATIVE_CODEX_MODEL_PREFIX}${slug}`,
      name,
      shortName: name,
      description: typeof model.description === 'string' ? model.description : 'Codex model',
      provider: 'codex',
      contextWindow: contextWindows[slug] ?? 272_000,
      supportsThinking: efforts.length > 0,
      supportsUltraThinking: efforts.includes('ultra'),
      supportsImages: modalities.includes('image'),
    },
  };
}

/** Context windows are in the profile's model cache, not in `model/list`. */
async function readContextWindows(profileDir: string): Promise<Record<string, number>> {
  try {
    const { readFile } = await import('node:fs/promises');
    const cache = object(JSON.parse(await readFile(`${profileDir}/models_cache.json`, 'utf8')));
    const windows: Record<string, number> = {};
    for (const entry of Array.isArray(cache?.models) ? cache.models : []) {
      const model = object(entry);
      if (typeof model?.slug === 'string' && typeof model.context_window === 'number') windows[model.slug] = model.context_window;
    }
    return windows;
  } catch {
    return {};
  }
}

/** Ask the signed-in runtime which models this account can use. */
export async function listNativeCodexModels(host: NativeCodexHost, windowsDirect?: PreparedWindowsDirectRuntime,
  accountOperation?: WindowsDirectCodexAccountOperation): Promise<NativeCodexModelInfo[]> {
  if (accountOperation && (process.platform !== 'win32' || !windowsDirect)) throw new Error('Windows Codex account authority is unavailable.');
  if (windowsDirect && windowsDirect.operation !== 'account') throw new Error('Model discovery requires a Windows Codex account grant.');
  const owns = process.platform === 'win32' && !!windowsDirect && !accountOperation;
  const operation = owns ? tryBeginWindowsDirectCodexAccountOperation() : accountOperation;
  if (owns && !operation) throw new Error('The Windows Codex account or a direct turn is active.');
  const borrow = operation ? borrowWindowsDirectCodexAccountOperation(operation) : undefined;
  try {
    const client = await startCodexSessionClient(host, windowsDirect?.cwd ?? tmpdir(), undefined, {
      restricted: true, windowsDirect, signal: windowsDirect?.signal,
    });
    try {
      const models: NativeCodexModelInfo[] = [];
      const windows = await readContextWindows(host.profileDir);
      let cursor: string | null | undefined;
      for (let page = 0; page < 10; page++) {
        const result = object(await client.request('model/list', cursor ? { cursor } : {}, 30_000));
        for (const raw of Array.isArray(result?.data) ? result.data : []) {
          const info = toNativeCodexModel(raw, windows);
          if (info) models.push(info);
        }
        cursor = typeof result?.nextCursor === 'string' ? result.nextCursor : null;
        if (!cursor) break;
      }
      return models;
    } finally {
      try { await client.closeAndWait(); }
      catch (error) { borrow?.retainUntilExit(client.exited); throw error; }
    }
  } finally {
    borrow?.end();
    if (owns && operation) endWindowsDirectCodexAccountOperation(operation);
  }
}
