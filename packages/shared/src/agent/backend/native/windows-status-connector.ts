import { MAX_STATUS_CONTROL_FRAME_BYTES, StatusControlExchange } from './status-control.ts'
import type { DurableStatusRegistry, DurableStatusRecord } from './status-registry.ts'
import type { NativeProtocolConnection } from './transport.ts'
import type { NativeProvider, NativeWorkspaceAuthority } from './types.ts'
import { sameWindowsNativeBinding, type WindowsNativeBinding, type WindowsNativeLaunchCapability, type WindowsNativeOwnedProcess } from './windows-lifecycle.ts'

/** Expected identities from a verified broker, including the isolated profile path. */
export type WindowsStatusGrant = Readonly<{
  binding: WindowsNativeBinding
  stagedProfilePath: string
}>

/** The native host owns this connection and verifies the peer before exposing any pipes. */
export interface VerifiedWindowsStatusConnection {
  readonly grant: WindowsStatusGrant
  readonly provider: NativeProtocolConnection
  /** Stop local forwarding immediately. The native worker joins forwarding before retiring its job. */
  stopForwarding(): void
  writeControl(bytes: Uint8Array, signal: AbortSignal): Promise<void>
  readControl(signal: AbortSignal): AsyncIterable<Uint8Array>
  /** Opaque evidence that the registry store can verify and consume through the native host. */
  drainEvidence(): unknown
  /** Disconnect must revoke the worker even if the control exchange failed. */
  close(): void
}

/** Supplied by an authenticated installed-host bootstrap after opening its durable registry. */
export interface VerifiedWindowsStatusBroker {
  readonly registry: DurableStatusRegistry
  /** Derive the expected binding for an empty scope. No process starts during authorization. */
  authorizeStatus(provider: NativeProvider, authority: NativeWorkspaceAuthority): WindowsStatusGrant | undefined
  launchStatus(grant: WindowsStatusGrant, signal: AbortSignal): Promise<VerifiedWindowsStatusConnection>
}

/** Adapt the verified bootstrap to the same service owner used by Windows vendor operations. */
export function createVerifiedWindowsStatusCapability(broker: VerifiedWindowsStatusBroker): WindowsNativeLaunchCapability {
  const ticket = Symbol('Windows status grant')
  type TicketedBinding = WindowsNativeBinding & { [ticket]?: () => WindowsStatusGrant | undefined }
  return {
    permits: (provider, kind) => kind === 'status' && (provider === 'muse' || provider === 'antigravity'),
    authorize(provider, kind, authority, privateFolders, requestedCwd) {
      if (kind !== 'status' || requestedCwd !== authority.workspaceRoot || privateFolders.length ||
          authority.signal.aborted || !authority.isCurrent()) return
      const authorized = broker.authorizeStatus(provider, authority)
      if (!authorized) return
      const binding = Object.freeze({ ...authorized.binding })
      const grant = Object.freeze({ binding, stagedProfilePath: authorized.stagedProfilePath })
      let consumed = false
      const offered: TicketedBinding = { ...binding, [ticket]: () => {
        if (consumed) return
        consumed = true
        return grant
      } }
      return Object.freeze(offered)
    },
    async launch(binding: TicketedBinding, authority, signal) {
      signal.throwIfAborted()
      if (authority.signal.aborted || !authority.isCurrent() || binding.workspaceId !== authority.workspaceId ||
          binding.attachmentId !== authority.attachmentId || binding.policyGeneration !== authority.policyGeneration ||
          binding.requestedCwd !== authority.workspaceRoot) throw new Error('Windows status authority expired')
      const grant = binding[ticket]?.()
      if (!grant || !sameWindowsNativeBinding(grant.binding, binding)) throw new Error('Windows status grant refused')
      return launchVerifiedWindowsStatus(broker.registry, grant, signal, (value, launchSignal) => broker.launchStatus(value, launchSignal))
    },
  }
}

/** Read the one terminal control frame without touching vendor stdout. */
async function readRetirementFrame(chunks: AsyncIterable<Uint8Array>, signal: AbortSignal): Promise<string> {
  const bytes = new Uint8Array(MAX_STATUS_CONTROL_FRAME_BYTES)
  let size = 0
  for await (const chunk of chunks) {
    signal.throwIfAborted()
    if (!(chunk instanceof Uint8Array) || !chunk.byteLength || chunk.byteLength > bytes.length - size) {
      throw new Error('Invalid native control bytes')
    }
    bytes.set(chunk, size)
    size += chunk.byteLength
    const newline = chunk.indexOf(10)
    if (newline < 0) continue
    if (newline !== chunk.byteLength - 1) throw new Error('Unexpected native control bytes')
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size))
  }
  throw new Error('Native control disconnected before retirement')
}

/** Connect the status-only native transport to the existing Windows owner contract.
 * The authenticated registry and the verified native launch are prerequisites.
 * No application code may create them from renderer input, PID, or provider output.
 */
export async function launchVerifiedWindowsStatus(
  registry: DurableStatusRegistry, grantInput: WindowsStatusGrant, signal: AbortSignal,
  launch: (grant: WindowsStatusGrant, signal: AbortSignal) => Promise<VerifiedWindowsStatusConnection>,
): Promise<WindowsNativeOwnedProcess> {
  const binding = Object.freeze({ ...grantInput.binding })
  const grant = Object.freeze({ binding, stagedProfilePath: grantInput.stagedProfilePath })
  const isLocalPath = (path: string) => /^(?:\\\\\?\\)?[A-Z]:\\/i.test(path)
  if (binding.kind !== 'status' || !isLocalPath(binding.cwd) || !isLocalPath(grant.stagedProfilePath)) {
    throw new Error('Windows broker requires an admitted empty status scope')
  }
  const control = new StatusControlExchange({
    provider: binding.provider, workspace: binding.cwd, profile: grant.stagedProfilePath,
    attachment: binding.attachmentId, operation: binding.operationId,
  }, binding.hostSessionId)
  const record: DurableStatusRecord = {
    scope: { provider: binding.provider, workspaceId: binding.workspaceId, profileId: binding.profileId },
    launchId: binding.operationId,
  }
  signal.throwIfAborted()
  if (!await registry.reserve(record.scope, record.launchId)) throw new Error('Windows status registry refused launch')
  signal.throwIfAborted()
  const connection = await launch(grant, signal)
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    try { connection.close() } catch { /* Keep the scope held. */ }
  }
  try {
    signal.throwIfAborted()
    if (!sameWindowsNativeBinding(connection.grant.binding, binding) || connection.grant.stagedProfilePath !== grant.stagedProfilePath) {
      throw new Error('Windows status launch returned a different binding')
    }
  } catch (error) {
    close()
    throw error
  }

  let revoked = false
  let forwardingStopped = false
  const revoke = () => {
    if (revoked) return
    revoked = true
    try { connection.stopForwarding(); forwardingStopped = true }
    catch (error) { close(); throw error }
  }
  let retirement: ReturnType<WindowsNativeOwnedProcess['retire']> | undefined
  return {
    binding,
    protocol: connection.provider,
    revoke,
    retire: () => retirement ??= Promise.resolve().then(async () => {
      let kindOfRetirement: 'Drained' | 'Quarantined' = 'Quarantined'
      const deadline = new AbortController()
      const interruption = Promise.withResolvers<never>()
      const timer = setTimeout(() => {
        deadline.abort()
        interruption.reject(new Error('Windows status control timed out'))
      }, 11_000)
      try {
        revoke()
        if (forwardingStopped) {
          const exchange = async () => {
            await connection.writeControl(new TextEncoder().encode(control.revokeFrame()), deadline.signal)
            deadline.signal.throwIfAborted()
            const receipt = control.acceptRetirement(await readRetirementFrame(connection.readControl(deadline.signal), deadline.signal))
            return receipt.kind === 'Drained' && await registry.settle(connection.drainEvidence(), record, deadline.signal)
          }
          if (await Promise.race([exchange(), interruption.promise])) kindOfRetirement = 'Drained'
        }
      } catch { /* Retain the durable reservation after any ambiguous retirement. */ }
      finally {
        clearTimeout(timer)
        deadline.abort()
        close()
      }
      return { ...binding, kindOfRetirement }
    }),
  }
}
