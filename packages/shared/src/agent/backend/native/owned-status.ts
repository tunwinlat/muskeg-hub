import { antigravity } from './antigravity.ts'
import { muse } from './muse.ts'
import { NativeTransport, type NativeProtocolConnection } from './transport.ts'
import type { NativeProvider, NativeRpc, NativeStatus } from './types.ts'

export function nativeProviderStatus(provider: NativeProvider, rpc: NativeRpc): Promise<NativeStatus> {
  return (provider === 'muse' ? muse : antigravity).status(rpc)
}

// Internal host contract only. These TypeScript shapes do not authenticate a
// receipt: the future trusted launcher must bind the control channel and own
// construction. Protocol bytes and renderer inputs are never retirement authority.
export type StatusBinding = Readonly<{
  provider: NativeProvider
  workspace: string
  attachment: string
  operation: string
}>
export type StatusRetirement = Readonly<StatusBinding & { kind: 'Drained' | 'Quarantined' }>
export interface OwnedStatusReceipt {
  readonly binding: StatusBinding
  readonly cwd: string
  readonly protocol: NativeProtocolConnection
  // This control channel is independent of vendor stdio and bound by the host.
  revoke(): void
  retire(): Promise<StatusRetirement>
}

function sameBinding(a: StatusBinding, b: StatusBinding): boolean {
  return a.provider === b.provider && a.workspace === b.workspace &&
    a.attachment === b.attachment && a.operation === b.operation
}

/** Host-only status dispatch. The caller has already authorized and admitted
 * the operation and holds its runtime lease; no platform gate is changed here. */
export async function dispatchOwnedStatus(receipt: OwnedStatusReceipt, expected: StatusBinding,
  isCurrent: (binding: StatusBinding) => boolean, signal: AbortSignal, release: () => void): Promise<NativeStatus> {
  // Snapshot fields to avoid authorizing a later mutation of either input.
  const binding = Object.freeze({ ...receipt.binding })
  const required = Object.freeze({ ...expected })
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
  try {
    if (!sameBinding(binding, required) || !isCurrent(binding) || signal.aborted) throw new Error('Native status admission refused')
    if (binding.provider !== 'muse' && binding.provider !== 'antigravity') throw new Error('Native status admission refused')
    outcome = await Promise.race([nativeProviderStatus(binding.provider, rpc), cancelled, rpc.closed.then(reason => { throw reason })])
    if (signal.aborted || revoked || !isCurrent(binding)) throw new Error('Native status authority expired')
  } finally {
    revoke()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const proof = await Promise.race([receipt.retire(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Native retirement timed out')), 12_000)
      })])
      if (revokeSucceeded && proof.kind === 'Drained' && sameBinding(binding, proof)) release()
    } catch { /* Keep the lease when retirement is unavailable. */ }
    finally { clearTimeout(timer); signal.removeEventListener('abort', abort) }
  }
  if (signal.aborted || !isCurrent(binding)) throw new Error('Native status authority expired')
  return outcome
}
