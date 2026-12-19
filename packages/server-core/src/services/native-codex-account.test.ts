import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeNativeCodexUtilityClient, liveNativeCodexClientCount, readNativeCodexUsage, setNativeCodexHost } from '@craft-agent/shared/agent/codex'
import {
  getCachedNativeCodexAccountStatus, getNativeCodexAccountStatus, invalidateNativeCodexAccountStatus,
  NATIVE_CODEX_SIGN_OUT_INCOMPLETE_ERROR, NATIVE_CODEX_STATUS_TTL_MS, signInNativeCodex, signOutNativeCodex,
} from './native-codex-account'

// A stand-in for `codex app-server` with a file-backed account: auth.json in $CODEX_HOME means
// signed in. Every request is logged to $CODEX_HOME/log.jsonl. Never the real profile.
const FAKE_SERVER = String.raw`
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const home = process.env.CODEX_HOME;
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const log = method => appendFileSync(home + '/log.jsonl', JSON.stringify({ method, pid: process.pid }) + '\n');
log('spawn');
// Token refresh (F3): with $CODEX_HOME/refresh-after-ms, a process that started signed in writes the
// tokens it read at startup back to auth.json after that many ms, as a refresh would.
const tokens = existsSync(home + '/auth.json') ? readFileSync(home + '/auth.json', 'utf8') : null;
if (tokens !== null && existsSync(home + '/refresh-after-ms')) {
  setTimeout(() => { writeFileSync(home + '/auth.json', tokens); log('refresh-write'); }, Number(readFileSync(home + '/refresh-after-ms', 'utf8')));
}
// With $CODEX_HOME/hang-reads, a process that started signed in never answers a usage read (it stays up).
const hang = tokens !== null && existsSync(home + '/hang-reads');
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  if (method) log(method);
  if (method === 'initialize') return send({ id, result: {} });
  if (method === 'account/read') {
    return send({ id, result: { account: existsSync(home + '/auth.json') ? { type: 'chatgpt', planType: 'plus' } : null } });
  }
  if (method === 'account/rateLimits/read') return hang ? undefined : send({ id, result: {} });
  if (method === 'account/logout') {
    if (!existsSync(home + '/keep-auth-on-logout')) rmSync(home + '/auth.json', { force: true });
    return send({ id, result: {} });
  }
  if (method === 'account/login/start') {
    send({ id, result: { type: 'chatgptDeviceCode', loginId: 'login-1', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-1234' } });
    const success = !existsSync(home + '/deny-login');
    setTimeout(() => {
      if (success) writeFileSync(home + '/auth.json', '{}');
      send({ method: 'account/login/completed', params: { loginId: 'login-1', success } });
    }, 20);
    return;
  }
  if (id !== undefined) send({ id, result: {} });
});
`

let dir: string
let profile: string

function methods(): string[] {
  const file = join(profile, 'log.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line).method as string)
}
function pids(): number[] {
  const file = join(profile, 'log.jsonl')
  if (!existsSync(file)) return []
  return [...new Set(readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line).pid as number))]
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const reads = () => methods().filter(m => m === 'account/read').length
const signIn = () => writeFileSync(join(profile, 'auth.json'), '{}')

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'craft-codex-account-'))
  profile = join(dir, 'profile')
  mkdirSync(profile)
  const executable = join(dir, 'codex')
  writeFileSync(executable, `#!${process.execPath}\n${FAKE_SERVER}`, { mode: 0o700 })
  setNativeCodexHost({ executable, profileDir: profile, pathDirs: [dir], disabledFeatures: [] })
  invalidateNativeCodexAccountStatus()
})

afterEach(async () => {
  await closeNativeCodexUtilityClient()
  setNativeCodexHost(undefined)
  invalidateNativeCodexAccountStatus()
  rmSync(dir, { recursive: true, force: true })
})

describe('Native Codex account status cache (#20)', () => {
  it('reads the runtime at most once per TTL; concurrent reads share one', async () => {
    signIn()
    let now = 1_000
    const clock = { now: () => now }
    const [a, b] = await Promise.all([getCachedNativeCodexAccountStatus(clock), getCachedNativeCodexAccountStatus(clock)])
    expect(a).toEqual({ available: true, signedIn: true, plan: 'plus' })
    expect(b).toEqual(a)
    expect(reads()).toBe(1)

    now += NATIVE_CODEX_STATUS_TTL_MS - 1
    await getCachedNativeCodexAccountStatus(clock)
    expect(reads()).toBe(1)

    now += 1
    await getCachedNativeCodexAccountStatus(clock)
    expect(reads()).toBe(2)
  })

  it('a forced read joins a read already in flight instead of starting another app-server (#38 O2)', async () => {
    signIn()
    const results = await Promise.all([getNativeCodexAccountStatus(), getNativeCodexAccountStatus(), getCachedNativeCodexAccountStatus(), getNativeCodexAccountStatus()])
    expect(results.every(r => r.signedIn)).toBe(true)
    expect(reads()).toBe(1)
    await getNativeCodexAccountStatus() // nothing in flight: a forced read still reads
    expect(reads()).toBe(2)
  })

  it('invalidation forces a new read, and a read started before it never fills the cache', async () => {
    signIn()
    expect((await getCachedNativeCodexAccountStatus()).signedIn).toBe(true)
    rmSync(join(profile, 'auth.json'))
    expect((await getCachedNativeCodexAccountStatus()).signedIn).toBe(true) // cached
    invalidateNativeCodexAccountStatus()
    expect(await getCachedNativeCodexAccountStatus()).toEqual({ available: true, signedIn: false })

    signIn()
    const stale = getNativeCodexAccountStatus()
    invalidateNativeCodexAccountStatus()
    rmSync(join(profile, 'auth.json'))
    await stale
    expect((await getCachedNativeCodexAccountStatus()).signedIn).toBe(false)
    expect(reads()).toBe(4)
  })

  it('reports no runtime without starting one', async () => {
    setNativeCodexHost(undefined)
    expect(await getCachedNativeCodexAccountStatus()).toEqual({ available: false, signedIn: false })
  })
})

describe('Native Codex sign-out / sign-in release live sessions (#20)', () => {
  it('sign-out releases sessions before the logout, verifies with a fresh read, and the cached status follows', async () => {
    signIn()
    expect((await getCachedNativeCodexAccountStatus()).signedIn).toBe(true)
    const order: string[] = []
    await signOutNativeCodex({
      releaseSessions: async () => { order.push(`release (logouts so far: ${methods().filter(m => m === 'account/logout').length})`) },
    })
    expect(order).toEqual(['release (logouts so far: 0)'])
    // A new app-server read the account after the logout.
    expect(methods().slice(methods().indexOf('account/logout'))).toEqual(['account/logout', 'spawn', 'initialize', 'initialized', 'account/read'])
    expect(existsSync(join(profile, 'auth.json'))).toBe(false)
    expect(await getCachedNativeCodexAccountStatus()).toEqual({ available: true, signedIn: false })
    expect(liveNativeCodexClientCount()).toBe(0)
  })

  it('a failed sign-out still invalidates the status and opens the start gate', async () => {
    let releases = 0
    setNativeCodexHost({ executable: join(dir, 'missing-codex'), profileDir: profile, pathDirs: [dir], disabledFeatures: [] })
    await expect(signOutNativeCodex({ releaseSessions: async () => { releases++ } })).rejects.toThrow()
    expect(releases).toBe(1)
    // The gate is open again: a status read starts at once.
    expect((await getNativeCodexAccountStatus()).error).toBeDefined()
  })

  it('F3: sign-out reports a failure when Codex still has a sign-in afterwards', async () => {
    signIn()
    writeFileSync(join(profile, 'keep-auth-on-logout'), '')
    await expect(signOutNativeCodex()).rejects.toThrow(NATIVE_CODEX_SIGN_OUT_INCOMPLETE_ERROR)
    expect(await getCachedNativeCodexAccountStatus()).toMatchObject({ signedIn: true })
  })

  it('F3: no app-server can bring auth.json back after sign-out (running before it, or started during it)', async () => {
    signIn()
    // Every process that starts signed in writes its tokens back 400 ms later (a refresh).
    writeFileSync(join(profile, 'refresh-after-ms'), '400')
    // (b) A short-lived usage read already running, its request still pending.
    writeFileSync(join(profile, 'hang-reads'), '')
    const before = readNativeCodexUsage({ executable: join(dir, 'codex'), profileDir: profile, pathDirs: [dir], disabledFeatures: [] })
    before.catch(() => undefined)
    for (let i = 0; i < 200 && !methods().includes('account/rateLimits/read'); i++) await sleep(10)

    // (a) Another one starts after the session release, before the logout (a message, a usage poll).
    let during: Promise<unknown> | undefined
    await signOutNativeCodex({
      releaseSessions: async () => {
        during = readNativeCodexUsage({ executable: join(dir, 'codex'), profileDir: profile, pathDirs: [dir], disabledFeatures: [] })
      },
    })
    await expect(before).rejects.toThrow('disconnected') // closed before the logout
    expect(await during).toBeNull() // waited at the gate, then ran on the signed-out profile
    const log = methods()
    // The second usage read only began after the logout and its verification.
    expect(log.lastIndexOf('account/rateLimits/read')).toBeGreaterThan(log.lastIndexOf('account/read'))
    expect(log.indexOf('account/logout')).toBeLessThan(log.lastIndexOf('account/read'))

    await sleep(700) // past every scheduled refresh
    expect(methods()).not.toContain('refresh-write')
    expect(existsSync(join(profile, 'auth.json'))).toBe(false)
    // The usage read that waited at the gate ran on the shared utility app-server (#38 O1), which stays up
    // for its idle timeout. It started after the logout was verified, so it holds no sign-in to write back
    // (checked above): it is the only process that may outlive the sign-out, and closing it leaves none.
    expect(pids().filter(alive).length).toBeLessThanOrEqual(1)
    await closeNativeCodexUtilityClient()
    expect(pids().filter(alive)).toEqual([])
    expect(existsSync(join(profile, 'auth.json'))).toBe(false)
    expect(liveNativeCodexClientCount()).toBe(0)
  })

  it('sign-in releases sessions once it completes; a failed sign-in does not', async () => {
    expect((await getCachedNativeCodexAccountStatus()).signedIn).toBe(false)
    let releases = 0
    const codes: string[] = []
    await signInNativeCodex(code => codes.push(code.userCode), { releaseSessions: async () => { releases++ } })
    expect(codes).toEqual(['ABCD-1234'])
    expect(releases).toBe(1)
    expect((await getCachedNativeCodexAccountStatus()).signedIn).toBe(true) // invalidated, read again

    rmSync(join(profile, 'auth.json'))
    writeFileSync(join(profile, 'deny-login'), '')
    await expect(signInNativeCodex(() => {}, { releaseSessions: async () => { releases++ } })).rejects.toThrow(/sign-in failed/)
    expect(releases).toBe(1)
    expect((await getCachedNativeCodexAccountStatus()).signedIn).toBe(false)
  })
})
