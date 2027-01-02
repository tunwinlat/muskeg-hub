import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { realpath } from 'node:fs/promises'
import type { PreparedWindowsDirectRuntime } from '@craft-agent/shared/agent/windows-direct'
import {
  beginNativeCodexAuthChange, getNativeCodexHost, startCodexSessionClient, startCodexDeviceLogin,
  borrowWindowsDirectCodexAccountOperation, tryBeginWindowsDirectCodexAccountOperation, endWindowsDirectCodexAccountOperation,
  type WindowsDirectCodexAccountOperation, type NativeCodexHost,
} from '@craft-agent/shared/agent/codex'

/**
 * Native Codex account (ChatGPT sign-in) for the AI settings / onboarding flow. Runs short-lived
 * app-servers on Craft's Codex profile. Every app-server keeps the tokens it started with, so a
 * sign-in change holds the start gate (auth-change.ts), releases live sessions (`releaseSessions`:
 * a running turn ends with a notice) and closes every other app-server, waiting for each to exit.
 * Sessions restart on the next message with the current sign-in.
 */

export interface NativeCodexAccountStatus {
  available: boolean
  signedIn: boolean
  plan?: string
  workspace?: string
  error?: string
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function requireHost(): NativeCodexHost {
  const host = getNativeCodexHost()
  if (!host) throw new Error('The Codex runtime is not available on this server.')
  return host
}

async function withClient<T>(
  run: (client: Awaited<ReturnType<typeof startCodexSessionClient>>) => Promise<T>,
  authChange?: symbol,
  windowsDirect?: PreparedWindowsDirectRuntime,
  retainUntilExit?: (exited: Promise<void>) => void,
): Promise<T> {
  const host = requireHost()
  if (windowsDirect && (windowsDirect.operation !== 'account' || !windowsDirect.isCurrent() ||
      (await realpath(host.executable)).toLowerCase() !== windowsDirect.executable.toLowerCase())) {
    throw new Error('The approved Windows Codex executable must match the bundled account runtime.')
  }
  const client = await startCodexSessionClient(host, windowsDirect?.cwd ?? host.profileDir, undefined, {
    authChange, windowsDirect, signal: windowsDirect?.signal,
  })
  const abort = () => { client.close() }
  const stillCurrent = () => {
    if (windowsDirect && !windowsDirect.isCurrent()) {
      abort()
      throw new Error('The Windows Codex account authority expired.')
    }
  }
  const watch = windowsDirect ? setInterval(() => {
    try { stillCurrent() } catch { abort() }
  }, 100) : undefined
  watch?.unref()
  windowsDirect?.signal.addEventListener('abort', abort, { once: true })
  try {
    stillCurrent()
    const result = await run(client)
    stillCurrent()
    return result
  } finally {
    clearInterval(watch)
    windowsDirect?.signal.removeEventListener('abort', abort)
    try { await client.closeAndWait() }
    catch (error) {
      if (retainUntilExit) { retainUntilExit(client.exited); throw error }
      // Preserve the existing non-Windows account behavior.
      if (process.platform === 'win32') throw error
    }
  }
}

/** How long a status read backs the connection list and "Validate connection". */
export const NATIVE_CODEX_STATUS_TTL_MS = 15_000

let cachedStatus: { status: NativeCodexAccountStatus; at: number; host: NativeCodexHost } | undefined
let inflightStatus: { promise: Promise<NativeCodexAccountStatus>; generation: number } | undefined
/** Bumped by invalidation: a read that started before it never fills the cache. */
let statusGeneration = 0

/** Forget the cached status (sign-in, sign-out, or anything else that changes the account). */
export function invalidateNativeCodexAccountStatus(): void {
  statusGeneration++
  cachedStatus = undefined
  inflightStatus = undefined
}

/** The account status, read from the runtime at most once per `maxAgeMs` (concurrent reads share one). */
export async function getCachedNativeCodexAccountStatus(
  options: { maxAgeMs?: number; now?: () => number } = {},
): Promise<NativeCodexAccountStatus> {
  const { maxAgeMs = NATIVE_CODEX_STATUS_TTL_MS, now = Date.now } = options
  const host = getNativeCodexHost()
  if (!host) return { available: false, signedIn: false }
  if (cachedStatus && cachedStatus.host === host && now() - cachedStatus.at < maxAgeMs) return cachedStatus.status
  if (inflightStatus?.generation === statusGeneration) return inflightStatus.promise
  return getNativeCodexAccountStatus({ now })
}

/**
 * Read the account status from the runtime now (and refresh the cache). Skips the TTL, but callers
 * that arrive while a read is running share it instead of each starting an app-server.
 */
export async function getNativeCodexAccountStatus(options: { now?: () => number; windowsDirect?: PreparedWindowsDirectRuntime; accountOperation?: WindowsDirectCodexAccountOperation } = {}): Promise<NativeCodexAccountStatus> {
  if (options.accountOperation && !options.windowsDirect) throw new Error('The Windows Codex account authority is unavailable.')
  if (options.windowsDirect) {
    const lease = acquireWindowsAccountLease(options)
    try { return await readNativeCodexAccountStatus(options.windowsDirect, lease?.retainUntilExit) }
    finally { lease?.end() }
  }
  // Existing isolated/legacy status remains available, but it must not overlap a direct turn
  // or managed account mutation while its profile-reading child is alive.
  if (process.platform === 'win32') {
    const operation = tryBeginWindowsDirectCodexAccountOperation()
    if (!operation) return { available: false, signedIn: false, error: 'The Windows Codex account or a direct turn is active.' }
    const borrow = borrowWindowsDirectCodexAccountOperation(operation)
    try { return await readNativeCodexAccountStatus(undefined, borrow.retainUntilExit) }
    finally { borrow.end(); endWindowsDirectCodexAccountOperation(operation) }
  }
  const host = getNativeCodexHost()
  if (!host) return { available: false, signedIn: false }
  if (inflightStatus?.generation === statusGeneration) return inflightStatus.promise
  const generation = statusGeneration
  const promise = readNativeCodexAccountStatus()
  inflightStatus = { promise, generation }
  try {
    const status = await promise
    if (generation === statusGeneration) cachedStatus = { status, at: (options.now ?? Date.now)(), host }
    return status
  } finally {
    if (inflightStatus?.promise === promise) inflightStatus = undefined
  }
}

async function readNativeCodexAccountStatus(windowsDirect?: PreparedWindowsDirectRuntime, retainUntilExit?: (exited: Promise<void>) => void): Promise<NativeCodexAccountStatus> {
  try {
    return await withClient(async client => {
      const account = object(object(await client.request('account/read', { refreshToken: false }, 30_000))?.account)
      if (account?.type !== 'chatgpt') return { available: true, signedIn: false }
      return {
        available: true,
        signedIn: true,
        ...(typeof account.planType === 'string' && { plan: account.planType }),
        ...(typeof account.workspaceName === 'string' && { workspace: account.workspaceName }),
      }
    }, undefined, windowsDirect, retainUntilExit)
  } catch (error) {
    if (windowsDirect) throw error
    return { available: true, signedIn: false, error: error instanceof Error ? error.message : String(error) }
  }
}

let activeLogin: { cancel(): Promise<void> } | null = null

export interface NativeCodexAuthChangeOptions {
  windowsDirect?: PreparedWindowsDirectRuntime
  accountOperation?: WindowsDirectCodexAccountOperation
  /**
   * Close every live session app-server (resolves once they have exited); a running turn ends with
   * a notice. Called while the start gate is held, so no session restarts on the old tokens.
   */
  releaseSessions?: () => Promise<void>
}

export const NATIVE_CODEX_SIGN_OUT_INCOMPLETE_ERROR =
  'Sign-out did not complete: Codex still has a ChatGPT sign-in on this server. Try again.'

/**
 * ChatGPT device sign-in: reports the code via `onDeviceCode`, then waits for the user to approve
 * it in the browser. Resolves when signed in; rejects on cancel/expiry/failure.
 */
export async function signInNativeCodex(
  onDeviceCode: (code: { userCode: string; verificationUri: string }) => void,
  options: NativeCodexAuthChangeOptions = {},
): Promise<void> {
  const lease = acquireWindowsAccountLease(options)
  try {
    await cancelNativeCodexSignIn()
    try {
      // Windows holds the direct lease while the user approves the code.
      await signInWithDeviceCode(onDeviceCode, options.windowsDirect, lease?.retainUntilExit)
    } finally {
      invalidateNativeCodexAccountStatus()
    }
    const change = await beginNativeCodexAuthChange()
    try {
      await options.releaseSessions?.()
      await change.closeOtherClients()
    } finally {
      change.end()
      invalidateNativeCodexAccountStatus()
    }
  } finally { lease?.end() }
}

async function signInWithDeviceCode(onDeviceCode: (code: { userCode: string; verificationUri: string }) => void,
  windowsDirect?: PreparedWindowsDirectRuntime, retainUntilExit?: (exited: Promise<void>) => void): Promise<void> {
  await withClient(async client => {
    const flow = await startCodexDeviceLogin(client)
    activeLogin = flow
    try {
      if (windowsDirect && !windowsDirect.isCurrent()) throw new Error('The Windows Codex account authority expired.')
      onDeviceCode({ userCode: flow.userCode, verificationUri: flow.verificationUrl })
      const outcome = await flow.completion
      if (outcome !== 'connected') {
        throw new Error(outcome === 'canceled' ? 'Sign-in was cancelled.'
          : outcome === 'expired' ? 'The sign-in code expired. Try again.'
          : 'ChatGPT sign-in failed. If it was blocked, enable device-code sign-in in your ChatGPT security settings.')
      }
    } finally {
      if (activeLogin === flow) activeLogin = null
    }
  }, undefined, windowsDirect, retainUntilExit)
}

export async function cancelNativeCodexSignIn(): Promise<void> {
  const login = activeLogin
  activeLogin = null
  await login?.cancel().catch(() => undefined)
}

export async function signOutNativeCodex(options: NativeCodexAuthChangeOptions = {}): Promise<void> {
  const lease = acquireWindowsAccountLease(options)
  try {
    // A pending device sign-in would write auth.json again when approved.
    await cancelNativeCodexSignIn()
    const host = requireHost()
    const change = await beginNativeCodexAuthChange()
    try {
      await options.releaseSessions?.()
      await change.closeOtherClients()
      await withClient(client => client.request('account/logout', {}, 30_000), change.token, options.windowsDirect, lease?.retainUntilExit)
      await change.closeOtherClients()
      await verifySignedOut(host, change.token, options.windowsDirect, lease?.retainUntilExit)
    } finally {
      change.end()
      invalidateNativeCodexAccountStatus()
    }
  } finally { lease?.end() }
}

function acquireWindowsAccountLease(options: NativeCodexAuthChangeOptions): { end(): void; retainUntilExit(exited: Promise<void>): void } | undefined {
  if (options.accountOperation && (process.platform !== 'win32' || !options.windowsDirect)) throw new Error('The Windows Codex account authority is unavailable.')
  if (process.platform !== 'win32') return
  if (!options.windowsDirect || options.windowsDirect.operation !== 'account' || !options.windowsDirect.isCurrent()) {
    throw new Error('The Windows Codex account authority is unavailable.')
  }
  if (options.accountOperation) return borrowWindowsDirectCodexAccountOperation(options.accountOperation)
  const operation = tryBeginWindowsDirectCodexAccountOperation()
  if (!operation) throw new Error('The Windows Codex account or a direct turn is active.')
  const borrow = borrowWindowsDirectCodexAccountOperation(operation)
  return {
    retainUntilExit: borrow.retainUntilExit,
    end() { borrow.end(); endWindowsDirectCodexAccountOperation(operation) },
  }
}

/** Fresh `account/read` on a new app-server, plus the profile's auth.json: both must be gone. */
async function verifySignedOut(host: NativeCodexHost, authChange: symbol, windowsDirect?: PreparedWindowsDirectRuntime,
  retainUntilExit?: (exited: Promise<void>) => void): Promise<void> {
  const account = await withClient(
    async client => object(await client.request('account/read', { refreshToken: false }, 15_000))?.account,
    authChange, windowsDirect, retainUntilExit,
  )
  if (account || existsSync(join(host.profileDir, 'auth.json'))) throw new Error(NATIVE_CODEX_SIGN_OUT_INCOMPLETE_ERROR)
}
