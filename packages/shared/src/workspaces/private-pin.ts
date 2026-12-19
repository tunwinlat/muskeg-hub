import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { PrivatePinErrorCode } from '../protocol/dto.ts';
import { resolveConfigDir } from '../config/paths.ts';
import { atomicWriteFileSync } from '../utils/files.ts';

/**
 * Private sessions: a 6-digit PIN that unlocks a workspace's Private list in the app. It keeps
 * those chats out of sight (lists, search, counts, the agent's session listing); it is not
 * encryption — the session files on disk are unchanged.
 *
 * ## Storage
 * The PIN is stored as a salted scrypt hash in the workspace config, with the cost parameters it
 * was made with (`kdf`, `N`, `r`, `p`). New hashes use N=2^17, r=8, p=1 (about 128 MiB and a few
 * hundred ms per guess, versus 2^14 before). A hash without parameters is a legacy one (N=2^14,
 * r=8, p=1): it still verifies, and the next successful unlock re-hashes it to the current
 * parameters (`PinCheck.rehash`; the caller saves it). A wrong PIN never migrates anything.
 * Hashing is asynchronous (`crypto.scrypt` on the libuv pool) so it does not block the event loop,
 * and at most `MAX_CONCURRENT_HASHES` run at once to bound memory.
 *
 * ## Rate limit
 * Wrong attempts are limited by two buckets, both persisted to disk so a restart does not reset
 * them (see `PinAttemptLimiter`):
 *  - per (workspace, client): the client is the transport's `clientId` (a server-issued id per
 *    window / web tab, which survives a transient reconnect). One client failing PINs locks only
 *    itself, not the owner's own window.
 *  - per workspace, with a higher ceiling: a client can get a fresh `clientId` by reconnecting, so
 *    the per-client bucket alone would make brute force free. The workspace ceiling caps the total
 *    rate no matter how many ids are rotated. The cost is that such an attacker can lock the owner
 *    out for up to MAX_LOCK_MS too; the transport carries no reliable remote address (it sits
 *    behind proxies), so this is the trade-off.
 * Failures decay (one per DECAY_MS), they are not only cleared by a success.
 * An attempt is charged before the (slow) hash runs, so a burst of parallel requests cannot all
 * pass the lockout check while the first ones are still hashing.
 */

export interface PrivateSessionsConfig {
  /** scrypt(pin, salt), hex */
  pinHash: string;
  /** hex */
  pinSalt: string;
  enabledAt: number;
  /** Key derivation function; absent on legacy hashes (scrypt with the legacy parameters). */
  kdf?: 'scrypt';
  /** scrypt cost parameters the hash was made with; absent = legacy defaults. */
  N?: number;
  r?: number;
  p?: number;
}

export const PRIVATE_PIN_PATTERN = /^\d{6}$/;

export function isValidPrivatePin(pin: unknown): pin is string {
  return typeof pin === 'string' && PRIVATE_PIN_PATTERN.test(pin);
}

const KEY_LENGTH = 32;

interface ScryptParams { N: number; r: number; p: number }

/** What a hash without stored parameters was made with (Node's scrypt defaults). */
export const LEGACY_SCRYPT_PARAMS: ScryptParams = { N: 2 ** 14, r: 8, p: 1 };
/** What new hashes use. */
export const CURRENT_SCRYPT_PARAMS: ScryptParams = { N: 2 ** 17, r: 8, p: 1 };
/**
 * Largest cost a stored hash may ask for: a tampered config must not make the server allocate or
 * spin without bound. It is exactly the current cost (128 MiB), so a stored hash can never cost more
 * than a fresh one. Raise CURRENT_SCRYPT_PARAMS and these follow; hashes made with lower costs stay valid.
 */
const MAX_SCRYPT_N = CURRENT_SCRYPT_PARAMS.N;
const MAX_SCRYPT_R = CURRENT_SCRYPT_PARAMS.r;
const MAX_SCRYPT_P = CURRENT_SCRYPT_PARAMS.p;
const MAX_CONCURRENT_HASHES = 2;
/** Hashes allowed to wait for a slot. Beyond it a request is refused at once instead of queueing without bound. */
let maxQueuedHashes = 8;

/** The hash queue is full: the server is busy checking PINs. Nothing was computed or counted. */
export class PrivatePinBusyError extends Error {
  readonly retryAfterMs = BUSY_RETRY_MS;
  constructor() {
    super(BUSY_ERROR);
    this.name = 'PrivatePinBusyError';
  }
}
const BUSY_RETRY_MS = 3_000;
const BUSY_ERROR = 'The server is busy checking PINs. Try again in a moment.';

/** Whether another hash would have to be refused right now. */
function hashQueueFull(): boolean {
  return activeHashes >= MAX_CONCURRENT_HASHES && hashWaiters.length >= maxQueuedHashes;
}

/** Tests only: change how many hashes may wait for a slot. Returns the previous limit. */
export function setPrivatePinHashQueueLimit(limit: number): number {
  const previous = maxQueuedHashes;
  maxQueuedHashes = limit;
  return previous;
}

function isPowerOfTwo(n: number): boolean {
  return Number.isInteger(n) && n >= 2 && (n & (n - 1)) === 0;
}

/** The parameters a stored config asks for, or null when they are malformed or out of bounds. */
function paramsOf(config: PrivateSessionsConfig): ScryptParams | null {
  if (config.kdf === undefined && config.N === undefined && config.r === undefined && config.p === undefined) {
    return LEGACY_SCRYPT_PARAMS;
  }
  const { N, r, p } = config;
  if (config.kdf !== 'scrypt' || typeof N !== 'number' || typeof r !== 'number' || typeof p !== 'number') return null;
  if (!isPowerOfTwo(N) || N > MAX_SCRYPT_N || !Number.isInteger(r) || r < 1 || r > MAX_SCRYPT_R
    || !Number.isInteger(p) || p < 1 || p > MAX_SCRYPT_P) return null;
  return { N, r, p };
}

function isCurrent(params: ScryptParams): boolean {
  return params.N === CURRENT_SCRYPT_PARAMS.N && params.r === CURRENT_SCRYPT_PARAMS.r && params.p === CURRENT_SCRYPT_PARAMS.p;
}

let activeHashes = 0;
const hashWaiters: Array<() => void> = [];

async function acquireHashSlot(): Promise<void> {
  if (activeHashes < MAX_CONCURRENT_HASHES) {
    activeHashes++;
    return;
  }
  if (hashQueueFull()) throw new PrivatePinBusyError();
  await new Promise<void>(resolve => hashWaiters.push(resolve));
}

function releaseHashSlot(): void {
  const next = hashWaiters.shift();
  if (next) next(); // the slot passes straight to the waiter
  else activeHashes--;
}

async function derive(pin: string, salt: Buffer, keyLength: number, params: ScryptParams): Promise<Buffer> {
  const options: ScryptOptions = {
    N: params.N,
    r: params.r,
    p: params.p,
    // scrypt needs 128 * N * r bytes; leave headroom so the limit is never what refuses a legit hash.
    maxmem: 128 * params.N * params.r * 2 + 1024 * 1024,
  };
  await acquireHashSlot();
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      scrypt(pin, salt, keyLength, options, (error, key) => (error ? reject(error) : resolve(key)));
    });
  } finally {
    releaseHashSlot();
  }
}

export async function hashPrivatePin(pin: string): Promise<PrivateSessionsConfig> {
  if (!isValidPrivatePin(pin)) throw new Error('The PIN must be exactly 6 digits.');
  const salt = randomBytes(16);
  const key = await derive(pin, salt, KEY_LENGTH, CURRENT_SCRYPT_PARAMS);
  return {
    pinHash: key.toString('hex'),
    pinSalt: salt.toString('hex'),
    enabledAt: Date.now(),
    kdf: 'scrypt',
    ...CURRENT_SCRYPT_PARAMS,
  };
}

async function matches(pin: string, config: PrivateSessionsConfig): Promise<boolean> {
  if (!isValidPrivatePin(pin)) return false;
  const params = paramsOf(config);
  if (!params || typeof config.pinHash !== 'string' || typeof config.pinSalt !== 'string') return false;
  const expected = Buffer.from(config.pinHash, 'hex');
  let actual: Buffer;
  try {
    actual = await derive(pin, Buffer.from(config.pinSalt, 'hex'), expected.length || KEY_LENGTH, params);
  } catch (error) {
    if (error instanceof PrivatePinBusyError) throw error;
    return false;
  }
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

// ---------------------------------------------------------------------------
// Rate limit
// ---------------------------------------------------------------------------

/** Free wrong attempts per client before a lockout; each wrong attempt after that doubles the wait, up to MAX_LOCK_MS. */
export const CLIENT_FREE_ATTEMPTS = 5;
/** Same for the whole workspace, whatever the clients: higher, so a normal owner never meets it. */
export const WORKSPACE_FREE_ATTEMPTS = 20;
const BASE_LOCK_MS = 30_000;
const MAX_LOCK_MS = 15 * 60_000;
/** One recorded failure is forgiven this long after the last one, per bucket kind. */
const CLIENT_DECAY_MS = 10 * 60_000;
const WORKSPACE_DECAY_MS = 15 * 60_000;
/** Bound on the persisted file: the oldest client buckets go first (the workspace bucket still applies). */
const MAX_CLIENT_BUCKETS = 2000;

interface Bucket {
  /** Failures recorded as of `updatedAt` (before decay). */
  failures: number;
  updatedAt: number;
  lockedUntil: number;
}

interface LimiterFile {
  version: 1;
  clients: Record<string, Bucket>;
  workspaces: Record<string, Bucket>;
}

type Verdict =
  | { allowed: true; attemptsLeft: number; lockMs: number }
  | { allowed: false; retryAfterMs: number };

function decayedFailures(bucket: Bucket, decayMs: number, now: number): number {
  if (now < bucket.updatedAt) return bucket.failures; // clock went backwards: don't forgive
  return Math.max(0, bucket.failures - Math.floor((now - bucket.updatedAt) / decayMs));
}

function lockFor(failures: number, free: number): number {
  if (failures < free) return 0;
  return Math.min(MAX_LOCK_MS, BASE_LOCK_MS * 2 ** Math.min(failures - free, 20));
}

function isBucket(value: unknown): value is Bucket {
  const b = value as Bucket | null;
  return !!b && typeof b === 'object'
    && Number.isFinite(b.failures) && b.failures >= 0 && b.failures < 1_000_000
    && Number.isFinite(b.updatedAt) && Number.isFinite(b.lockedUntil);
}

function readBuckets(raw: unknown): Record<string, Bucket> {
  const out: Record<string, Bucket> = Object.create(null);
  if (!raw || typeof raw !== 'object') return out;
  for (const [key, value] of Object.entries(raw)) {
    if (isBucket(value)) out[key] = { failures: value.failures, updatedAt: value.updatedAt, lockedUntil: value.lockedUntil };
  }
  return out;
}

/**
 * Failed-attempt state for PIN checks, persisted to `filePath` (atomic write). A missing or corrupt
 * file starts empty: the PIN is still required, only the history is lost. A write failure is
 * swallowed (the in-memory state still applies), so a read-only state dir never lets the PIN check
 * fail open or crash.
 */
export class PinAttemptLimiter {
  private state: LimiterFile;

  constructor(private readonly filePath: string, private readonly onError?: (message: string, error?: unknown) => void) {
    this.state = this.load();
  }

  private load(): LimiterFile {
    const empty = (): LimiterFile => ({ version: 1, clients: Object.create(null), workspaces: Object.create(null) });
    if (!existsSync(this.filePath)) return empty();
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf-8')) as Partial<LimiterFile>;
      if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) throw new Error('unrecognized lockout file');
      return { version: 1, clients: readBuckets(parsed.clients), workspaces: readBuckets(parsed.workspaces) };
    } catch (error) {
      this.onError?.('Private PIN lockout file is unreadable; starting with an empty history', error);
      try { renameSync(this.filePath, `${this.filePath}.corrupt`); } catch { /* best effort */ }
      return empty();
    }
  }

  private save(now: number): void {
    // Drop buckets that have decayed to nothing and are not locked
    for (const [key, bucket] of Object.entries(this.state.clients)) {
      if (bucket.lockedUntil <= now && decayedFailures(bucket, CLIENT_DECAY_MS, now) === 0) delete this.state.clients[key];
    }
    for (const [key, bucket] of Object.entries(this.state.workspaces)) {
      if (bucket.lockedUntil <= now && decayedFailures(bucket, WORKSPACE_DECAY_MS, now) === 0) delete this.state.workspaces[key];
    }
    const keys = Object.keys(this.state.clients);
    if (keys.length > MAX_CLIENT_BUCKETS) {
      keys.sort((a, b) => this.state.clients[a]!.updatedAt - this.state.clients[b]!.updatedAt);
      for (const key of keys.slice(0, keys.length - MAX_CLIENT_BUCKETS)) delete this.state.clients[key];
    }
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      atomicWriteFileSync(this.filePath, JSON.stringify(this.state));
    } catch (error) {
      this.onError?.('Could not persist the Private PIN lockout state', error);
    }
  }

  /**
   * Charge one attempt for (workspace, client) before the PIN is checked. Refused while either
   * bucket is locked. When allowed, both buckets already count this attempt as a failure
   * (`succeed` clears it), and `lockMs` is the lockout this attempt starts if it fails.
   */
  begin(workspaceKey: string, clientKey: string, now: number): Verdict {
    const clientId = `${workspaceKey}\u0000${clientKey}`;
    const client = this.state.clients[clientId] ?? { failures: 0, updatedAt: now, lockedUntil: 0 };
    const workspace = this.state.workspaces[workspaceKey] ?? { failures: 0, updatedAt: now, lockedUntil: 0 };
    const retryAfterMs = Math.max(client.lockedUntil, workspace.lockedUntil) - now;
    if (retryAfterMs > 0) return { allowed: false, retryAfterMs };

    const clientFailures = decayedFailures(client, CLIENT_DECAY_MS, now) + 1;
    const workspaceFailures = decayedFailures(workspace, WORKSPACE_DECAY_MS, now) + 1;
    const clientLock = lockFor(clientFailures, CLIENT_FREE_ATTEMPTS);
    const workspaceLock = lockFor(workspaceFailures, WORKSPACE_FREE_ATTEMPTS);
    this.state.clients[clientId] = { failures: clientFailures, updatedAt: now, lockedUntil: clientLock ? now + clientLock : 0 };
    this.state.workspaces[workspaceKey] = { failures: workspaceFailures, updatedAt: now, lockedUntil: workspaceLock ? now + workspaceLock : 0 };
    this.save(now);
    return {
      allowed: true,
      lockMs: Math.max(clientLock, workspaceLock),
      attemptsLeft: Math.max(0, Math.min(CLIENT_FREE_ATTEMPTS - clientFailures, WORKSPACE_FREE_ATTEMPTS - workspaceFailures)),
    };
  }

  /**
   * The PIN was right: forget this client's failures and give back the attempt `begin` charged to
   * the workspace. The workspace's other failures stay: clearing them would hand a client that
   * rotates ids a fresh allowance every time the owner unlocks.
   */
  succeed(workspaceKey: string, clientKey: string, now: number): void {
    delete this.state.clients[`${workspaceKey}\u0000${clientKey}`];
    const workspace = this.state.workspaces[workspaceKey];
    if (workspace) {
      const failures = Math.max(0, decayedFailures(workspace, WORKSPACE_DECAY_MS, now) - 1);
      this.state.workspaces[workspaceKey] = {
        failures,
        updatedAt: now,
        // A lock this very attempt started goes with the refunded attempt; an earlier one stays
        lockedUntil: lockFor(failures, WORKSPACE_FREE_ATTEMPTS) > 0 ? workspace.lockedUntil : 0,
      };
    }
    this.save(now);
  }

  /** Forget everything (tests). */
  clear(): void {
    this.state = { version: 1, clients: Object.create(null), workspaces: Object.create(null) };
    this.save(Date.now());
  }
}

let defaultLimiter: PinAttemptLimiter | undefined;

/** `<config dir>/private-pin-lockout.json`, resolved when first used so `CRAFT_CONFIG_DIR` is honoured. */
function getDefaultLimiter(): PinAttemptLimiter {
  defaultLimiter ??= new PinAttemptLimiter(join(resolveConfigDir(), 'private-pin-lockout.json'));
  return defaultLimiter;
}

/** Tests only: swap the limiter (or `undefined` to re-resolve the default, e.g. after a simulated restart). */
export function setPrivatePinLimiter(limiter: PinAttemptLimiter | undefined): void {
  defaultLimiter = limiter;
}

export type PinCheck =
  | { ok: true; /** The stored hash uses old parameters: save this in its place (the PIN just verified). */ rehash?: PrivateSessionsConfig }
  | { ok: false; error: string; code: PrivatePinErrorCode; attemptsLeft?: number; retryAfterMs?: number };

export interface PinCheckOptions {
  /** Who is asking (the transport's client id). Attempts without one share a single anonymous bucket. */
  clientKey?: string;
  now?: number;
  limiter?: PinAttemptLimiter;
}

const LOCKED_OUT_ERROR = 'Too many wrong attempts. Try again later.';

/** Refusal while the hash queue is full. It uses the `locked_out` code (try again after `retryAfterMs`); no attempt is counted. */
export function busyResult(): { ok: false; code: 'locked_out'; error: string; retryAfterMs: number } {
  return { ok: false, code: 'locked_out', error: BUSY_ERROR, retryAfterMs: BUSY_RETRY_MS };
}

/** Check a PIN for a workspace, with lockout after repeated wrong attempts. */
export async function checkPrivatePin(
  workspaceKey: string,
  pin: string,
  config: PrivateSessionsConfig | undefined,
  options: PinCheckOptions = {},
): Promise<PinCheck> {
  if (!config) return { ok: false, code: 'not_enabled', error: 'Private sessions are not enabled for this workspace.' };
  if (hashQueueFull()) return busyResult();
  const limiter = options.limiter ?? getDefaultLimiter();
  const clientKey = options.clientKey || 'anonymous';
  const now = options.now ?? Date.now();
  const verdict = limiter.begin(workspaceKey, clientKey, now);
  if (!verdict.allowed) return { ok: false, code: 'locked_out', retryAfterMs: verdict.retryAfterMs, error: LOCKED_OUT_ERROR };

  let right: boolean;
  try {
    right = await matches(pin, config);
  } catch (error) {
    if (error instanceof PrivatePinBusyError) return busyResult();
    throw error;
  }
  if (right) {
    limiter.succeed(workspaceKey, clientKey, now);
    const params = paramsOf(config);
    // Migrate to the current parameters only now that the PIN is proven right
    if (params && !isCurrent(params)) {
      try {
        const upgraded = await hashPrivatePin(pin);
        return { ok: true, rehash: { ...upgraded, enabledAt: config.enabledAt } };
      } catch {
        return { ok: true };
      }
    }
    return { ok: true };
  }
  if (verdict.lockMs > 0) return { ok: false, code: 'locked_out', retryAfterMs: verdict.lockMs, error: LOCKED_OUT_ERROR };
  const left = verdict.attemptsLeft;
  return {
    ok: false,
    code: 'wrong_pin',
    attemptsLeft: left,
    error: `Wrong PIN. ${left} attempt${left === 1 ? '' : 's'} left before a short lockout.`,
  };
}

/** Tests only. */
export function resetPrivatePinAttempts(): void {
  getDefaultLimiter().clear();
}
