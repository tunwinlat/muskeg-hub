import { mkdtempSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { antigravity } from './antigravity.ts'
import { runAntigravityAuthorization } from './antigravity-authorization.ts'
import { muse } from './muse.ts'
import { findExternalRuntime, MissingRuntime, probeManagedNative, remoteAntigravityRuntime, UnsupportedHost, retire, startManagedProbe, startNative, startRemoteAntigravityLogin, supportsIsolation, supportsManagedIsolation, nativeArtifact, nativePayloadFetch } from './setup-host.ts'
import { startNative as startProductionTurn, supportsIsolation as supportsProductionIsolation } from './process.ts'
import { managedRuntimeStatus, manageNativeRuntime } from './managed-runtime.ts'
import { nativeRuntimeAdmission } from './managed-runtime-lock.ts'
import { NativeTransport } from './transport.ts'
import type { NativeAdapter, NativeAccountAction, NativeManagementAction, NativeProvider, NativeRpc, NativeStatus, NativeTurn } from './types.ts'
export type * from './types.ts'

const adapters: Record<NativeProvider, NativeAdapter> = { antigravity, muse }
const active = new Map<NativeProvider, Set<AbortController>>()
// A killed setup process can take time to close its pipes. Do not admit a new
// setup or turn until the old child has actually closed, even after the wait bound.
const draining = new Map<NativeProvider, Set<object>>()
interface Login {
  owner: string
  controller: AbortController
  status: NativeStatus
  submitCode?: (code: string) => boolean
  expiry?: ReturnType<typeof setTimeout>
}
// The settings list can render repeatedly. Never cache a device challenge.
const verified = new Map<NativeProvider, { until: number; status: NativeStatus }>()
const logins = new Map<NativeProvider, Login>()

function stopLogin(provider: NativeProvider) {
  const login = logins.get(provider)
  logins.delete(provider)
  if (login) login.submitCode = undefined
  clearTimeout(login?.expiry)
  login?.controller.abort()
}

export function disconnectNative(provider: NativeProvider) {
  verified.delete(provider)
  stopLogin(provider)
  for (const op of active.get(provider) ?? []) op.abort()
}

async function run<T>(provider: NativeProvider, controller: AbortController, cwd: string | undefined,
  fn: (rpc: NativeRpc) => Promise<T>, privateFolders?: readonly string[], loginSetup = false): Promise<T> {
  const { signal } = controller
  signal.throwIfAborted()
  const release = nativeRuntimeAdmission.enterProcess(provider)
  if (!release) throw new Error('Native runtime update in progress')
  let host: ReturnType<typeof startNative>
  try { host = cwd === undefined ? startNative(provider) : startProductionTurn(provider, cwd, privateFolders) }
  catch (error) { release(); throw error }
  host.child.once('close', release)
  let childClosed = false
  const closed = new Promise<void>(resolve => host.child.once('close', () => {
    childClosed = true
    draining.get(provider)?.delete(host.child)
    resolve()
  }))
  const rpc = new NativeTransport(host.child, host.cwd)
  const ops = active.get(provider) ?? new Set<AbortController>()
  active.set(provider, ops)
  ops.add(controller)
  let shutdown: ReturnType<typeof setTimeout> | undefined
  const abort = () => {
    // Give the adapter's AbortSignal listener a bounded chance to flush
    // session/cancel or turn/interrupt before terminating the process.
    // Muse gets time to send its bounded account/loginCancel request.
    if (cwd || loginSetup) shutdown = setTimeout(() => rpc.close(), loginSetup ? 2_500 : 250)
    else rpc.close()
  }
  signal.addEventListener('abort', abort, { once: true })
  // The login record owns the overall deadline and publishes "expired" before aborting.
  const timeout = loginSetup ? undefined : setTimeout(() => controller.abort(), cwd ? 3_600_000 : 600_000)
  try {
    return await Promise.race([fn(rpc), rpc.closed.then(reason => { throw reason })])
  } finally {
    clearTimeout(shutdown)
    clearTimeout(timeout)
    signal.removeEventListener('abort', abort)
    rpc.close()
    if (!cwd) {
      const clean = () => { try { rmdirSync(host.cwd) } catch { /* Never recursively remove provider files. */ } }
      if (childClosed) clean()
      else host.child.once('close', clean)
    }
    if (!cwd && !childClosed) {
      const pending = draining.get(provider) ?? new Set<object>()
      draining.set(provider, pending)
      pending.add(host.child)
    }
    retire(host.child)
    if (!cwd && !childClosed) {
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
  if ((action === 'install' || action === 'update') && logins.get(provider)?.status.state === 'pending') {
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
  const checkDirectory = mkdtempSync(join(tmpdir(), 'antigravity-status-'))
  try {
    const status = await run('antigravity', controller, checkDirectory, rpc => antigravity.status(rpc))
    return status.state === 'connected' ? status : { state: 'error' }
  } finally {
    try { rmdirSync(checkDirectory) } catch { /* Never recursively remove provider files. */ }
  }
}

export async function nativeSetup(provider: NativeProvider, action: NativeAccountAction | 'disconnect',
  owner: string, options?: { remoteAntigravity: true; authorizationCode?: string }): Promise<NativeStatus> {
  if (!Object.hasOwn(adapters, provider) || !owner) return { state: 'error' }
  if (action === 'disconnect') {
    disconnectNative(provider)
    return { state: 'cancelled' }
  }
  if (!supportsIsolation()) return { state: 'unsupported' }
  const remoteLogin = provider === 'antigravity' && !!options?.remoteAntigravity && supportsRemoteAntigravityLogin()
  const cached = verified.get(provider)
  if (action === 'status' && owner === 'connection-list' && cached && cached.until > Date.now()) return cached.status
  const previous = logins.get(provider)
  if (previous && previous.owner !== owner) return { state: 'error' }
  if (action === 'submitLoginCode') {
    if (!remoteLogin || !options?.authorizationCode || !previous || previous.controller.signal.aborted) {
      return { state: 'expired' }
    }
    if (!previous.submitCode?.(options.authorizationCode)) {
      return previous.status
    }
    previous.submitCode = undefined
    previous.status = { state: 'pending', remoteLogin: 'authorization-code' }
    return previous.status
  }
  if (action === 'cancel') {
    stopLogin(provider)
    return { state: 'cancelled' }
  }
  if (action === 'poll') {
    if (!previous) return { state: 'expired' }
    if (previous.status.state !== 'pending') stopLogin(provider)
    return previous.status
  }
  if (previous?.status.state === 'pending' && !previous.controller.signal.aborted) return previous.status
  if (draining.get(provider)?.size || [...(active.get(provider) ?? [])].some(op => op.signal.aborted)) return { state: 'error' }
  stopLogin(provider)
  const controller = new AbortController()
  const adapter = adapters[provider]
  if (action === 'status') {
    const limit = setTimeout(() => controller.abort(), 30_000)
    try {
      const status = await run(provider, controller, undefined, rpc => adapter.status(rpc))
      if (controller.signal.aborted) return { state: 'cancelled' }
      if (status.state === 'connected') {
        verified.set(provider, { until: Date.now() + 30_000, status: { state: 'connected', models: status.models } })
      } else {
        verified.delete(provider)
        if (status.state === 'signed-out' || status.state === 'expired') disconnectNative(provider)
      }
      return remoteLogin && (status.state === 'signed-out' || status.state === 'expired')
        ? { ...status, remoteLogin: 'authorization-code', terminalLogin: undefined } : status
    }
    catch (error) { verified.delete(provider); return failure(error) }
    finally { clearTimeout(limit) }
  }
  if (action !== 'login' || active.get(provider)?.size) return { state: 'error' }
  verified.delete(provider)
  const login: Login = { owner, controller, status: { state: 'pending' } }
  logins.set(provider, login)
  login.expiry = setTimeout(() => {
    if (logins.get(provider) === login && login.status.state === 'pending') {
      login.status = { state: 'expired' }
      login.submitCode = undefined
      controller.abort()
    }
  }, 600_000)
  login.expiry.unref()
  const update = (status: NativeStatus) => {
    if (logins.get(provider) === login && !controller.signal.aborted) login.status = status
  }
  // Never silently replace an authenticated account shared with the vendor CLI.
  void run(provider, controller, undefined, rpc => adapter.status(rpc)).then(status => {
    if (status.state !== 'signed-out' && status.state !== 'expired') return status
    if (draining.get(provider)?.size) return { state: 'error' as const }
    return remoteLogin ? remoteAntigravityLogin(login) :
      run(provider, controller, undefined, rpc => adapter.login(rpc, update, controller.signal), undefined, provider === 'muse')
  }).then(update, error => update(failure(error)))
  return login.status
}

export async function nativeTurn(provider: NativeProvider, turn: NativeTurn) {
  if (!supportsProductionIsolation() || !Object.hasOwn(adapters, provider) || turn.permissionMode !== 'allow-all' ||
    !turn.cwd || logins.get(provider)?.status.state === 'pending' || draining.get(provider)?.size ||
    [...(active.get(provider) ?? [])].some(op => op.signal.aborted)) throw new Error('Native agent turn unavailable')
  const controller = new AbortController()
  const abort = () => controller.abort()
  turn.signal.throwIfAborted()
  turn.signal.addEventListener('abort', abort, { once: true })
  try {
    await run(provider, controller, turn.cwd, rpc => adapters[provider].turn(rpc, {
      ...turn, signal: controller.signal,
      onEvent: event => { if (!controller.signal.aborted) turn.onEvent(event) },
      onSession: id => { if (!controller.signal.aborted) turn.onSession(id) },
    }), turn.privateFolders)
  } catch (error) {
    if (error instanceof MissingRuntime) throw new Error('Install the native agent on the workspace host')
    if (error instanceof UnsupportedHost) throw new Error('Cannot isolate this native agent workspace')
    throw new Error(controller.signal.aborted ? 'Native agent cancelled' : 'Native agent failed. Check host setup and sign-in.')
  } finally {
    turn.signal.removeEventListener('abort', abort)
    controller.abort()
  }
}
