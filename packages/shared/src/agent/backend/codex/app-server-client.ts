import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { isAbsolute } from 'node:path';

const MAX_BUFFERED_CHARS = 4 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

type RecordValue = Record<string, unknown>;
type NotificationListener = (method: string, params: unknown) => void;
/** Answer a server-initiated request (approvals, dynamic tool calls). Throw to reply with an error. */
export type CodexServerRequestHandler = (method: string, params: unknown, origin: CodexAppServerClient) => Promise<unknown> | unknown;

interface PendingRequest {
  method: string;
  resolve(value: unknown): void;
  reject(error: Error): void;
}

function object(value: unknown): RecordValue | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
}

export class CodexRpcError extends Error {
  /**
   * The server's own error text. Not part of `message` (account methods can touch credentials);
   * full-session callers that talk only to model/thread methods may choose to surface it.
   */
  serverMessage?: string;
  constructor(readonly method: string, readonly code: number) {
    // Never echo arbitrary response bodies: some account methods touch credentials.
    super(`Codex ${method} failed (RPC ${code})`);
    this.name = 'CodexRpcError';
  }
}

export interface CodexAppServerOptions {
  /** Path resolved from the pinned shipped runtime, not from PATH or a UI input. */
  executable: string;
  cwd: string;
  /** Required explicit server-side environment; never inherit process.env. */
  env: NodeJS.ProcessEnv;
  /** Opt in only when the caller needs version-pinned experimental wire fields. */
  experimentalApi?: true;
  /** Features to turn off for this process (`--disable`), independent of the profile's config.toml. */
  disabledFeatures?: readonly string[];
  /** Features to turn on for this process (`--enable`). */
  enabledFeatures?: readonly string[];
  /** Server-request handler. Omitted: every server request is refused (fail closed). */
  onServerRequest?: CodexServerRequestHandler;
  /** Aborting closes the process, including while it is still initializing. */
  signal?: AbortSignal;
  /** Called synchronously right after the process is spawned, before `initialize` (live-client registry). */
  onSpawn?: (client: CodexAppServerClient) => void;
  /** In-process desktop authority and the owned Windows process launcher. */
  windowsDirect?: {
    operation: 'turn' | 'account' | 'status' | 'login';
    signal?: AbortSignal;
    isCurrent(): boolean;
    command(args: readonly string[]): { executable: string; args: string[] };
  };
}

const FEATURE_NAME = /^[a-z][a-z0-9_]*$/;
// The shipped setup and status calls plus cleanup only. New RPCs require an explicit review.
const RESTRICTED_HOST_SETUP_RPC = new Set([
  'initialize', 'account/read', 'account/login/start', 'account/login/cancel',
  'account/logout', 'account/rateLimits/read', 'model/list',
  'turn/interrupt', 'thread/unsubscribe', 'thread/backgroundTerminals/clean',
]);
const DIRECT_SESSION_RPC = new Set([
  'initialize', 'account/read', 'config/read', 'configRequirements/read', 'thread/start', 'thread/resume',
  'turn/start', 'turn/interrupt', 'thread/unsubscribe', 'thread/backgroundTerminals/clean',
]);

/** Platform qualification of the execution guard, not runtime or account readiness. */
export function nativeCodexExecutionAvailability(platform: NodeJS.Platform = process.platform):
  'available' | 'unavailable-windows' | 'unavailable-macos' | 'unknown' {
  if (platform === 'win32') return 'unavailable-windows';
  if (platform === 'darwin') return 'unavailable-macos';
  if (platform === 'linux') return 'available';
  return 'unknown';
}

export class CodexExecutionUnavailableError extends Error {
  constructor(platform: 'win32' | 'darwin') {
    super(platform === 'win32'
      ? "ChatGPT Codex isn't available on Windows yet."
      : 'Native Codex execution is unavailable on macOS while Private session isolation is being verified.');
    this.name = 'CodexExecutionUnavailableError';
  }
}

/** Refuse Windows session execution before starting the app-server or touching saved threads. */
export function assertWindowsCodexExecutionAvailable(platform: NodeJS.Platform = process.platform): void {
  if (nativeCodexExecutionAvailability(platform) === 'unavailable-windows') throw new CodexExecutionUnavailableError('win32');
}

/** Private stdio transport for the Codex app-server; does not expose a listener. */
export class CodexAppServerClient {
  private nextId = 0;
  private buffer = '';
  private closed = false;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly listeners = new Set<NotificationListener>();
  private readonly closeListeners = new Set<() => void>();
  private readonly processExited: Promise<void>;

  get isClosed(): boolean { return this.closed; }
  /** Resolves once the app-server process has exited. */
  get exited(): Promise<void> { return this.processExited; }

  private constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly onServerRequest?: CodexServerRequestHandler,
    private readonly windowsDirect?: CodexAppServerOptions['windowsDirect'],
  ) {
    this.processExited = new Promise(resolve => child.once('close', () => resolve()));
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => this.receive(chunk));
    // Drain, do not persist: the protocol provides typed errors independently of stderr.
    child.stderr.resume();
    child.stdout.on('error', () => this.close());
    child.stdin.on('error', () => this.close());
    child.on('error', () => this.close());
    child.on('close', () => this.close());
  }

  static async start(options: CodexAppServerOptions): Promise<CodexAppServerClient> {
    if (!isAbsolute(options.executable) || !isAbsolute(options.cwd)) {
      throw new Error('The bundled Codex executable and working directory must be absolute paths');
    }
    const disabled = options.disabledFeatures ?? [];
    const enabled = options.enabledFeatures ?? [];
    if (![...disabled, ...enabled].every(feature => FEATURE_NAME.test(feature))) throw new Error('Invalid Codex feature name');
    options.signal?.throwIfAborted();
    const args = [
      'app-server',
      ...enabled.flatMap(feature => ['--enable', feature]),
      ...disabled.flatMap(feature => ['--disable', feature]),
      '--listen', 'stdio://',
    ];
    const launch = options.windowsDirect
      ? options.windowsDirect.command(args)
      : { executable: options.executable, args };
    if (!isAbsolute(launch.executable) || (options.windowsDirect && !options.windowsDirect.isCurrent())) {
      throw new Error('The Windows Codex runtime grant expired.');
    }
    const child = spawn(launch.executable, launch.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const client = new CodexAppServerClient(child, options.onServerRequest, options.windowsDirect);
    const revokeDirect = () => client.close();
    options.windowsDirect?.signal?.addEventListener('abort', revokeDirect, { once: true });
    if (options.windowsDirect?.signal?.aborted) revokeDirect();
    void client.exited.then(() => options.windowsDirect?.signal?.removeEventListener('abort', revokeDirect));
    options.onSpawn?.(client);
    const abort = () => client.close();
    if (options.signal?.aborted) abort();
    options.signal?.addEventListener('abort', abort, { once: true });
    try {
      await client.request('initialize', {
        clientInfo: { name: 'muskeg_hub', title: 'Muskeg Hub', version: '0.1.0' },
        ...(options.experimentalApi === true && {
          capabilities: {
            experimentalApi: true, requestAttestation: false,
            ...(options.windowsDirect?.operation === 'turn' && { requiredHumanApproval: true }),
          },
        }),
      });
      client.write({ method: 'initialized' });
      return client;
    } catch (error) {
      // Wait for the exit (SIGTERM, then SIGKILL): a caller that aborted a start relies on the
      // process being gone once start rejects.
      await client.closeAndWait();
      throw error;
    } finally {
      options.signal?.removeEventListener('abort', abort);
    }
  }

  request(method: string, params?: object, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('Codex app-server is closed'));
    // Until host isolation is verified, never start or resume Codex work on these hosts.
    // Gate the transport, not a cached session setting: saved sessions, utility completions,
    // mode changes, and Private changes all share this boundary. Cleanup remains available.
    if (this.windowsDirect) {
      const allowed = this.windowsDirect.operation === 'turn' ? DIRECT_SESSION_RPC : RESTRICTED_HOST_SETUP_RPC;
      if (!allowed.has(method) || !this.windowsDirect.isCurrent()) {
        return Promise.reject(new Error('The Windows Codex request is outside its live grant.'));
      }
    } else if (!RESTRICTED_HOST_SETUP_RPC.has(method)) {
      const availability = nativeCodexExecutionAvailability();
      if (availability === 'unavailable-macos') {
        return Promise.reject(new CodexExecutionUnavailableError('darwin'));
      }
      if (availability === 'unavailable-windows') {
        return Promise.reject(new CodexExecutionUnavailableError('win32'));
      }
    }
    const id = ++this.nextId;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => this.pending.get(id)?.reject(new Error(`Codex ${method} timed out`)), timeoutMs);
      timer.unref();
      const complete = () => { clearTimeout(timer); this.pending.delete(id); };
      this.pending.set(id, {
        method,
        resolve: value => { complete(); resolve(value); },
        reject: error => { complete(); reject(error); },
      });
      try {
        this.write({ id, method, params });
      } catch {
        this.pending.get(id)?.reject(new Error('Could not write to the Codex app-server'));
      }
    });
  }

  onNotification(listener: NotificationListener): () => void {
    if (this.closed) throw new Error('Codex app-server is closed');
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onClose(listener: () => void): () => void {
    if (this.closed) {
      queueMicrotask(listener);
      return () => {};
    }
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  /** Close the transport and wait until the process has released the profile. */
  async closeAndWait(): Promise<void> {
    this.close();
    await this.processExited;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const closeListeners = [...this.closeListeners];
    this.closeListeners.clear();
    for (const listener of closeListeners) queueMicrotask(listener);
    this.buffer = '';
    this.listeners.clear();
    for (const pending of this.pending.values()) pending.reject(new Error('Codex app-server disconnected'));
    this.child.stdin.destroy();
    if (this.child.exitCode === null && this.child.signalCode === null) {
      this.child.kill('SIGTERM');
      const kill = setTimeout(() => {
        if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGKILL');
      }, 2_000);
      kill.unref();
      this.child.once('exit', () => clearTimeout(kill));
    }
  }

  private write(message: RecordValue): void {
    if (this.closed || !this.child.stdin.writable) throw new Error('Codex app-server is closed');
    const frame = `${JSON.stringify(message)}\n`;
    if (this.windowsDirect) {
      let current = false;
      try { current = !this.windowsDirect.signal?.aborted && this.windowsDirect.isCurrent(); } catch { /* Refuse malformed authority. */ }
      if (!current) {
        this.close();
        throw new Error('The Windows Codex runtime grant expired.');
      }
    }
    this.child.stdin.write(frame);
  }

  private receive(chunk: string): void {
    if (this.closed) return;
    this.buffer += chunk;
    let end: number;
    while (!this.closed && (end = this.buffer.indexOf('\n')) >= 0) {
      if (end > MAX_BUFFERED_CHARS) return this.close();
      const line = this.buffer.slice(0, end).trim();
      this.buffer = this.buffer.slice(end + 1);
      if (line) this.dispatch(line);
    }
    if (this.buffer.length > MAX_BUFFERED_CHARS) this.close();
  }

  private dispatch(line: string): void {
    if (this.windowsDirect && !this.windowsDirect.isCurrent()) return this.close();
    let message: RecordValue | undefined;
    try { message = object(JSON.parse(line)); } catch { return this.close(); }
    if (!message) return this.close();
    const { id, method, params } = message;
    if (typeof method === 'string' && (typeof id === 'number' || typeof id === 'string')) {
      if (!this.onServerRequest) {
        // Without a handler the client cannot grant approvals, call client-side tools, or
        // silently release extra permissions. All server requests fail closed.
        try { this.write({ id, error: { code: -32601, message: 'Client request not supported' } }); }
        catch { this.close(); }
        return;
      }
      const handler = this.onServerRequest;
      void (async () => {
        try {
          const result = await handler(method, params, this);
          if (!this.closed) this.write({ id, result: result ?? null });
        } catch (error) {
          if (!this.closed) {
            try {
              const detail = !this.windowsDirect && error instanceof Error ? error.message : 'Request failed';
              this.write({ id, error: { code: -32603, message: detail } });
            } catch { this.close(); }
          }
        }
      })();
    } else if (typeof method === 'string' && id === undefined) {
      for (const listener of this.listeners) {
        try { listener(method, params); } catch { this.close(); break; }
      }
    } else if (typeof id === 'number') {
      const pending = this.pending.get(id);
      const error = object(message.error);
      if (error && pending) {
        const rpcError = new CodexRpcError(pending.method, typeof error.code === 'number' ? error.code : -32603);
        if (typeof error.message === 'string') rpcError.serverMessage = error.message.slice(0, 2_000);
        pending.reject(rpcError);
      } else if (Object.hasOwn(message, 'result')) {
        pending?.resolve(message.result);
      } else if (pending) {
        this.close();
      }
    }
  }
}
