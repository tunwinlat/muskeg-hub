import { nativeRuntimeAdmission } from './managed-runtime-lock.ts'
import { NativeTransport, type NativeProtocolConnection } from './transport.ts'
import type { NativeProvider, NativeRpc, NativeWorkspaceAuthority } from './types.ts'

export type WindowsNativeKind = 'status' | 'login' | 'turn'
export type WindowsNativeBinding = Readonly<{
  provider: NativeProvider; kind: WindowsNativeKind; workspaceId: string; attachmentId: string
  profileId: string; operationId: string; hostSessionId: string; requestedCwd: string; policyGeneration: string; cwd: string
}>
export interface WindowsNativeOwnedProcess {
  readonly binding: WindowsNativeBinding
  readonly protocol: NativeProtocolConnection
  revoke(): void
  retire(): Promise<Readonly<WindowsNativeBinding & { kindOfRetirement: 'Drained' | 'Quarantined' }>>
}
// Production must bind this interface to an independently verified broker;
// TypeScript types do not authenticate it. The issuer must establish scoped
// workspace/profile/credential access and enforce all protected paths,
// including the supplied live private folders, before issuing a grant.
// The broker owns unresolved launches, including when the caller stops waiting.
export interface WindowsNativeLaunchCapability {
  permits(provider: NativeProvider, kind: WindowsNativeKind): boolean
  // Expected binding is issued by the independently verified host session.
  // Authorization must not launch a process; launch is admission-fenced below.
  authorize(provider: NativeProvider, kind: WindowsNativeKind, authority: NativeWorkspaceAuthority,
    privateFolders: readonly string[], requestedCwd: string): WindowsNativeBinding | undefined
  /** The signal cancels the launch phase. After handoff the owner controls retirement. */
  launch(grant: WindowsNativeBinding, authority: NativeWorkspaceAuthority, signal: AbortSignal): Promise<WindowsNativeOwnedProcess>
}
const fields = ['provider', 'kind', 'workspaceId', 'attachmentId', 'profileId', 'operationId', 'hostSessionId', 'requestedCwd', 'policyGeneration', 'cwd'] as const
export function sameWindowsNativeBinding(a: WindowsNativeBinding, b: WindowsNativeBinding): boolean {
  return fields.every(field => a[field] === b[field])
}
const valid = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 2048 && !/[\x00-\x1f\x7f]/.test(value)
// Conservative in-process re-entry fence. The trusted broker must additionally
// enforce durable stable-profile fencing across restart before launch.
const held = new Set<string>()

export async function guardedNativeApproval(live: () => boolean, approve: () => Promise<boolean>): Promise<boolean> {
  if (!live()) return false
  const result = await approve()
  return result && live()
}

/** Internal lifecycle. No capability is constructed from paths or protocol data. */
export async function runWindowsNative<T>(capability: WindowsNativeLaunchCapability, provider: NativeProvider,
  kind: WindowsNativeKind, authority: NativeWorkspaceAuthority, signal: AbortSignal,
  action: (rpc: NativeRpc) => Promise<T>, privateFolders: readonly string[] = [], requestedCwd = authority.workspaceRoot,
  onQuarantine?: () => void): Promise<T> {
  if (!capability.permits(provider, kind) || !authority.workspaceId || !authority.workspaceRoot || !authority.attachmentId ||
      authority.signal.aborted || signal.aborted || !authority.isCurrent()) throw new Error('Native capability unavailable')
  const authorityRoot = authority.workspaceRoot, attachmentSignal = authority.signal, policyGeneration = authority.policyGeneration
  const denied = Object.freeze([...privateFolders])
  if (denied.length > 256 || denied.some(folder => !valid(folder))) throw new Error('Native protected scope refused')
  if (!valid(requestedCwd) || !valid(policyGeneration)) throw new Error('Native scope refused')
  const grantValue = capability.authorize(provider, kind, authority, denied, requestedCwd)
  if (!grantValue) throw new Error('Native grant unavailable')
  const grant = Object.freeze({ ...grantValue })
  if (grant.provider !== provider || grant.kind !== kind || grant.workspaceId !== authority.workspaceId ||
      grant.attachmentId !== authority.attachmentId || grant.requestedCwd !== requestedCwd || grant.policyGeneration !== policyGeneration ||
      authority.policyGeneration !== policyGeneration || authority.workspaceRoot !== authorityRoot ||
      authority.signal !== attachmentSignal || signal.aborted || attachmentSignal.aborted || !authority.isCurrent() ||
      !fields.every(field => valid(grant[field]))) throw new Error('Native grant refused')
  const authorityCurrent = () => !attachmentSignal.aborted && authority.signal === attachmentSignal &&
    authority.workspaceId === grant.workspaceId && authority.attachmentId === grant.attachmentId &&
    authority.workspaceRoot === authorityRoot && authority.policyGeneration === policyGeneration && authority.isCurrent()
  const current = () => !signal.aborted && authorityCurrent()
  const key = JSON.stringify([provider, authority.workspaceId])
  if (held.has(key)) throw new Error('Native scope unavailable')
  held.add(key)
  const release = nativeRuntimeAdmission.enterProcess(provider)
  if (!release) { held.delete(key); throw new Error('Native runtime update in progress') }
  let process: WindowsNativeOwnedProcess
  const launchAbort = new AbortController()
  const launchSignal = AbortSignal.any([signal, attachmentSignal, launchAbort.signal])
  const launchDeadline = setTimeout(() => launchAbort.abort(), 12_000)
  const launchWatch = setInterval(() => { try { if (!authorityCurrent()) launchAbort.abort() } catch { launchAbort.abort() } }, 100)
  launchWatch.unref?.()
  const interrupted = Promise.withResolvers<never>()
  const cancelLaunch = () => interrupted.reject(new Error('Native launch interrupted'))
  launchSignal.addEventListener('abort', cancelLaunch, { once: true })
  if (launchSignal.aborted) cancelLaunch()
  let launchIssued = false
  const launch = Promise.resolve().then(() => {
    launchSignal.throwIfAborted()
    if (!current()) throw new Error('Native authority expired')
    launchIssued = true
    return capability.launch(grant, authority, launchSignal)
  })
  try {
    process = await Promise.race([launch, interrupted.promise])
  } catch {
    if (!launchIssued) {
      release()
      held.delete(key)
      throw new Error('Native launch refused')
    }
    // A response can arrive after cancellation. Retire it without taking any
    // protocol authority. The uncertain reservation stays fenced.
    onQuarantine?.()
    void launch.then(async late => {
      try { late.revoke() } finally { await late.retire() }
    }).catch(() => {})
    throw new Error('Native launch outcome quarantined')
  } finally {
    launchSignal.removeEventListener('abort', cancelLaunch)
    clearTimeout(launchDeadline)
    clearInterval(launchWatch)
  }
  let rpc: NativeTransport | undefined
  let bound = false
  let revoked = false, revokedOk = false
  const revoke = () => {
    if (revoked) return
    revoked = true
    rpc?.close()
    try { process.revoke(); revokedOk = true } catch { /* retain admission */ }
  }
  let rejectAbort!: (error: Error) => void
  const aborted = new Promise<never>((_, reject) => { rejectAbort = reject })
  void aborted.catch(() => {})
  let grace: Promise<void> | undefined, graceTimer: ReturnType<typeof setTimeout> | undefined, finishGrace: (() => void) | undefined
  const cancel = () => {
    if (grace) return
    const delay = kind === 'turn' ? 250 : kind === 'login' ? 2500 : 0
    grace = new Promise(resolve => { finishGrace = resolve; if (delay) graceTimer = setTimeout(() => { revoke(); resolve() }, delay); else { revoke(); resolve() } })
    rejectAbort(new Error('Native operation cancelled'))
  }
  signal.addEventListener('abort', cancel, { once: true })
  const authorityLost = () => { clearTimeout(graceTimer); revoke(); finishGrace?.(); rejectAbort(new Error('Native authority expired')) }
  attachmentSignal.addEventListener('abort', authorityLost, { once: true })
  const checkAuthority = setInterval(() => { try { if (!authorityCurrent()) authorityLost() } catch { authorityLost() } }, 100)
  checkAuthority.unref?.()
  let result: T
  let drained = false
  try {
    const binding = Object.freeze({ ...process.binding })
    if (!sameWindowsNativeBinding(binding, grant)) throw new Error('Native binding refused')
    bound = true
    if (!current()) throw new Error('Native authority expired')
    rpc = new NativeTransport(process.protocol, binding.cwd)
    result = await Promise.race([action(rpc), aborted, rpc.closed.then(reason => { throw reason })])
    if (!current()) throw new Error('Native authority expired')
  } finally {
    if (grace) await grace
    revoke()
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      const proof = await Promise.race([process.retire(), new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Native retirement timed out')), 12_000)
      })])
      if (bound && revokedOk && proof.kindOfRetirement === 'Drained' && sameWindowsNativeBinding(grant, proof)) { release(); held.delete(key); drained = true }
    } catch { /* retain admission on uncertain retirement */ }
    finally { clearInterval(checkAuthority); clearTimeout(graceTimer); clearTimeout(timeout); signal.removeEventListener('abort', cancel); attachmentSignal.removeEventListener('abort', authorityLost) }
    if (!drained) { onQuarantine?.(); throw new Error('Native operation quarantined') }
  }
  if (!current()) throw new Error('Native authority expired')
  return result
}
