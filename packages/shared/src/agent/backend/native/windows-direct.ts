import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmdirSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { currentProtectedReadPaths } from '../../core/current-protected-paths.ts'
import { isProtectedReadPath } from '../../core/protected-paths.ts'
import type { PreparedWindowsDirectRuntime, WindowsDirectRuntimeGrant } from '../windows-direct/runtime.ts'
import { isWindowsDirectApprovalIdentityCurrent, windowsDosPath } from '../windows-direct/trust.ts'
import { nativeRuntimeAdmission } from './managed-runtime-lock.ts'
import { UnsupportedHost, retire } from './process.ts'
import { childProtocolConnection, NativeTransport } from './transport.ts'
import type { NativeProvider, NativeRpc, NativeTurn, NativeWorkspaceAuthority } from './types.ts'

type DirectKind = 'status' | 'login' | 'turn'

export function windowsDirectVendorGrant(authority: NativeWorkspaceAuthority | undefined, provider: NativeProvider, kind: DirectKind) {
  try {
    const grant = authority?.windowsDirect
    if (!grant || !authority || authority.signal.aborted || grant.signal.aborted ||
        !authority.isCurrent() || !grant.isCurrent() || !isWindowsDirectApprovalIdentityCurrent(provider, grant.approvalIdentity) || grant.provider !== provider || grant.operation !== kind ||
        grant.workspaceId !== authority.workspaceId || grant.workspaceRoot !== authority.workspaceRoot ||
        grant.attachmentId !== authority.attachmentId || grant.policyGeneration !== authority.policyGeneration) return
    if (grant.privacy === 'public') return grant
    if (grant.privacy === 'standard-private' && kind === 'turn' &&
        typeof grant.claimStandardFirstStart === 'function') return grant
  } catch { /* Refuse a revoked or malformed host capability. */ }
}

type Session = {
  owner: string
  context: string
  id: string
  reference: string
}
const sessions = new Map<string, Session>()
const running = new Set<NativeProvider>()
const sessionLimit = 1024

export class WindowsVendorResumeUnavailable extends Error {
  constructor() { super('This Windows provider session cannot be resumed. Start a new session.') }
}

function sessionOwner(grant: WindowsDirectRuntimeGrant) {
  return JSON.stringify([grant.provider, grant.workspaceId, grant.sessionId])
}

function safeApprovalPath(input: Record<string, unknown>, cwd: string, privateFolders?: readonly string[]) {
  const value = input.path
  if (typeof value !== 'string' || !value || isAbsolute(value)) return false
  try {
    const requested = resolve(cwd, value)
    const path = windowsDosPath(realpathSync(requested))
    const displacement = relative(cwd, path)
    const entry = statSync(path)
    return path === requested && !!displacement && displacement !== '..' && !displacement.startsWith('..' + sep) &&
      !isAbsolute(displacement) && entry.isFile() && entry.nlink === 1 &&
      !isProtectedReadPath(path, [...currentProtectedReadPaths(), ...(privateFolders ?? [])])
  } catch { return false }
}

/** Stored Hub IDs are opaque references. Only an association issued by this live host can resume. */
function bindTurn(turn: NativeTurn, grant: WindowsDirectRuntimeGrant, cwd: string, identity: string): NativeTurn {
  const key = sessionOwner(grant)
  const previous = sessions.get(key)
  const context = JSON.stringify([grant.workspaceRoot, grant.attachmentId, grant.policyGeneration, cwd, identity])
  const scoped: NativeTurn = { ...turn, cwd, approve: async (tool, input) =>
    safeApprovalPath(input, cwd, turn.privateFolders) && await turn.approve(tool, input) &&
    safeApprovalPath(input, cwd, turn.privateFolders) }
  if (grant.privacy === 'standard-private') {
    if (turn.sessionId || previous) throw new WindowsVendorResumeUnavailable()
    return { ...scoped, requireConfirmedModel: grant.provider === 'antigravity', onSession: providerSessionCallback(grant, turn) }
  }
  if (turn.sessionId ? previous?.reference !== turn.sessionId || previous.context !== context : previous !== undefined) {
    throw new WindowsVendorResumeUnavailable()
  }
  if (!previous && sessions.size >= sessionLimit) throw new UnsupportedHost()
  return {
    ...scoped,
    sessionId: previous?.id,
    onSession: id => {
      if (!id || id.length > 1024 || /[\x00-\x1f\x7f]/.test(id)) throw new UnsupportedHost()
      if (previous) {
        if (previous.id !== id) throw new UnsupportedHost()
        turn.onSession(previous.reference)
        return
      }
      if ([...sessions.values()].some(entry => entry.owner === grant.provider && entry.id === id)) {
        throw new UnsupportedHost()
      }
      const reference = 'windows-direct:' + randomUUID()
      sessions.set(key, { owner: grant.provider, context, reference, id })
      turn.onSession(reference)
    },
  }
}

// Muse retains its opaque first-turn marker; Antigravity's vendor ID is never persisted.
function providerSessionCallback(grant: WindowsDirectRuntimeGrant, turn: NativeTurn) {
  if (grant.provider === 'muse') return () => turn.onSession('windows-ephemeral:' + randomUUID())
  return (id: string) => {
    if (!id || id.length > 1024 || /[\x00-\x1f\x7f]/.test(id) ||
        [...sessions.values()].some(entry => entry.owner === grant.provider && entry.id === id)) {
      throw new UnsupportedHost()
    }
  }
}

async function waitForClose(closed: Promise<void>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      closed.then(() => true),
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), ms) }),
    ])
  } finally { clearTimeout(timer) }
}

export async function runWindowsDirectVendor<T>(
  provider: NativeProvider, operation: DirectKind, authority: NativeWorkspaceAuthority,
  controller: AbortController, action: (rpc: NativeRpc, turn?: NativeTurn, privateMuseHome?: string) => Promise<T>,
  turn?: NativeTurn, onOwnedChild?: (closed: Promise<void>) => void,
): Promise<T> {
  const grant = windowsDirectVendorGrant(authority, provider, operation)
  const { signal } = controller
  if (!grant || signal.aborted || (turn && !grant.sessionId) || running.has(provider)) throw new UnsupportedHost()
  const lease = nativeRuntimeAdmission.enterProcess(provider)
  if (!lease) throw new UnsupportedHost()
  running.add(provider)
  const release = () => { running.delete(provider); lease() }
  let deferredRelease = false
  let runtime: PreparedWindowsDirectRuntime | undefined
  let privateData: string | undefined
  const dispose = async () => {
    if (privateData) { try { rmdirSync(privateData) } catch { /* Keep private vendor diagnostics in their own root. */ } }
    await runtime?.dispose()
  }
  const current = () => windowsDirectVendorGrant(authority, provider, operation) === grant
  try {
    const { prepareWindowsDirectRuntime } = await import('../windows-direct/runtime.ts')
    const prepared = runtime = await prepareWindowsDirectRuntime(grant, provider, operation, turn?.cwd, signal)
    signal.throwIfAborted()
    if (!current() || !prepared.isCurrent()) throw new UnsupportedHost()

    const cwd = prepared.cwd
    const bound = turn && bindTurn(turn, grant, cwd, prepared.runtimeIdentity)
    const standard = grant.privacy === 'standard-private'
    const ephemeralMuse = standard && provider === 'muse'
    const temporaryRoot = ephemeralMuse ? prepared.temporaryRoot : undefined
    if (ephemeralMuse && !temporaryRoot) throw new UnsupportedHost()
    if (standard && !await grant.claimStandardFirstStart?.()) throw new WindowsVendorResumeUnavailable()
    signal.throwIfAborted()
    if (!current() || !prepared.isCurrent()) throw new UnsupportedHost()

    if (temporaryRoot) privateData = mkdtempSync(join(temporaryRoot, 'muskeg-muse-private-'))
    const privateMuseHome = privateData && join(privateData, 'muse')
    const program = prepared.command(provider === 'antigravity' ? ['acp'] :
      ephemeralMuse ? ['serve', '--no-session-log'] : ['serve'])
    const env = { ...prepared.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true', MUSE_NO_AUTO_UPDATE: '1',
      ...(privateData ? { XDG_DATA_HOME: privateData } : {}) }
    const child = spawn(program.executable, program.args, {
      cwd, env, shell: false, stdio: 'pipe', windowsHide: true,
    })
    const closed = new Promise<void>(resolve => child.once('close', () => {
      void dispose().catch(() => {}).finally(() => { release(); resolve() })
    }))
    deferredRelease = true
    onOwnedChild?.(closed)
    const rpc = new NativeTransport(childProtocolConnection(child), cwd,
      () => !signal.aborted && current() && prepared.isCurrent(), () => revoke())
    const interruption = Promise.withResolvers<never>()
    // A grant can revoke immediately after the child exists.
    void interruption.promise.catch(() => {})
    let cancelled = false
    let authorityLost = false
    let retirementIssued = false
    const stopChild = () => {
      if (retirementIssued) return
      retirementIssued = true
      try { retire(child) } catch { /* The close listener exclusively owns lease release. */ }
    }
    const cancellation = () => {
      if (cancelled || authorityLost) return
      cancelled = true
      // A cancelled direct grant cannot authorize graceful protocol writes.
      rpc.close()
      interruption.reject(new Error('Native operation cancelled'))
    }
    const revoke = () => {
      if (authorityLost) return
      authorityLost = true
      rpc.close()
      controller.abort()
      stopChild()
      interruption.reject(new Error('Native authority expired'))
    }
    const watch = setInterval(() => {
      if (!current() || (!signal.aborted && !prepared.isCurrent())) revoke()
    }, 100)
    watch.unref()
    signal.addEventListener('abort', cancellation, { once: true })
    authority.signal.addEventListener('abort', revoke, { once: true })
    grant.signal.addEventListener('abort', revoke, { once: true })
    let answer: T
    try {
      if (!current() || (!signal.aborted && !prepared.isCurrent())) revoke()
      if (signal.aborted) cancellation()
      signal.throwIfAborted()
      answer = await Promise.race([action(rpc, bound, privateMuseHome), rpc.closed.then(error => { throw error }), interruption.promise])
    } finally {
      try {
        rpc.close()
        if (!authorityLost) child.stdin.end()
        if (authorityLost || !await waitForClose(closed, signal.aborted ? 500 : 2500)) {
          stopChild()
          // The lease remains held if the launched owner never confirms pipe closure.
          if (!await waitForClose(closed, 2500)) throw new Error('Native process exit was not confirmed')
        }
      } finally {
        clearInterval(watch)
        signal.removeEventListener('abort', cancellation)
        authority.signal.removeEventListener('abort', revoke)
        grant.signal.removeEventListener('abort', revoke)
      }
    }
    signal.throwIfAborted()
    if (!current() || !prepared.isCurrent()) throw new UnsupportedHost()
    return answer
  } finally {
    if (!deferredRelease) {
      try { await dispose() } finally { release() }
    }
  }
}
