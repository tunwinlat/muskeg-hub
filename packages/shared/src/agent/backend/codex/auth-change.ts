import type { CodexAppServerClient } from './app-server-client.ts';

/**
 * ChatGPT sign-in changes (sign-out, sign-in) for Craft's Codex profile (#20).
 *
 * Every Codex app-server Craft starts goes through `startCodexSessionClient`, which:
 * - registers the process here as soon as it is spawned (sessions, completions, usage, model and
 *   status reads alike), until it exits;
 * - waits, while a sign-in change is running, before spawning (the gate), unless it carries that
 *   change's token (the account service's own logout/read app-server).
 *
 * The account service holds a change around its work and closes every other registered app-server,
 * waiting for each process to exit, so none can refresh the old tokens and write them back to
 * auth.json after the logout removed it. Registry and gate are per process (one Craft server).
 */

/** How long a new app-server start waits for a sign-in change before it fails. */
export const NATIVE_CODEX_AUTH_CHANGE_WAIT_MS = 60_000;
/** How long closing one app-server may take (SIGTERM, then SIGKILL after 2 s) before it counts as stuck. */
export const NATIVE_CODEX_CLOSE_WAIT_MS = 10_000;

export const NATIVE_CODEX_AUTH_CHANGE_BUSY_ERROR =
  'The ChatGPT sign-in for Codex is changing. Try again in a moment.';

/** Live app-servers and the change token each was started with (undefined: an ordinary start). */
const liveClients = new Map<CodexAppServerClient, symbol | undefined>();

/** Changes running or queued; their tokens pass the gate. */
const changeTokens = new Set<symbol>();
/** Resolves once every change queued so far has ended. */
let changesDone: Promise<void> = Promise.resolve();
let authGeneration = Symbol('native-codex-auth-generation');

/** A host-local identity pin. Refreshes within a sign-in do not change it. */
export function nativeCodexAuthGeneration(): symbol | undefined {
  return changeTokens.size ? undefined : authGeneration;
}

export interface NativeCodexAuthChange {
  /** Pass as `authChange` to `startCodexSessionClient` for the change's own app-servers. */
  readonly token: symbol;
  /** Close every live app-server not started with this token; resolves once all have exited. */
  closeOtherClients(): Promise<void>;
  /** Open the gate (idempotent). */
  end(): void;
}

/**
 * Start a sign-in change: new app-server starts wait until it ends. Changes run one at a time; this
 * resolves once earlier ones have ended. Always `end()` the change (finally).
 */
export async function beginNativeCodexAuthChange(): Promise<NativeCodexAuthChange> {
  authGeneration = Symbol('native-codex-auth-generation');
  const token = Symbol('native-codex-auth-change');
  changeTokens.add(token);
  let release!: () => void;
  const mine = new Promise<void>(resolve => { release = resolve; });
  const previous = changesDone;
  changesDone = previous.then(() => mine);
  let ended = false;
  const change: NativeCodexAuthChange = {
    token,
    closeOtherClients: () => closeNativeCodexClients(owner => owner !== token),
    end() {
      if (ended) return;
      ended = true;
      changeTokens.delete(token);
      release();
    },
  };
  await previous;
  return change;
}

/** True while a sign-in change that `token` does not belong to is running or queued. */
export function isNativeCodexAuthChangeBlocking(token?: symbol): boolean {
  return changeTokens.size > 0 && !(token !== undefined && changeTokens.has(token));
}

/**
 * Wait once for the running sign-in changes to end, the deadline, or the abort. Callers re-check
 * `isNativeCodexAuthChangeBlocking` synchronously afterwards (a new change may have begun).
 */
export async function waitForNativeCodexAuthChange(deadline: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new Error('The Codex runtime start was cancelled.');
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error(NATIVE_CODEX_AUTH_CHANGE_BUSY_ERROR);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      changesDone,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(NATIVE_CODEX_AUTH_CHANGE_BUSY_ERROR)), remaining);
        timer.unref?.();
      }),
      new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error('The Codex runtime start was cancelled.'));
        signal?.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}

/** Register a just-spawned app-server until its process exits. */
export function trackNativeCodexClient(client: CodexAppServerClient, token?: symbol): void {
  liveClients.set(client, token);
  void client.exited.then(() => liveClients.delete(client));
}

/** Number of live (not yet exited) registered app-servers. */
export function liveNativeCodexClientCount(): number {
  return liveClients.size;
}

/**
 * Close the registered app-servers `select` picks (all by default) and wait for their processes to
 * exit. Rejects if one is still running after NATIVE_CODEX_CLOSE_WAIT_MS.
 */
export async function closeNativeCodexClients(select: (token: symbol | undefined) => boolean = () => true): Promise<void> {
  const targets = [...liveClients].filter(([, token]) => select(token)).map(([client]) => client);
  const results = await Promise.all(targets.map(async client => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        client.closeAndWait().then(() => true),
        new Promise<boolean>(resolve => {
          timer = setTimeout(() => resolve(false), NATIVE_CODEX_CLOSE_WAIT_MS);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }));
  const stuck = results.filter(exited => !exited).length;
  if (stuck) throw new Error(`${stuck} Codex app-server process(es) did not exit; the sign-in change was not completed.`);
}
