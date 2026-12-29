import { randomUUID } from 'node:crypto'
import { rmdirSync } from 'node:fs'
import { antigravity } from './antigravity.ts'
import { runAntigravityAuthorization } from './antigravity-authorization.ts'
import { muse } from './muse.ts'
import { findExternalRuntime, MissingRuntime, probeManagedNative, remoteAntigravityRuntime, UnsupportedHost, retire, startConfinedSetup, startManagedProbe, startNative, startRemoteAntigravityLogin, supportsIsolation, supportsManagedIsolation, nativeArtifact, nativePayloadFetch } from './setup-host.ts'
import { startNative as startProductionTurn, supportsIsolation as supportsProductionIsolation } from './process.ts'
import { managedRuntimeStatus, manageNativeRuntime } from './managed-runtime.ts'
import { nativeRuntimeAdmission } from './managed-runtime-lock.ts'
import { NativeTransport } from './transport.ts'
import type { NativeAdapter, NativeAccountAction, NativeManagementAction, NativeProvider, NativeRpc, NativeSetupOptions, NativeStatus, NativeTurn } from './types.ts'
export type * from './types.ts'

const adapters: Record<NativeProvider, NativeAdapter> = { antigravity, muse }
const active = new Map<NativeProvider, Set<AbortController>>()
// A killed setup process can take time to close its pipes. Do not admit a new
// setup or turn until the old child has actually closed, even after the wait bound.
const draining = new Map<NativeProvider, Set<object>>()
interface Login {
  id: string
  owner: string
  controller: AbortController
  status: NativeStatus
  drains: Promise<void>[]
  submitCode?: (code: string) => boolean
  expiry?: ReturnType<typeof setTimeout>
  discardResult?: boolean
}
// The settings list can render repeatedly. Never cache a device challenge.
const verified = new Map<NativeProvider, { until: number; status: NativeStatus }>()
const logins = new Map<NativeProvider, Login>()
type LoginResult = { owner: string; until: number; status: NativeStatus }
const loginResults = new Map<NativeProvider, Map<string, LoginResult>>()
const loginResultLimit = 32
const loginResultLifetime = 5 * 60_000

function stopLogin(login: Login, state: 'cancelled' | 'expired') {
  if (login.status.state !== 'pending') return
  login.status = { state, remoteLogin: login.status.remoteLogin }
  login.submitCode = undefined
  clearTimeout(login.expiry)
  login.controller.abort()
}

export function disconnectNative(provider: NativeProvider) {
  verified.delete(provider)
  loginResults.delete(provider)
  const login = logins.get(provider)
  if (login) {
    login.discardResult = true
    stopLogin(login, 'cancelled')
  }
  for (const op of active.get(provider) ?? []) op.abort()
}

type NativeRun = 'confined' | 'interactive' | { cwd: string; privateFolders?: readonly string[] }

async function run<T>(provider: NativeProvider, controller: AbortController, target: NativeRun,
  fn: (rpc: NativeRpc) => Promise<T>, login?: Login, gracefulLogin = false): Promise<T> {
  const { signal } = controller
  signal.throwIfAborted()
  const release = nativeRuntimeAdmission.enterProcess(provider)
  if (!release) throw new Error('Native runtime update in progress')
  let host: ReturnType<typeof startNative>
  const turn = typeof target === 'object'
  try {
    host = turn ? startProductionTurn(provider, target.cwd, target.privateFolders)
      : target === 'interactive' ? startNative(provider) : startConfinedSetup(provider)
  }
  catch (error) { release(); throw error }
  host.child.once('close', release)
  let childClosed = false
  const closed = new Promise<void>(resolve => host.child.once('close', () => {
    childClosed = true
    draining.get(provider)?.delete(host.child)
    resolve()
  }))
  login?.drains.push(closed)
  const rpc = new NativeTransport(host.child, host.cwd)
  const ops = active.get(provider) ?? new Set<AbortController>()
  active.set(provider, ops)
  ops.add(controller)
  let shutdown: ReturnType<typeof setTimeout> | undefined
  const abort = () => {
    // Give the adapter's AbortSignal listener a bounded chance to flush
    // session/cancel or turn/interrupt before terminating the process.
    // Muse gets time to send its bounded account/loginCancel request.
    if (turn || gracefulLogin) shutdown = setTimeout(() => rpc.close(), gracefulLogin ? 2_500 : 250)
    else rpc.close()
  }
  signal.addEventListener('abort', abort, { once: true })
  // The login record owns the overall deadline and publishes "expired" before aborting.
  const timeout = login ? undefined : setTimeout(() => controller.abort(), turn ? 3_600_000 : 600_000)
  try {
    return await Promise.race([fn(rpc), rpc.closed.then(reason => { throw reason })])
  } finally {
    clearTimeout(shutdown)
    clearTimeout(timeout)
    signal.removeEventListener('abort', abort)
    rpc.close()
    if (!turn) {
      const clean = () => { try { rmdirSync(host.cwd) } catch { /* Never recursively remove provider files. */ } }
      if (childClosed) clean()
      else host.child.once('close', clean)
    }
    if (!turn && !childClosed) {
      const pending = draining.get(provider) ?? new Set<object>()
      draining.set(provider, pending)
      pending.add(host.child)
    }
    retire(host.child)
    if (!turn && !childClosed) {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([closed, new Promise<void>(resolve => { timer = setTimeout(resolve, 2_500) })])
      clearTimeout(timer)
    }
    ops.delete(controller)
  }
}

function failure(error: unknown): NativeStatus {
  if (error instanceof MissingRuntime) return { state: 'missing' }
  if (error instanceof UnsupportedHost) return { state: 'unsupported' }
  return { state: 'error' }
}

export function nativeSetupRuntime(
  provider: NativeProvider, action: 'status' | NativeManagementAction, owner: string, authorized: boolean,
) {
  const host = {
    artifact: nativeArtifact(provider),
    fetchPayload: nativePayloadFetch,
    isolation: supportsManagedIsolation(),
    installedExternally: () => {
      try { findExternalRuntime(provider); return true }
      catch (error) { if (error instanceof MissingRuntime) return false; throw error }
    },
    probe: async (...[executable, artifact, signal]: Parameters<typeof probeManagedNative>) => {
      await probeManagedNative(executable, artifact, signal)
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)])
      deadline.throwIfAborted()
      const child = startManagedProbe(provider, executable)
      const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
      const rpc = new NativeTransport(child, '/tmp')
      const cancel = () => { rpc.close(); retire(child) }
      deadline.addEventListener('abort', cancel, { once: true })
      try {
        const status = await Promise.race([adapters[provider].status(rpc), rpc.closed.then(reason => { throw reason })])
        deadline.throwIfAborted()
        if (status.state !== 'signed-out' && status.state !== 'connected') throw new Error('Unsupported native runtime protocol')
      } finally {
        deadline.removeEventListener('abort', cancel)
        cancel()
        await closed
      }
    },
  }
  if (action === 'status') return managedRuntimeStatus(provider, owner, authorized, host)
  if ((action === 'install' || action === 'update') && logins.has(provider)) {
    return { ...managedRuntimeStatus(provider, owner, authorized, host), canInstall: false, canUpdate: false, blockedReason: 'runtime-busy' }
  }
  const runtime = manageNativeRuntime(provider, action, owner, authorized, host)
  if (runtime.operation?.phase === 'downloading') verified.delete(provider)
  return runtime
}

export function supportsRemoteAntigravityLogin(): boolean {
  try { return !!remoteAntigravityRuntime() }
  catch { return false }
}

async function remoteAntigravityLogin(login: Login): Promise<NativeStatus> {
  const { controller } = login
  const { signal } = controller
  signal.throwIfAborted()
  const release = nativeRuntimeAdmission.enterProcess('antigravity')
  if (!release) return { state: 'error' }
  let host: Awaited<ReturnType<typeof startRemoteAntigravityLogin>>
  try { host = await startRemoteAntigravityLogin(signal) }
  catch (error) { release(); throw error }

  const running = active.get('antigravity') ?? new Set<AbortController>()
  active.set('antigravity', running)
  running.add(controller)
  // Keep cancellation visible to setup and turns until Bubblewrap closes.
  host.child.once('close', () => { running.delete(controller); release() })
  let authenticated = false
  try {
    authenticated = await runAntigravityAuthorization(host.child, signal, (url, submit) => {
      if (signal.aborted || logins.get('antigravity') !== login) return
      login.submitCode = submit
      login.status = { state: 'pending', remoteLogin: 'authorization-code', awaitingCode: true, url }
    })
  } finally {
    login.submitCode = undefined
    try { rmdirSync(host.cwd) } catch { /* Never recursively remove provider files. */ }
  }
  if (!authenticated || signal.aborted) return { state: 'error' }

  // Check account and models through the same filesystem boundary as a native turn.
  const status = await run('antigravity', controller, 'confined', rpc => antigravity.status(rpc), login)
  return status.state === 'connected' ? status : { state: 'error' }
}

async function readAccount(provider: NativeProvider, owner: string, remoteLogin: boolean): Promise<NativeStatus> {
  const cached = verified.get(provider)
  if (owner === 'connection-list' && cached && cached.until > Date.now()) return cached.status
  if (logins.has(provider) || draining.get(provider)?.size ||
    [...(active.get(provider) ?? [])].some(op => op.signal.aborted)) return { state: 'error' }
  const controller = new AbortController()
  const limit = setTimeout(() => controller.abort(), 30_000)
  try {
    const status = await run(provider, controller, 'confined', rpc => adapters[provider].status(rpc))
    if (controller.signal.aborted) return { state: 'cancelled' }
    if (status.state === 'connected') {
      verified.set(provider, { until: Date.now() + 30_000, status: { state: 'connected', models: status.models } })
    } else {
      verified.delete(provider)
      // A confined probe can observe revocation, but cannot retire a new login.
      if (!logins.has(provider) && (status.state === 'signed-out' || status.state === 'expired')) {
        for (const op of active.get(provider) ?? []) op.abort()
      }
    }
    return remoteLogin && (status.state === 'signed-out' || status.state === 'expired')
      ? { ...status, remoteLogin: 'authorization-code', terminalLogin: undefined } : status
  }
  catch (error) { verified.delete(provider); return failure(error) }
  finally { clearTimeout(limit) }
}

function retainLoginResult(provider: NativeProvider, login: Login) {
  const { state, models, terminalLogin, remoteLogin } = login.status
  const status = { state, models, terminalLogin, remoteLogin, loginId: login.id }
  const results = loginResults.get(provider) ?? new Map<string, LoginResult>()
  loginResults.set(provider, results)
  const now = Date.now()
  for (const [id, result] of results) {
    if (result.until <= now) results.delete(id)
  }
  if (results.size >= loginResultLimit) {
    const oldest = results.keys().next().value
    if (oldest !== undefined) results.delete(oldest)
  }
  results.set(login.id, { owner: login.owner, until: now + loginResultLifetime, status })
}

async function runLogin(provider: NativeProvider, login: Login, mode: NonNullable<NativeSetupOptions['loginMode']>) {
  const { controller } = login
  const adapter = adapters[provider]
  const show = (status: NativeStatus) => {
    if (!controller.signal.aborted) login.status = status
  }
  let status: NativeStatus
  try {
    // Verify the account in confinement before offering to replace a shared login.
    status = await run(provider, controller, 'confined', rpc => adapter.status(rpc), login)
    if (status.state === 'signed-out' || status.state === 'expired') {
      await Promise.all(login.drains)
      status = mode === 'remote-antigravity' ? await remoteAntigravityLogin(login) :
        await run(provider, controller, mode === 'interactive' ? 'interactive' : 'confined',
          rpc => adapter.login(rpc, show, controller.signal), login, provider === 'muse')
      if (mode === 'interactive' && status.state === 'connected') {
        await Promise.all(login.drains)
        status = await run(provider, controller, 'confined', rpc => adapter.status(rpc), login)
      }
    }
  } catch (error) { status = failure(error) }
  await Promise.all(login.drains)
  clearTimeout(login.expiry)
  login.submitCode = undefined
  if (!controller.signal.aborted) login.status = status.state === 'pending' ? { state: 'error' } : status
  if (logins.get(provider) === login) {
    logins.delete(provider)
    if (!login.discardResult) retainLoginResult(provider, login)
  }
}

export async function nativeSetup(provider: NativeProvider, action: NativeAccountAction | 'disconnect',
  owner: string, options?: NativeSetupOptions): Promise<NativeStatus> {
  if (!Object.hasOwn(adapters, provider) || !owner) return { state: 'error' }
  if (action === 'disconnect') {
    disconnectNative(provider)
    return { state: 'cancelled' }
  }
  if (!supportsIsolation()) return { state: 'unsupported' }
  const mode = options?.loginMode
  const remoteLogin = provider === 'antigravity' && mode === 'remote-antigravity' && supportsRemoteAntigravityLogin()
  if (action === 'status') return readAccount(provider, owner, remoteLogin)

  const login = logins.get(provider)
  if (action === 'login') {
    if (!mode || !(remoteLogin || (provider === 'antigravity' && mode === 'interactive') ||
      (provider === 'muse' && mode === 'device'))) return { state: 'unsupported' }
    if (login || active.get(provider)?.size || draining.get(provider)?.size) return { state: 'error' }
    verified.delete(provider)
    const current: Login = {
      id: randomUUID(), owner, controller: new AbortController(), drains: [],
      status: { state: 'pending', remoteLogin: remoteLogin ? 'authorization-code' : undefined },
    }
    logins.set(provider, current)
    current.expiry = setTimeout(() => stopLogin(current, 'expired'), 600_000)
    current.expiry.unref()
    void runLogin(provider, current, mode)
    return { ...current.status, loginId: current.id }
  }

  const loginId = options?.loginId
  if (!login || login.id !== loginId || login.owner !== owner) {
    if (action === 'poll' && loginId) {
      const result = loginResults.get(provider)?.get(loginId)
      if (result?.owner === owner && result.until > Date.now()) return result.status
    }
    return { state: 'expired' }
  }
  if (action === 'cancel') stopLogin(login, 'cancelled')
  if (action === 'submitLoginCode') {
    if (!remoteLogin || !options?.authorizationCode || login.controller.signal.aborted) return { state: 'expired' }
    if (login.submitCode?.(options.authorizationCode)) {
      login.submitCode = undefined
      login.status = { state: 'pending', remoteLogin: 'authorization-code' }
    }
  }
  return { ...login.status, loginId: login.id }
}

export async function nativeTurn(provider: NativeProvider, turn: NativeTurn) {
  if (!supportsProductionIsolation() || !Object.hasOwn(adapters, provider) || turn.permissionMode !== 'allow-all' ||
    !turn.cwd || logins.has(provider) || draining.get(provider)?.size ||
    [...(active.get(provider) ?? [])].some(op => op.signal.aborted)) throw new Error('Native agent turn unavailable')
  const controller = new AbortController()
  const abort = () => controller.abort()
  turn.signal.throwIfAborted()
  turn.signal.addEventListener('abort', abort, { once: true })
  try {
    await run(provider, controller, { cwd: turn.cwd, privateFolders: turn.privateFolders }, rpc => adapters[provider].turn(rpc, {
      ...turn, signal: controller.signal,
      onEvent: event => { if (!controller.signal.aborted) turn.onEvent(event) },
      onSession: id => { if (!controller.signal.aborted) turn.onSession(id) },
    }))
  } catch (error) {
    if (error instanceof MissingRuntime) throw new Error('Install the native agent on the workspace host')
    if (error instanceof UnsupportedHost) throw new Error('Cannot isolate this native agent workspace')
    throw new Error(controller.signal.aborted ? 'Native agent cancelled' : 'Native agent failed. Check host setup and sign-in.')
  } finally {
    turn.signal.removeEventListener('abort', abort)
    controller.abort()
  }
}
