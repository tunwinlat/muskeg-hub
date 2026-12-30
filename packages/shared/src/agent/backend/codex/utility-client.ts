import { tmpdir } from 'node:os';
import type { CodexAppServerClient } from './app-server-client.ts';
import type { NativeCodexHost } from './session-runtime.ts';
import { NATIVE_CODEX_THREAD_CONFIG, startCodexSessionClient } from './session-client.ts';
import { codexRateLimitsToUsage, type ProviderUsage } from '../../provider-usage.ts';

/**
 * One shared app-server for auxiliary completions (session titles, `call_llm`) (#38 O1).
 *
 * Before, every completion started its own `codex app-server` (spawn, initialize, profile load) and
 * closed it again. Now completions lease this client and run as ephemeral threads on it: each call
 * still gets its own thread, instructions, permission profile and approval policy (set by the caller on
 * `thread/start`), so nothing is shared between calls except the process.
 *
 * - Started through `startCodexSessionClient` with the restricted env, so it is registered in the live
 *   client registry: a ChatGPT sign-in change closes it like every other app-server (auth-change.ts),
 *   and the next completion starts a fresh one with the new credentials.
 * - Never answers a server request (no handler): approvals, tool calls and elicitations are refused.
 * - Closed after NATIVE_CODEX_UTILITY_IDLE_MS without a lease, or when the host (runtime/profile) changes.
 */

/** How long the shared client stays up after its last completion. */
export const NATIVE_CODEX_UTILITY_IDLE_MS = 60_000;

/** Keep #95's fail-closed Windows outcome until the isolated path is qualified there. */
export function assertNativeCodexUtilityPlatform(platform: NodeJS.Platform = process.platform): void {
  if (platform === 'win32') throw new Error('Native Codex utility completions are unavailable on Windows while isolation is being verified.');
}

// Verified against bundled Codex 0.180.0: thread overrides take precedence over
// inherited profile settings for these supported controls.
export const NATIVE_CODEX_UTILITY_THREAD_CONFIG = {
  ...NATIVE_CODEX_THREAD_CONFIG,
  features: {
    shell_tool: false,
    view_image: false,
    image_generation: false,
    multi_agent: false,
    multi_agent_v2: false,
    goals: false,
  },
  tools: { update_plan: { enabled: false }, experimental_request_user_input: { enabled: false } },
  web_search: 'disabled',
} as const;

interface Shared {
  host: NativeCodexHost;
  client?: CodexAppServerClient;
  starting?: Promise<CodexAppServerClient>;
  leases: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}

let shared: Shared | undefined;

function startIdleTimer(entry: Shared): void {
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  entry.idleTimer = setTimeout(() => {
    entry.idleTimer = undefined;
    if (entry.leases > 0) return;
    if (shared === entry) shared = undefined;
    entry.client?.close();
  }, NATIVE_CODEX_UTILITY_IDLE_MS);
  entry.idleTimer.unref?.();
}

async function liveClient(entry: Shared): Promise<CodexAppServerClient> {
  // One retry: the client can be closed (sign-in change, crash) between the start and the first use.
  for (let attempt = 0; ; attempt++) {
    if (!entry.client || entry.client.isClosed) {
      entry.starting ??= startCodexSessionClient(entry.host, tmpdir(), undefined, { restricted: true })
        .then(client => {
          entry.client = client;
          client.onClose(() => { if (entry.client === client) entry.client = undefined; });
          return client;
        })
        .finally(() => { entry.starting = undefined; });
      const client = await entry.starting;
      if (!client.isClosed || attempt >= 1) return client;
      continue;
    }
    return entry.client;
  }
}

/**
 * Run `run` with the shared utility client for `host`, starting it if needed. The caller must unload
 * what it created (its thread, its listeners); it may `close()` the client when a call has to be torn
 * down hard (a timed-out turn), which only fails the calls running on it at that moment.
 */
export async function withNativeCodexUtilityClient<T>(
  host: NativeCodexHost,
  run: (client: CodexAppServerClient) => Promise<T>,
): Promise<T> {
  if (shared && shared.host !== host) {
    // The runtime or profile changed (workspace switch, reconfiguration): never reuse the old process.
    const previous = shared;
    shared = undefined;
    if (previous.idleTimer) clearTimeout(previous.idleTimer);
    previous.client?.close();
  }
  const entry = (shared ??= { host, leases: 0 });
  entry.leases++;
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  entry.idleTimer = undefined;
  try {
    return await run(await liveClient(entry));
  } finally {
    entry.leases--;
    if (entry.leases === 0) {
      if (entry.client && !entry.client.isClosed) startIdleTimer(entry);
      else if (shared === entry) shared = undefined;
    }
  }
}

/** Close the shared client and wait for its process to exit (tests, shutdown). */
export async function closeNativeCodexUtilityClient(): Promise<void> {
  const entry = shared;
  shared = undefined;
  if (!entry) return;
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  const client = entry.client ?? await entry.starting?.catch(() => undefined);
  await client?.closeAndWait().catch(() => undefined);
}

/** Completions currently leasing the shared client, the caller's own included. */
export function nativeCodexUtilityLeaseCount(): number {
  return shared?.leases ?? 0;
}

/** Whether a shared utility client is currently up (diagnostics, tests). */
export function nativeCodexUtilityClientIsLive(): boolean {
  return !!shared?.client && !shared.client.isClosed;
}

/**
 * Current account usage windows, read on the shared utility app-server (#36, #38 O2). The callers
 * (the usage popover opening with no recent snapshot) are already rate-limited to one read a minute per
 * connection by the session manager; this only changes where the read runs: no process is started
 * for it when the utility client is already up, and it closes with the client's idle timer.
 */
export async function readNativeCodexUsage(host: NativeCodexHost): Promise<ProviderUsage | null> {
  return withNativeCodexUtilityClient(host, async client => {
    const result = await client.request('account/rateLimits/read', {}, 30_000) as { rateLimits?: unknown } | null | undefined;
    return codexRateLimitsToUsage(result?.rateLimits as Parameters<typeof codexRateLimitsToUsage>[0]);
  });
}
