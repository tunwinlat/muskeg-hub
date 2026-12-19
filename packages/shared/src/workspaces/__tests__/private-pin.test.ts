import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { randomBytes, scryptSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CLIENT_FREE_ATTEMPTS,
  CURRENT_SCRYPT_PARAMS,
  PinAttemptLimiter,
  PrivatePinBusyError,
  WORKSPACE_FREE_ATTEMPTS,
  checkPrivatePin,
  hashPrivatePin,
  isValidPrivatePin,
  setPrivatePinHashQueueLimit,
  type PrivateSessionsConfig,
} from '../private-pin.ts';

// A hash costs ~128 MiB and a few hundred ms, so most lockout bookkeeping below uses a PIN with the
// wrong format ('abc'): it is charged like any wrong attempt but never reaches scrypt.
const BAD = 'abc';

// scrypt at the current cost takes about a second on a busy CI machine
setDefaultTimeout(60_000);
const MIN = 60_000;

let dir: string;
let lockFile: string;
let limiter: PinAttemptLimiter;
let config: PrivateSessionsConfig;

beforeAll(async () => {
  config = await hashPrivatePin('246810');
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'private-pin-'));
  lockFile = join(dir, 'private-pin-lockout.json');
  limiter = new PinAttemptLimiter(lockFile);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const check = (pin: string, clientKey: string, now = 1_000, cfg: PrivateSessionsConfig | undefined = config, lim = limiter, workspace = 'ws') =>
  checkPrivatePin(workspace, pin, cfg, { clientKey, now, limiter: lim });

describe('hashing', () => {
  test('PINs are exactly 6 digits and stored as a salted hash with its parameters', async () => {
    expect(isValidPrivatePin('123456')).toBe(true);
    for (const bad of ['12345', '1234567', '12345a', ' 123456', '', 123456]) expect(isValidPrivatePin(bad)).toBe(false);
    await expect(hashPrivatePin('12ab56')).rejects.toThrow('6 digits');
    const other = await hashPrivatePin('246810');
    expect(config.pinHash).not.toContain('246810');
    expect(config.pinSalt).not.toBe(other.pinSalt);
    expect(config.pinHash).not.toBe(other.pinHash);
    expect(config).toMatchObject({ kdf: 'scrypt', N: 2 ** 17, r: 8, p: 1 });
    expect(CURRENT_SCRYPT_PARAMS.N).toBe(2 ** 17);
  });

  test('hashing does not block the event loop', async () => {
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 1);
    try {
      await hashPrivatePin('135790');
    } finally {
      clearInterval(timer);
    }
    // scryptSync would hold the loop for the whole hash: no timer could fire
    expect(ticks).toBeGreaterThan(10);
  });
});

describe('checking a PIN', () => {
  test('the right PIN unlocks, a wrong one is refused with a code and the attempts left', async () => {
    expect(await check('246810', 'a')).toEqual({ ok: true });
    const wrong = await check('000000', 'a');
    expect(wrong).toMatchObject({ ok: false, code: 'wrong_pin', attemptsLeft: 4, error: expect.stringContaining('4 attempts left') });
    expect(wrong).not.toHaveProperty('rehash');
    expect(await check('246810', 'a')).toEqual({ ok: true });
  });

  test('a workspace without Private sessions has nothing to unlock', async () => {
    expect(await checkPrivatePin('ws', '123456', undefined, { clientKey: 'a', limiter })).toMatchObject({ ok: false, code: 'not_enabled', error: expect.stringContaining('not enabled') });
  });

  test('a malformed PIN is refused as a wrong attempt', async () => {
    expect(await check(BAD, 'a')).toMatchObject({ ok: false, code: 'wrong_pin' });
    expect(await check('' as string, 'a')).toMatchObject({ ok: false, code: 'wrong_pin' });
    expect(await check(undefined as unknown as string, 'a')).toMatchObject({ ok: false, code: 'wrong_pin' });
  });

  test('a stored hash with out-of-bounds parameters is refused without being computed', async () => {
    const started = Date.now();
    let n = 0;
    for (const tampered of [
      { ...config, N: 2 ** 30 },
      { ...config, N: 3 },
      { ...config, r: 1000 },
      { ...config, r: 16 },
      { ...config, N: 2 ** 18 },
      { ...config, p: 2 },
      { ...config, p: 1000 },
      { ...config, kdf: undefined },
      { ...config, N: undefined },
    ] as PrivateSessionsConfig[]) {
      expect(await check('246810', 'tamper', 1_000, tampered, new PinAttemptLimiter(join(dir, `t${n++}.json`)))).toMatchObject({ ok: false, code: 'wrong_pin' });
    }
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe('legacy hash migration', () => {
  function legacy(pin: string, enabledAt = 1234): PrivateSessionsConfig {
    const salt = randomBytes(16);
    // What the old code stored: scryptSync with Node's default parameters, no parameter fields
    return { pinHash: scryptSync(pin, salt, 32).toString('hex'), pinSalt: salt.toString('hex'), enabledAt };
  }

  test('still verifies, and is re-hashed to the current parameters on success', async () => {
    const old = legacy('246810');
    const result = await check('246810', 'a', 1_000, old);
    expect(result.ok).toBe(true);
    if (!result.ok || !result.rehash) throw new Error('expected a rehash');
    expect(result.rehash).toMatchObject({ kdf: 'scrypt', N: 2 ** 17, r: 8, p: 1, enabledAt: 1234 });
    expect(result.rehash.pinSalt).not.toBe(old.pinSalt);
    // The upgraded config verifies the same PIN, and needs no further migration
    const again = await check('246810', 'a', 2_000, result.rehash);
    expect(again).toEqual({ ok: true });
    expect(await check('000000', 'a', 3_000, result.rehash)).toMatchObject({ ok: false, code: 'wrong_pin' });
  });

  test('a wrong PIN is refused and nothing is migrated', async () => {
    const result = await check('000000', 'a', 1_000, legacy('246810'));
    expect(result).toMatchObject({ ok: false, code: 'wrong_pin' });
    expect(result).not.toHaveProperty('rehash');
  });
});

describe('rate limit', () => {
  test('wrong attempts count down, then lock out with growing delays, even for the right PIN', async () => {
    for (let i = 0; i < CLIENT_FREE_ATTEMPTS - 1; i++) {
      expect(await check(BAD, 'a')).toMatchObject({ code: 'wrong_pin', attemptsLeft: CLIENT_FREE_ATTEMPTS - 1 - i });
    }
    const locked = await check(BAD, 'a');
    expect(locked).toMatchObject({ ok: false, code: 'locked_out', retryAfterMs: 30_000 });
    // The right PIN waits out the lockout
    expect(await check('246810', 'a', 2_000)).toMatchObject({ ok: false, code: 'locked_out', retryAfterMs: 29_000 });
    // The next wrong attempt after it doubles the wait
    expect(await check(BAD, 'a', 31_001)).toMatchObject({ code: 'locked_out', retryAfterMs: 60_000 });
    expect(await check('246810', 'a', 31_001 + 60_000)).toEqual({ ok: true });
    // Success reset the count
    expect(await check(BAD, 'a', 200_000)).toMatchObject({ code: 'wrong_pin', attemptsLeft: 4 });
  });

  test('a locked-out attempt does not run the hash', async () => {
    for (let i = 0; i < CLIENT_FREE_ATTEMPTS; i++) await check(BAD, 'a');
    const started = Date.now();
    for (let i = 0; i < 20; i++) expect(await check('246810', 'a', 2_000)).toMatchObject({ code: 'locked_out' });
    expect(Date.now() - started).toBeLessThan(500);
  });

  test('a burst of parallel guesses is charged before hashing: not all of them get through', async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => check('000000', 'a')));
    expect(results.filter(r => !r.ok && r.code === 'wrong_pin').length).toBeLessThan(CLIENT_FREE_ATTEMPTS);
    expect(results.filter(r => !r.ok && r.code === 'locked_out').length).toBeGreaterThanOrEqual(10 - CLIENT_FREE_ATTEMPTS + 1);
  });

  test('failures decay over time instead of only clearing on success', async () => {
    for (let i = 0; i < 3; i++) await check(BAD, 'a', 1_000);
    expect(await check(BAD, 'a', 1_000)).toMatchObject({ code: 'wrong_pin', attemptsLeft: 1 });
    // 30 minutes later, three of the four failures are forgiven
    expect(await check(BAD, 'a', 1_000 + 30 * MIN)).toMatchObject({ code: 'wrong_pin', attemptsLeft: 3 });
  });

  test('one client failing PINs cannot lock out another client of the same workspace', async () => {
    for (let i = 0; i < CLIENT_FREE_ATTEMPTS; i++) await check(BAD, 'attacker');
    expect(await check('246810', 'attacker', 2_000)).toMatchObject({ code: 'locked_out' });
    expect(await check('246810', 'owner', 2_000)).toEqual({ ok: true });
    expect(await check(BAD, 'owner', 2_001)).toMatchObject({ code: 'wrong_pin', attemptsLeft: 4 });
  });

  test('other workspaces are unaffected', async () => {
    for (let i = 0; i < CLIENT_FREE_ATTEMPTS; i++) await check(BAD, 'a', 1_000, config, limiter, 'ws-1');
    expect(await check(BAD, 'a', 1_001, config, limiter, 'ws-2')).toMatchObject({ code: 'wrong_pin', attemptsLeft: 4 });
  });

  test('the workspace ceiling stops brute force that rotates client ids', async () => {
    // Each fresh id stays under its own limit, but together they burn the workspace's budget
    for (let i = 0; i < WORKSPACE_FREE_ATTEMPTS - 1; i++) {
      expect(await check(BAD, `rotating-${i}`)).toMatchObject({ ok: false, code: 'wrong_pin' });
    }
    expect(await check(BAD, 'rotating-last')).toMatchObject({ ok: false, code: 'locked_out', retryAfterMs: 30_000 });
    // Now every client of the workspace waits, the right PIN included
    expect(await check('246810', 'yet-another', 2_000)).toMatchObject({ ok: false, code: 'locked_out' });
    // and it passes with time
    expect(await check('246810', 'yet-another', 40_000)).toEqual({ ok: true });
  });
});

describe('rate limit: success and eviction', () => {
  test('an owner unlock does not reset the workspace budget of an attacker rotating ids', async () => {
    for (let i = 0; i < 15; i++) await check(BAD, `rotating-${i}`);
    expect(await check('246810', 'owner')).toEqual({ ok: true });
    // Had the success cleared the workspace bucket, these would all be free again
    for (let i = 15; i < 19; i++) expect(await check(BAD, `rotating-${i}`)).toMatchObject({ code: 'wrong_pin' });
    expect(await check(BAD, 'rotating-last')).toMatchObject({ code: 'locked_out' });
  });

  test('a success gives back the attempt it was charged, so it never starts a workspace lockout itself', async () => {
    for (let i = 0; i < WORKSPACE_FREE_ATTEMPTS - 1; i++) await check(BAD, `rotating-${i}`);
    // This right PIN is the 20th charged attempt: the lock it would start goes away with the refund
    expect(await check('246810', 'owner')).toEqual({ ok: true });
    expect(await check('246810', 'owner-2')).toEqual({ ok: true });
  });

  test('the workspace bucket survives more than 2000 client buckets', async () => {
    const clients: Record<string, unknown> = {};
    for (let i = 0; i < 2100; i++) clients[`ws\u0000c${i}`] = { failures: 1, updatedAt: 1_000_000, lockedUntil: 0 };
    writeFileSync(lockFile, JSON.stringify({
      version: 1,
      clients,
      workspaces: { ws: { failures: WORKSPACE_FREE_ATTEMPTS, updatedAt: 1_000_000, lockedUntil: 1_000_000 + 10 * MIN } },
    }));
    const loaded = new PinAttemptLimiter(lockFile);
    // Any attempt makes it prune and write the file back
    expect(await check(BAD, 'new', 1_000_001, config, loaded, 'other-ws')).toMatchObject({ code: 'wrong_pin' });
    const state = JSON.parse(readFileSync(lockFile, 'utf-8'));
    expect(Object.keys(state.clients).length).toBeLessThanOrEqual(2000);
    expect(state.workspaces.ws).toMatchObject({ failures: WORKSPACE_FREE_ATTEMPTS });
    expect(await check('246810', 'fresh-client', 1_000_002, config, new PinAttemptLimiter(lockFile))).toMatchObject({ ok: false, code: 'locked_out' });
  });
});

describe('hash queue cap', () => {
  test('beyond the cap a hash is refused at once, nothing is computed or counted, and the queue recovers', async () => {
    const previous = setPrivatePinHashQueueLimit(0);
    try {
      // Two hashes take both slots (the slot is taken synchronously)
      const busy = [hashPrivatePin('111111'), hashPrivatePin('222222')];
      await expect(hashPrivatePin('333333')).rejects.toBeInstanceOf(PrivatePinBusyError);
      const refused = await check('000000', 'a');
      expect(refused).toMatchObject({ ok: false, code: 'locked_out', retryAfterMs: expect.any(Number) });
      await Promise.all(busy);
      // The refused check was not charged: this is the client's first wrong attempt
      expect(await check('000000', 'a')).toMatchObject({ code: 'wrong_pin', attemptsLeft: 4 });
      // and the queue works again
      expect((await hashPrivatePin('444444')).pinHash).toHaveLength(64);
    } finally {
      setPrivatePinHashQueueLimit(previous);
    }
  });
});

describe('persistence', () => {
  test('a lockout survives a restart', async () => {
    for (let i = 0; i < CLIENT_FREE_ATTEMPTS; i++) await check(BAD, 'a');
    expect(existsSync(lockFile)).toBe(true);
    // "Restart": a new limiter reads the file
    const restarted = new PinAttemptLimiter(lockFile);
    expect(await check('246810', 'a', 2_000, config, restarted)).toMatchObject({ ok: false, code: 'locked_out', retryAfterMs: 29_000 });
    // and so does a half-spent allowance
    const fresh = new PinAttemptLimiter(join(dir, 'other.json'));
    await check(BAD, 'b', 1_000, config, fresh);
    await check(BAD, 'b', 1_000, config, fresh);
    expect(await check(BAD, 'b', 1_000, config, new PinAttemptLimiter(join(dir, 'other.json')))).toMatchObject({ code: 'wrong_pin', attemptsLeft: 2 });
  });

  test('a success clears the client\'s persisted state and keeps the workspace\'s earlier failures', async () => {
    await check(BAD, 'a');
    await check('246810', 'a');
    const state = JSON.parse(readFileSync(lockFile, 'utf-8'));
    expect(state.clients).toEqual({});
    // One failure (the wrong attempt); the right attempt's own charge was given back
    expect(state.workspaces.ws).toMatchObject({ failures: 1, lockedUntil: 0 });
  });

  test('a corrupt file is set aside: no crash, the PIN is still required', async () => {
    const errors: string[] = [];
    writeFileSync(lockFile, '{ not json');
    const recovered = new PinAttemptLimiter(lockFile, message => errors.push(message));
    expect(errors).toHaveLength(1);
    expect(existsSync(`${lockFile}.corrupt`)).toBe(true);
    expect(await check('000000', 'a', 1_000, config, recovered)).toMatchObject({ ok: false, code: 'wrong_pin' });
    expect(await check('246810', 'a', 1_000, config, recovered)).toEqual({ ok: true });
  });

  test('a file of the wrong shape or with bad numbers is ignored, never trusted', async () => {
    for (const content of [
      '[]', 'null', '"x"', '{"version":2}',
      JSON.stringify({ version: 1, clients: { 'ws\u0000a': { failures: -1, updatedAt: 0, lockedUntil: 0 } }, workspaces: { ws: { failures: 'many' } } }),
    ]) {
      writeFileSync(lockFile, content);
      const lim = new PinAttemptLimiter(lockFile);
      expect(await check('000000', 'a', 1_000, config, lim)).toMatchObject({ ok: false, code: 'wrong_pin' });
    }
  });

  test('an unwritable state folder does not crash the check, and the lockout still applies in memory', async () => {
    writeFileSync(join(dir, 'blocker'), 'a file, not a folder');
    const errors: string[] = [];
    const broken = new PinAttemptLimiter(join(dir, 'blocker', 'lockout.json'), message => errors.push(message));
    for (let i = 0; i < CLIENT_FREE_ATTEMPTS; i++) await check(BAD, 'a', 1_000, config, broken);
    expect(errors.length).toBeGreaterThan(0);
    expect(await check('246810', 'a', 2_000, config, broken)).toMatchObject({ ok: false, code: 'locked_out' });
  });
});
