import { randomUUID } from 'node:crypto'
import { rmdirSync } from 'node:fs'
import { antigravity } from './antigravity.ts'
import { runAntigravityAuthorization } from './antigravity-authorization.ts'
import { muse, museEphemeralTurn } from './muse.ts'
import { findExternalRuntime, MissingRuntime, probeManagedNative, remoteAntigravityRuntime, UnsupportedHost, retire, startConfinedSetup, startManagedProbe, startNative, startRemoteAntigravityLogin, supportsIsolation, supportsManagedIsolation, nativeArtifact, nativePayloadFetch, windowsNativeCapability } from './setup-host.ts'
import { startNative as startProductionTurn, supportsIsolation as supportsProductionIsolation } from './process.ts'
import { managedRuntimeStatus, manageNativeRuntime } from './managed-runtime.ts'
import { nativeRuntimeAdmission } from './managed-runtime-lock.ts'
import { probeManagedProtocol } from './managed-protocol-probe.ts'
import { childProtocolConnection, NativeTransport, retainUntilDrain } from './transport.ts'
import { nativeProviderStatus } from './owned-status.ts'
import { guardedNativeApproval, runWindowsNative } from './windows-lifecycle.ts'
import { runWindowsDirectVendor, windowsDirectVendorGrant, WindowsVendorResumeUnavailable } from './windows-direct.ts'
import type { NativeAdapter, NativeAccountAction, NativeManagementAction, NativeProvider, NativeRpc, NativeSetupOptions, NativeStatus, NativeTurn, NativeWorkspaceAuthority } from './types.ts'
export type * from './types.ts'

const adapters: Record<NativeProvider, NativeAdapter> = { antigravity, muse }
const active = new Map<NativeProvider, Set<AbortController>>()
// A killed setup process can take time to close its pipes. Do not admit a new
// setup or turn until the old child has actually closed, even after the wait bound.
const draining = new Map<NativeProvider, Set<object>>()
interface Login {
  id: string
  owner: string
  windowsLogin: boolean
  quarantined?: boolean
  controller: AbortController
  status: NativeStatus
  drains: Promise<void>[]
  authority?: NativeWorkspaceAuthority
  authorityIdentity?: Readonly<{ workspaceId: string; workspaceRoot: string; attachmentId: string; policyGeneration: string; signal: AbortSignal; approvalIdentity?: string; grantSignal?: AbortSignal }>
  watch?: ReturnType<typeof setInterval>
  submitCode?: (code: string) => boolean
  expiry?: ReturnType<typeof setTimeout>
}
// The settings list can render repeatedly. Never cache a device challenge.
const verified = new Map<NativeProvider, { until: number; status: NativeStatus }>()
const logins = new Map<NativeProvider, Login>()
/** True from accepted Windows login through confirmed retirement in either lane. */
export function isWindowsNativeLoginBusy(provider: NativeProvider): boolean {
  return logins.get(provider)?.windowsLogin === true
}
/** Compatibility alias. Both managed Windows lanes share the busy lifetime. */
export const isWindowsDirectLoginBusy = isWindowsNativeLoginBusy

/** Host-internal lifecycle notification; never populated from renderer options. */
export interface NativeDirectLoginLifecycle {
  onWindowsNativeLoginAccepted?(provider: NativeProvider): void
  onWindowsDirectLoginAccepted?(provider: NativeProvider): void
}
type LoginResult = {
  owner: string; until: number; status: NativeStatus
  workspaceId?: string; workspaceRoot?: string; attachmentId?: string; policyGeneration?: string; signal?: AbortSignal
  approvalIdentity?: string; grantSignal?: AbortSignal; authority?: NativeWorkspaceAuthority; windowsDirect: boolean
}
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

type NativeRun = 'confined' | 'interactive' | 'muse-login' | NativeTurn

function permitsWindowsVendor(authority: NativeWorkspaceAuthority | undefined, provider: NativeProvider, kind: 'status' | 'login' | 'turn') {
  if (!authority || authority.signal.aborted || !authority.isCurrent()) return false
  return authority.windowsDirect ? !!windowsDirectVendorGrant(authority, provider, kind) :
    !!windowsNativeCapability()?.permits(provider, kind)
}

async function run<T>(provider: NativeProvider, controller: AbortController, target: NativeRun,
  fn: (rpc: NativeRpc, directTurn?: NativeTurn, privateMuseHome?: string) => Promise<T>, login?: Login, gracefulLogin = false,
  authority?: NativeWorkspaceAuthority): Promise<T> {
  const { signal } = controller
  signal.throwIfAborted()
  if (process.platform === 'win32') {
    const owner = authority ?? login?.authority
    if (!owner) throw new UnsupportedHost()
    const kind = typeof target === 'object' ? 'turn' : target === 'confined' ? 'status' : 'login'
    const ops = active.get(provider) ?? new Set<AbortController>()
    active.set(provider, ops); ops.add(controller)
    const timeout = login ? undefined : setTimeout(() => controller.abort(), kind === 'turn' ? 3_600_000 : 600_000)
    if (owner.windowsDirect) {
      // Status probes made before and after sign-in belong to the same login grant.
      try { return await runWindowsDirectVendor(provider, login ? 'login' : kind, owner, controller, fn,
        typeof target === 'object' ? target : undefined, login ? closed => login.drains.push(closed) : undefined) }
      finally { clearTimeout(timeout); ops.delete(controller) }
    }
    const attachmentAbort = () => controller.abort()
    const attachmentSignal = owner.signal
    attachmentSignal.addEventListener('abort', attachmentAbort, { once: true })
    try {
      const cap = windowsNativeCapability()
      if (!cap) throw new UnsupportedHost()
      return await runWindowsNative(cap, provider, kind, owner, signal, fn,
        typeof target === 'object' ? target.privateFolders : undefined,
        typeof target === 'object' ? target.cwd : owner.workspaceRoot,
        login ? () => { login.quarantined = true } : undefined)
    }
    finally { clearTimeout(timeout); attachmentSignal.removeEventListener('abort', attachmentAbort); ops.delete(controller) }
  }
  const release = nativeRuntimeAdmission.enterProcess(provider)
  if (!release) throw new Error('Native runtime update in progress')
  let host: ReturnType<typeof startNative>
  const turn = typeof target === 'object'
  try {
    host = turn ? startProductionTurn(provider, target.cwd, target.privateFolders)
      : target === 'interactive' ? startNative(provider) : startConfinedSetup(provider, target === 'muse-login' ? target : undefined)
  }
  catch (error) { release(); throw error }
  let childClosed = false
  const closed = new Promise<void>(resolve => host.child.once('close', () => {
    childClosed = true
    draining.get(provider)?.delete(host.child)
    resolve()
  }))
  retainUntilDrain(closed.then(() => true), release)
  login?.drains.push(closed)
  const rpc = new NativeTransport(childProtocolConnection(host.child), host.cwd)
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
      await probeManagedProtocol(startManagedProbe(provider, executable), adapters[provider], deadline, retire)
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

async function readAccount(provider: NativeProvider, owner: string, remoteLogin: boolean, authority?: NativeWorkspaceAuthority): Promise<NativeStatus> {
  const windows = process.platform === 'win32'
  const cached = verified.get(provider)
  if (!windows && owner === 'connection-list' && cached && cached.until > Date.now()) return cached.status
  if (logins.has(provider) || draining.get(provider)?.size ||
    [...(active.get(provider) ?? [])].some(op => op.signal.aborted)) return { state: 'error' }
  const controller = new AbortController()
  const limit = setTimeout(() => controller.abort(), 30_000)
  try {
    const status = await run(provider, controller, 'confined', rpc => nativeProviderStatus(provider, rpc), undefined, false, authority)
    if (controller.signal.aborted) return { state: 'cancelled' }
    // Keep Windows account status on its authorized attachment. An observation
    // here must not revoke another workspace or populate a provider-wide cache.
    if (windows) return status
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
  catch (error) { if (!windows) verified.delete(provider); return failure(error) }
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
  results.set(login.id, { owner: login.owner, until: now + loginResultLifetime, status,
    ...login.authorityIdentity, authority: login.authority, windowsDirect: !!login.authority?.windowsDirect })
}

async function runLogin(provider: NativeProvider, login: Login, mode: NonNullable<NativeSetupOptions['loginMode']>) {
  const { controller } = login
  const adapter = adapters[provider]
  const liveLogin = () => {
    if (controller.signal.aborted) return false
    const authority = login.authority, identity = login.authorityIdentity
    if (!authority) return true
    return !!identity && authority.workspaceId === identity.workspaceId && authority.workspaceRoot === identity.workspaceRoot &&
      authority.attachmentId === identity.attachmentId && authority.policyGeneration === identity.policyGeneration &&
      authority.signal === identity.signal && !identity.signal.aborted && authority.isCurrent() &&
      authority.windowsDirect?.approvalIdentity === identity.approvalIdentity && authority.windowsDirect?.signal === identity.grantSignal &&
      (!authority.windowsDirect || !!windowsDirectVendorGrant(authority, provider, 'login'))
  }
  const show = (status: NativeStatus) => {
    if (liveLogin()) login.status = status
  }
  let status: NativeStatus
  try {
    // Verify the account in confinement before offering to replace a shared login.
    status = await run(provider, controller, 'confined', rpc => adapter.status(rpc), login)
    if (status.state === 'signed-out' || status.state === 'expired') {
      await Promise.all(login.drains)
      status = mode === 'remote-antigravity' ? await remoteAntigravityLogin(login) :
        await run(provider, controller, mode === 'interactive' ? 'interactive' : 'muse-login',
          rpc => adapter.login(rpc, show, controller.signal), login, provider === 'muse')
      if (mode !== 'remote-antigravity' && status.state === 'connected') {
        await Promise.all(login.drains)
        status = await run(provider, controller, 'confined', rpc => adapter.status(rpc), login)
      }
    }
  } catch (error) { status = failure(error) }
  await Promise.all(login.drains)
  clearTimeout(login.expiry)
  clearInterval(login.watch)
  login.submitCode = undefined
  if (liveLogin()) login.status = status.state === 'pending' ? { state: 'error' } : status
  else if (login.status.state === 'pending') login.status = { state: 'expired' }
  if (logins.get(provider) === login && !login.quarantined) {
    logins.delete(provider)
    retainLoginResult(provider, login)
  }
}

export async function nativeSetup(provider: NativeProvider, action: NativeAccountAction,
  owner: string, options?: NativeSetupOptions, authority?: NativeWorkspaceAuthority,
  lifecycle?: NativeDirectLoginLifecycle): Promise<NativeStatus> {
  if (!Object.hasOwn(adapters, provider) || !owner) return { state: 'error' }
  const windows = process.platform === 'win32'
  if (windows) {
    if (!permitsWindowsVendor(authority, provider, action === 'status' ? 'status' : 'login')) return { state: 'unsupported' }
  } else if (!supportsIsolation()) return { state: 'unsupported' }
  const mode = options?.loginMode
  const remoteLogin = !windows && provider === 'antigravity' && mode === 'remote-antigravity' && supportsRemoteAntigravityLogin()
  if (action === 'status') return readAccount(provider, owner, remoteLogin, authority)

  const login = logins.get(provider)
  if (action === 'login') {
    if (!mode || !(remoteLogin || (provider === 'antigravity' && mode === 'interactive') ||
      (provider === 'muse' && mode === 'device'))) return { state: 'unsupported' }
    if (login || active.get(provider)?.size || draining.get(provider)?.size) return { state: 'error' }
    const accepted = lifecycle?.onWindowsNativeLoginAccepted ?? lifecycle?.onWindowsDirectLoginAccepted
    if (windows && typeof accepted !== 'function') return { state: 'unsupported' }
    verified.delete(provider)
    const current: Login = {
      id: randomUUID(), owner, windowsLogin: windows,
      controller: new AbortController(), drains: [], authority: windows ? authority : undefined,
      authorityIdentity: windows && authority ? Object.freeze({ workspaceId: authority.workspaceId,
        workspaceRoot: authority.workspaceRoot, attachmentId: authority.attachmentId, policyGeneration: authority.policyGeneration, signal: authority.signal,
        approvalIdentity: authority.windowsDirect?.approvalIdentity, grantSignal: authority.windowsDirect?.signal }) : undefined,
      status: { state: 'pending', remoteLogin: remoteLogin ? 'authorization-code' : undefined },
    }
    logins.set(provider, current)
    if (current.windowsLogin) {
      try { accepted!(provider) }
      catch { logins.delete(provider); return { state: 'error' } }
    }
    if (windows && authority) {
      current.watch = setInterval(() => {
        const identity = current.authorityIdentity!
        let valid = false
        try { valid = !(identity.signal.aborted || !authority.isCurrent() || authority.signal !== identity.signal ||
            authority.windowsDirect?.approvalIdentity !== identity.approvalIdentity ||
            authority.windowsDirect?.signal !== identity.grantSignal ||
            (authority.windowsDirect && !windowsDirectVendorGrant(authority, provider, 'login'))) } catch { /* Refuse malformed authority. */ }
        if (!valid) stopLogin(current, 'expired')
      }, 100)
      current.watch.unref()
    }
    current.expiry = setTimeout(() => stopLogin(current, 'expired'), 600_000)
    current.expiry.unref()
    void runLogin(provider, current, mode)
    return { ...current.status, loginId: current.id }
  }

  const loginId = options?.loginId
  if (!login || login.id !== loginId || login.owner !== owner || (windows &&
      (!authority || !login.authority || !login.authorityIdentity || login.authorityIdentity.signal.aborted || !login.authority.isCurrent() ||
       !!authority.windowsDirect !== !!login.authority.windowsDirect ||
       authority.signal !== login.authorityIdentity.signal ||
       authority.windowsDirect?.signal !== login.authorityIdentity.grantSignal ||
       authority.windowsDirect?.approvalIdentity !== login.authorityIdentity.approvalIdentity ||
       login.authority.windowsDirect?.approvalIdentity !== login.authorityIdentity.approvalIdentity ||
       (login.authority.windowsDirect && !windowsDirectVendorGrant(login.authority, provider, 'login')) ||
       login.authorityIdentity.workspaceId !== authority.workspaceId || login.authorityIdentity.workspaceRoot !== authority.workspaceRoot ||
       login.authorityIdentity.attachmentId !== authority.attachmentId || login.authorityIdentity.policyGeneration !== authority.policyGeneration ||
       login.authority.workspaceId !== login.authorityIdentity.workspaceId || login.authority.workspaceRoot !== login.authorityIdentity.workspaceRoot ||
       login.authority.attachmentId !== login.authorityIdentity.attachmentId || login.authority.policyGeneration !== login.authorityIdentity.policyGeneration ||
       login.authority.signal !== login.authorityIdentity.signal))) {
    if (action === 'poll' && loginId) {
      const result = loginResults.get(provider)?.get(loginId)
      if (result?.owner === owner && result.until > Date.now() && (!windows ||
          (!!authority && result.workspaceId === authority.workspaceId && result.workspaceRoot === authority.workspaceRoot &&
            result.attachmentId === authority.attachmentId && result.signal === authority.signal && !result.signal?.aborted &&
            result.policyGeneration === authority.policyGeneration && result.windowsDirect === !!authority.windowsDirect &&
            result.approvalIdentity === authority.windowsDirect?.approvalIdentity && result.grantSignal === authority.windowsDirect?.signal &&
            result.authority?.isCurrent() && (!result.windowsDirect || !!windowsDirectVendorGrant(result.authority, provider, 'login'))))) return result.status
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
  const windows = process.platform === 'win32'
  const direct = windows ? windowsDirectVendorGrant(turn.authority, provider, 'turn') : undefined
  const permitted = windows ? permitsWindowsVendor(turn.authority, provider, 'turn') : supportsProductionIsolation()
  if (permitted && direct && turn.sessionId && !turn.sessionId.startsWith('windows-direct:')) {
    throw new WindowsVendorResumeUnavailable()
  }
  if (!permitted || !Object.hasOwn(adapters, provider) || turn.permissionMode !== 'allow-all' ||
    !turn.cwd || (windows && turn.sessionId && !direct) ||
    logins.has(provider) || draining.get(provider)?.size ||
    [...(active.get(provider) ?? [])].some(op => op.signal.aborted)) throw new Error('Native agent turn unavailable')
  const controller = new AbortController()
  const turnAuthority = turn.authority
  const authoritySnapshot = turnAuthority && { workspaceId: turnAuthority.workspaceId, workspaceRoot: turnAuthority.workspaceRoot,
    attachmentId: turnAuthority.attachmentId, policyGeneration: turnAuthority.policyGeneration, signal: turnAuthority.signal }
  const live = () => !controller.signal.aborted && (!windows || (!!turnAuthority && !!authoritySnapshot &&
    turnAuthority.workspaceId === authoritySnapshot.workspaceId && turnAuthority.workspaceRoot === authoritySnapshot.workspaceRoot &&
    turnAuthority.attachmentId === authoritySnapshot.attachmentId && turnAuthority.policyGeneration === authoritySnapshot.policyGeneration &&
    turnAuthority.signal === authoritySnapshot.signal && !authoritySnapshot.signal.aborted && turnAuthority.isCurrent() &&
    (!direct || windowsDirectVendorGrant(turnAuthority, provider, 'turn') === direct)))
  const abort = () => controller.abort()
  turn.signal.throwIfAborted()
  turn.signal.addEventListener('abort', abort, { once: true })
  try {
    const ownedTurn: NativeTurn = {
      ...turn, signal: controller.signal,
      approve: windows ? (tool, input) => guardedNativeApproval(live, () => turn.approve(tool, input)) : turn.approve,
      onEvent: event => { if (live()) turn.onEvent(event) },
      onSession: id => { if (live()) turn.onSession(id) },
    }
    await run(provider, controller, ownedTurn, (rpc, directTurn, privateMuseHome) => {
      const admitted = directTurn ?? { ...ownedTurn, cwd: windows ? rpc.cwd : turn.cwd }
      return provider === 'muse' && privateMuseHome ? museEphemeralTurn(rpc, admitted, privateMuseHome) : adapters[provider].turn(rpc, admitted)
    }, undefined, false, turn.authority)
  } catch (error) {
    if (error instanceof WindowsVendorResumeUnavailable) throw error
    if (error instanceof MissingRuntime) throw new Error('Install the native agent on the workspace host')
    if (error instanceof UnsupportedHost) throw new Error(direct
      ? 'Windows native provider authority or scope is unavailable.' : 'Cannot isolate this native agent workspace')
    throw new Error(controller.signal.aborted ? 'Native agent cancelled' : 'Native agent failed. Check host setup and sign-in.')
  } finally {
    turn.signal.removeEventListener('abort', abort)
    controller.abort()
  }
}
