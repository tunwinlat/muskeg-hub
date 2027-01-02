import type { InstallerRequest, LocalInstallerPeer } from './windows-installer-client.ts'
import { WindowsInstallerOperationGrants, type InstallerGrantBinding } from './windows-installer-operation-grants.ts'

type ActivationEnvelope = InstallerRequest & Readonly<{ catalogRevision: string; expectedGeneration: number }>
type TrustedSnapshot = Readonly<{ host: string; binding: InstallerGrantBinding }>

// Bootstrap owns this object and the exact live, authenticated process handle.
// Native transport enforces framing bounds before parsing; this wrapper also
// refuses oversized or unserializable replies. No renderer constructs it.
export interface VerifiedInstallerChannel {
  attest(): boolean
  exchange(request: InstallerRequest | ActivationEnvelope, signal: AbortSignal): Promise<unknown>
  close(): void
}
export interface InstallerPeerAuthority {
  // The ID is a lookup key only. Every returned field comes from host state.
  resolve(operationId: string): TrustedSnapshot | undefined
  // Rechecks the live peer, current attachment, catalog and activation generation.
  current(snapshot: TrustedSnapshot, channel: VerifiedInstallerChannel): boolean
  // Atomically reserve this activation against competing starts. Retain the
  // reservation on every later failure and across channel replacement/restart;
  // only trusted durable reconciliation may release it. No implementation is
  // provided by this unrouted module.
  reserveStart(snapshot: TrustedSnapshot): boolean
  // Covers ordinary status, poll and cancel request ownership.
  requestCurrent(request: InstallerRequest, channel: VerifiedInstallerChannel): boolean
  now(): number
}

const fields = ['operationId', 'workspaceId', 'attachmentGeneration', 'provider', 'action', 'catalogRevision', 'expectedGeneration'] as const
function matches(a: TrustedSnapshot, b: TrustedSnapshot): boolean {
  return a.host === b.host && fields.every(key => a.binding[key] === b.binding[key])
}
function safeReply(value: unknown): unknown {
  const text = JSON.stringify(value)
  if (text === undefined || Buffer.byteLength(text, 'utf8') > 16_384) throw new Error('Installer reply refused')
  return JSON.parse(text)
}
async function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => {})
    throw new Error('Installer request cancelled')
  }
  let cancel: (() => void) | undefined
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => reject(new Error('Installer request cancelled'))
    signal.addEventListener('abort', cancel, { once: true })
  })
  try { return await Promise.race([promise, aborted]) }
  finally { if (cancel) signal.removeEventListener('abort', cancel) }
}
function sameRequest(snapshot: TrustedSnapshot, request: InstallerRequest): boolean {
  const b = snapshot.binding
  return request.protocol === 1 && request.operation === b.operationId && request.host === snapshot.host &&
    request.workspace === b.workspaceId && request.attachment === b.attachmentGeneration &&
    request.provider === b.provider && request.intent === b.action
}
function validRequest(request: InstallerRequest): boolean {
  const keys = ['protocol', 'request', 'operation', 'host', 'workspace', 'attachment', 'provider', 'intent']
  if (!request || typeof request !== 'object' || Reflect.ownKeys(request).length !== keys.length ||
      !keys.every(key => Object.hasOwn(request, key)) || request.protocol !== 1 ||
      !['antigravity', 'muse'].includes(request.provider) ||
      !['status', 'install', 'update', 'operationStatus', 'cancelOperation'].includes(request.intent)) return false
  for (const value of [request.request, request.host, request.workspace, request.attachment]) {
    if (typeof value !== 'string' || value.length < 1 || value.length > 192) return false
  }
  return request.operation === null ? request.intent === 'status' :
    typeof request.operation === 'string' && request.operation.length > 0 && request.operation.length <= 192
}

/** Unrouted capability. Bootstrap alone creates it after bilateral verification. */
export class GrantInstallerPeer implements LocalInstallerPeer {
  #channel: VerifiedInstallerChannel
  #authority: InstallerPeerAuthority
  #closed = false
  #entering = false
  #pending?: TrustedSnapshot
  #snapshots = new Map<string, TrustedSnapshot>()
  #active = new Set<string>()
  #grants: WindowsInstallerOperationGrants

  constructor(channel: VerifiedInstallerChannel, authority: InstallerPeerAuthority) {
    this.#channel = channel
    this.#authority = authority
    this.#grants = new WindowsInstallerOperationGrants({
      resolve: () => this.#pending?.binding,
      current: (binding, peer) => {
        const snapshot = this.#snapshots.get(binding.operationId)
        if (peer !== this.#channel || !snapshot) return false
        const current = this.#authority.resolve(binding.operationId)
        return !!current && matches(snapshot, current) && this.attest() && this.#authority.current(snapshot, this.#channel)
      },
      now: () => this.#authority.now(),
    })
  }

  attest(): boolean {
    try { return !this.#closed && this.#channel.attest() === true } catch { return false }
  }

  async exchange(request: InstallerRequest, signal: AbortSignal): Promise<unknown> {
    if (this.#entering) throw new Error('Installer peer busy')
    this.#entering = true
    try { return this.#exchange(request, AbortSignal.any([signal, AbortSignal.timeout(10_000)])) }
    finally { this.#entering = false }
  }

  async #exchange(input: InstallerRequest, signal: AbortSignal): Promise<unknown> {
    if (!validRequest(input)) throw new Error('Installer peer unavailable')
    const request: InstallerRequest = Object.freeze({ protocol: input.protocol, request: input.request,
      operation: input.operation, host: input.host, workspace: input.workspace, attachment: input.attachment,
      provider: input.provider, intent: input.intent })
    if (!validRequest(request) || !this.attest() || signal.aborted) throw new Error('Installer peer unavailable')
    let authorized = false
    try { authorized = this.#authority.requestCurrent(request, this.#channel) === true } catch { /* refused */ }
    if (!authorized || !this.attest() || signal.aborted) throw new Error('Installer request refused')
    if (request.intent !== 'install' && request.intent !== 'update') {
      try {
        const response = await untilAborted(this.#channel.exchange(request, signal), signal)
        if (signal.aborted || !this.attest() || !this.#authority.requestCurrent(request, this.#channel)) throw new Error('stale')
        return safeReply(response)
      } catch { throw new Error('Installer request failed') }
    }
    if (!request.operation || this.#active.has(request.provider)) throw new Error('Installer operation unavailable')
    let grantId: string | undefined
    let dispatched: Promise<unknown> | undefined
    try {
      const resolved = this.#authority.resolve(request.operation)
      if (!resolved) throw new Error('Installer operation refused')
      // Copy only whitelisted trusted values; the client cannot provide pins.
      const source = resolved.binding
      const binding: InstallerGrantBinding = Object.freeze({ operationId: source.operationId,
        workspaceId: source.workspaceId, attachmentGeneration: source.attachmentGeneration,
        provider: source.provider, action: source.action, catalogRevision: source.catalogRevision,
        expectedGeneration: source.expectedGeneration })
      const snapshot = Object.freeze({ host: resolved.host, binding })
      if (this.#snapshots.size >= 128 || this.#snapshots.has(binding.operationId)) throw new Error('Installer operation already known')
      if (!sameRequest(snapshot, request) || !this.#authority.current(snapshot, this.#channel) ||
          !this.#authority.reserveStart(snapshot) || !this.attest() || signal.aborted) throw new Error('Installer operation refused')
      this.#snapshots.set(binding.operationId, snapshot)
      this.#pending = snapshot
      grantId = this.#grants.issue(this.#channel, signal, 10_000)
      this.#pending = undefined
      if (!grantId) throw new Error('Installer grant unavailable')
      const envelope: ActivationEnvelope = Object.freeze({ protocol: 1, request: request.request,
        operation: request.operation, host: request.host, workspace: request.workspace,
        attachment: request.attachment, provider: request.provider, intent: request.intent,
        catalogRevision: binding.catalogRevision, expectedGeneration: binding.expectedGeneration })
      const phase = this.#grants.dispatch(grantId, this.#channel, () => {
        dispatched = Promise.resolve(this.#channel.exchange(envelope, signal))
        // The channel can abort synchronously and return a rejected promise.
        // Observe it even if grant dispatch reports uncertainty before awaiting.
        void dispatched.catch(() => {})
      })
      if (phase === 'dispatched' || phase === 'uncertain') this.#active.add(binding.provider)
      if (phase !== 'dispatched' || !dispatched) throw new Error('Installer dispatch uncertain')
    } finally {
      this.#pending = undefined
      this.#entering = false
    }
    try {
      const response = await untilAborted(dispatched, signal)
      const snapshot = this.#snapshots.get(request.operation)
      const current = this.#authority.resolve(request.operation)
      if (signal.aborted || !this.attest() || !snapshot || !current || !matches(snapshot, current) ||
          !this.#authority.requestCurrent(request, this.#channel) || !this.#authority.current(snapshot, this.#channel)) {
        throw new Error('Installer response lost')
      }
      const reply = safeReply(response)
      if (signal.aborted || !this.attest() || !this.#authority.current(snapshot, this.#channel)) throw new Error('stale')
      return reply
    } catch {
      if (grantId) this.#grants.lost(grantId, this.#channel)
      throw new Error('Installer outcome uncertain')
    }
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.#grants.revokeStale()
    try { this.#channel.close() } catch { /* connection stays retired */ }
  }
}
