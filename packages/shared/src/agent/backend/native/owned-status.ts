import { antigravity } from './antigravity.ts'
import { muse } from './muse.ts'
import { NativeTransport, type NativeProtocolConnection } from './transport.ts'
import type { NativeProvider, NativeRpc, NativeStatus } from './types.ts'
import { sameStatusBinding } from './status-control.ts'

export function nativeProviderStatus(provider: NativeProvider, rpc: NativeRpc): Promise<NativeStatus> {
  return (provider === 'muse' ? muse : antigravity).status(rpc)
}

// Internal host contract only. These TypeScript shapes do not authenticate a
// receipt: the future trusted launcher must bind the control channel and own
// construction. Protocol bytes and renderer inputs are never retirement authority.
export type StatusBinding = Readonly<{
  provider: NativeProvider
  workspace: string
  profile: string
  attachment: string
  operation: string
}>
export type StatusRetirement = Readonly<StatusBinding & { kind: 'Drained' | 'Quarantined' }>
// Stable opaque identities come from trusted host authorization, never from
// renderer paths or the single-use physical scope directory.
export type StatusScope = Readonly<{ provider: NativeProvider; workspaceId: string; profileId: string }>
export interface OwnedStatusReceipt {
  readonly binding: StatusBinding
  readonly cwd: string
  readonly protocol: NativeProtocolConnection
  // This control channel is independent of vendor stdio and bound by the host.
  revoke(): void
  retire(): Promise<StatusRetirement>
}

type Reservation = Readonly<{ binding: StatusBinding; scope: StatusScope }>
const claimReservation = Symbol('claim status reservation')
const completeReservation = Symbol('complete status reservation')
export class StatusReservations {
  private readonly entries = new Map<string, Reservation>()
  private readonly claimed = new WeakSet<Reservation>()
  private key(scope: StatusScope): string {
    return JSON.stringify([scope.provider, scope.workspaceId, scope.profileId])
  }
  // The trusted host reserves before launch, using canonical workspace and
  // profile identities it has already authorized. No recovery is implied.
  reserve(scope: StatusScope, binding: StatusBinding, isCurrent: (scope: StatusScope, binding: StatusBinding) => boolean): Reservation | undefined {
    const snapshot = Object.freeze({ ...binding })
    const stable = Object.freeze({ provider: scope.provider, workspaceId: scope.workspaceId, profileId: scope.profileId })
    const validId = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\x00-\x1f\x7f]/.test(value)
    if (!snapshot.workspace || !snapshot.profile || !snapshot.attachment || !snapshot.operation ||
        (snapshot.provider !== 'muse' && snapshot.provider !== 'antigravity') || stable.provider !== snapshot.provider ||
        !validId(stable.workspaceId) || !validId(stable.profileId) || !isCurrent(stable, snapshot)) return
    const key = this.key(stable)
    if (this.entries.has(key)) return
    const reservation = Object.freeze({ binding: snapshot, scope: stable })
    this.entries.set(key, reservation)
    return reservation
  }
  [claimReservation](reservation: Reservation): boolean {
    if (this.entries.get(this.key(reservation.scope)) !== reservation || this.claimed.has(reservation)) return false
    this.claimed.add(reservation)
    return true
  }
  [completeReservation](reservation: Reservation): void {
    if (this.entries.get(this.key(reservation.scope)) === reservation && this.claimed.has(reservation))
      this.entries.delete(this.key(reservation.scope))
  }
}

// Separate from Linux admission. Process restart does not recover quarantines;
// the future broker must durably inspect outstanding scopes before routing.
export const windowsStatusReservations = new StatusReservations()
export class StatusQuarantinedError extends Error {
  constructor() { super('Native status operation quarantined'); this.name = 'StatusQuarantinedError' }
}

/** Host-only status dispatch. The caller has already authorized and admitted
 * the operation and holds its runtime lease; no platform gate is changed here. */
export async function dispatchOwnedStatus(receipt: OwnedStatusReceipt, reservations: StatusReservations, reservation: Reservation,
  isCurrent: (scope: StatusScope, binding: StatusBinding) => boolean, signal: AbortSignal, release: () => void): Promise<NativeStatus> {
  // Snapshot fields to avoid authorizing a later mutation of either input.
  const binding = Object.freeze({ ...receipt.binding })
  const required = reservation.binding
  if (!reservations[claimReservation](reservation)) throw new Error('Native status reservation unavailable')
  const rpc = new NativeTransport(receipt.protocol, receipt.cwd)
  let revoked = false
  let revokeSucceeded = false
  const revoke = () => {
    if (revoked) return
    revoked = true
    rpc.close()
    try { receipt.revoke(); revokeSucceeded = true } catch { /* Lease remains quarantined. */ }
  }
  let abort!: () => void
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => { revoke(); reject(new Error('Native status cancelled')) }
  })
  // Admission can fail before Promise.race attaches a handler.
  void cancelled.catch(() => {})
  signal.addEventListener('abort', abort, { once: true })
  let outcome: NativeStatus
  let drained = false
  try {
    if (!sameStatusBinding(binding, required) || !isCurrent(reservation.scope, binding) || signal.aborted) throw new Error('Native status admission refused')
    if (binding.provider !== 'muse' && binding.provider !== 'antigravity') throw new Error('Native status admission refused')
    outcome = await Promise.race([nativeProviderStatus(binding.provider, rpc), cancelled, rpc.closed.then(reason => { throw reason })])
    if (signal.aborted || revoked || !isCurrent(reservation.scope, binding)) throw new Error('Native status authority expired')
  } finally {
    revoke()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const proof = await Promise.race([receipt.retire(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Native retirement timed out')), 12_000)
      })])
      if (revokeSucceeded && proof.kind === 'Drained' && sameStatusBinding(binding, proof) && sameStatusBinding(binding, required)) {
        release()
        drained = true
        reservations[completeReservation](reservation)
      }
    } catch { /* Keep the lease when retirement is unavailable. */ }
    finally { clearTimeout(timer); signal.removeEventListener('abort', abort) }
    if (!drained) throw new StatusQuarantinedError()
  }
  if (signal.aborted || !isCurrent(reservation.scope, binding)) throw new Error('Native status authority expired')
  return outcome
}
