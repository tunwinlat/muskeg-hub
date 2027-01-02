import { dispatchOwnedStatus, StatusReservations, type OwnedStatusReceipt, type StatusBinding, type StatusScope } from './owned-status.ts'

export type UnresolvedStatusOperation = Readonly<{
  scope: StatusScope
  workspaceId: string
  launchId: string
}>

// Implemented only by the future authenticated host: a complete atomic
// snapshot from its protected registry, not renderer data or a boolean claim.
// Inspect must call native InspectPreparedScope on the exact receipt key.
export interface TrustedStatusRecoveryHost {
  readVerifiedSnapshot(signal: AbortSignal): Promise<readonly UnresolvedStatusOperation[]>
  inspect(workspaceId: string, launchId: string, signal: AbortSignal): Promise<'Active' | 'Quarantined' | 'Unknown'>
}

const LIMIT = 256
const validStable = (value: unknown): value is string => typeof value === 'string' && value.length > 0 &&
  value.length <= 512 && !/[\x00-\x1f\x7f]/.test(value)
const scopeKey = (scope: StatusScope) => JSON.stringify([scope.provider, scope.workspaceId, scope.profileId])

/** Startup-only fence. Nothing in a receipt inspection establishes drain.
 * Host singleton/registry locking and authenticated snapshot construction are
 * prerequisites; this class does not supply either. */
export class StatusRecoveryGate {
  private state: 'closed' | 'recovering' | 'ready' | 'failed' = 'closed'
  private held = new Set<string>()
  private readonly reservations = new StatusReservations()

  async recover(host: TrustedStatusRecoveryHost): Promise<boolean> {
    if (this.state !== 'closed') return false
    this.state = 'recovering'
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const scan = async () => {
        const records = await host.readVerifiedSnapshot(controller.signal)
        if (!Array.isArray(records) || records.length > LIMIT) throw new Error('Invalid registry snapshot')
        const held = new Set<string>(), operations = new Set<string>()
        const checked: Array<{ scope: StatusScope; workspaceId: string; launchId: string }> = []
        for (const record of records) {
          if (!record?.scope) throw new Error('Invalid registry record')
          const scope = { ...record.scope }, workspaceId = record.workspaceId, launchId = record.launchId
          if ((scope.provider !== 'muse' && scope.provider !== 'antigravity') ||
              !validStable(scope.workspaceId) || !validStable(scope.profileId) ||
              typeof workspaceId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(workspaceId) || workspaceId !== scope.workspaceId ||
              typeof launchId !== 'string' || !/^[0-9a-f]{32}$/.test(launchId) || operations.has(launchId)) throw new Error('Invalid registry record')
          operations.add(launchId)
          checked.push({ scope, workspaceId, launchId })
        }
        for (const { scope, workspaceId, launchId } of checked) {
          controller.signal.throwIfAborted()
          const status = await host.inspect(workspaceId, launchId, controller.signal)
          controller.signal.throwIfAborted()
          if (status !== 'Active' && status !== 'Quarantined' && status !== 'Unknown') throw new Error('Invalid inspection')
          held.add(scopeKey(scope))
        }
        return held
      }
      const held = await Promise.race([scan(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error('Recovery timed out')) }, 20_000)
      })])
      this.held = held
      this.state = 'ready'
      return true
    } catch {
      controller.abort()
      this.state = 'failed'
      return false
    } finally { clearTimeout(timer) }
  }

  reserve(scope: StatusScope, binding: StatusBinding, isCurrent: (scope: StatusScope, binding: StatusBinding) => boolean) {
    if (this.state !== 'ready' || this.held.has(scopeKey(scope))) return undefined
    return this.reservations.reserve(scope, binding, isCurrent)
  }

  dispatch(receipt: OwnedStatusReceipt, reservation: NonNullable<ReturnType<StatusReservations['reserve']>>,
    isCurrent: (scope: StatusScope, binding: StatusBinding) => boolean, signal: AbortSignal, release: () => void) {
    return dispatchOwnedStatus(receipt, this.reservations, reservation, isCurrent, signal, release)
  }
}
