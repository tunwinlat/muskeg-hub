import { randomUUID } from 'node:crypto'
import type { NativeProvider, NativeRuntimeStatus, NativeStatus } from '@craft-agent/shared/agent/native'

type Intent = 'status' | 'install' | 'update' | 'operationStatus' | 'cancelOperation'
type Start = 'install' | 'update'
type Phase = NonNullable<NativeRuntimeStatus['operation']>['phase']

export interface LocalInstallerBinding {
  readonly host: string
  readonly workspace: string
  readonly attachment: string
  readonly current: () => boolean
}

export type InstallerRequest = Readonly<{
  protocol: 1
  request: string
  operation: string | null
  host: string
  workspace: string
  attachment: string
  provider: NativeProvider
  intent: Intent
}>

// This capability is constructed only by trusted main-process code after
// native attestation of the fixed helper and its private local connection.
// EOF revokes pending work. The peer owns cancellation and drain.
export interface LocalInstallerPeer {
  attest(): boolean
  exchange(request: InstallerRequest, signal: AbortSignal): Promise<unknown>
  close(): void
}
type Connect = (signal: AbortSignal) => Promise<LocalInstallerPeer | undefined>
type Operation = {
  id: string
  action: Start
  binding: LocalInstallerBinding
  controller: AbortController
  peer?: LocalInstallerPeer
}

const phases: ReadonlySet<string> = new Set<Phase>([
  'downloading', 'verifying', 'checking', 'activating', 'complete', 'cancelled', 'failed',
])
const terminal: ReadonlySet<Phase> = new Set(['complete', 'cancelled', 'failed'])
const versionPattern = /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,63}$/
const timeoutMs = 10_000

export function isLocalInstallerIntent(value: unknown): value is Intent {
  return value === 'status' || value === 'install' || value === 'update' ||
    value === 'operationStatus' || value === 'cancelOperation'
}

function unsupported(): NativeStatus {
  return { state: 'unsupported', runtime: { kind: 'missing', canInstall: false, canUpdate: false,
    blockedReason: 'unsupported-isolation' } }
}

function isSameBinding(left: LocalInstallerBinding, right: LocalInstallerBinding): boolean {
  return left.host === right.host && left.workspace === right.workspace && left.attachment === right.attachment
}

function sanitize(reply: unknown, request: InstallerRequest, action?: Start): NativeStatus | undefined {
  if (!reply || typeof reply !== 'object') return
  const data = reply as Record<string, unknown>
  for (const key of ['protocol', 'request', 'operation', 'host', 'workspace', 'attachment', 'provider'] as const) {
    if (data[key] !== request[key]) return
  }
  const kind = data.kind
  if (kind !== 'missing' && kind !== 'managed') return
  const installedVersion = typeof data.installedVersion === 'string' &&
    versionPattern.test(data.installedVersion) ? data.installedVersion : undefined
  const availableVersion = typeof data.availableVersion === 'string' &&
    versionPattern.test(data.availableVersion) ? data.availableVersion : undefined
  if (kind === 'managed' && !installedVersion) return
  const phase = typeof data.phase === 'string' && phases.has(data.phase) ? data.phase as Phase : undefined
  if (action ? !phase : data.phase !== undefined) return
  const busy = phase !== undefined && !terminal.has(phase)
  return {
    state: phase === 'cancelled' ? 'cancelled' : phase === 'failed' ? 'error' : busy ? 'pending' :
      kind === 'missing' ? 'missing' : 'unsupported',
    runtime: {
      kind, installedVersion, availableVersion,
      canInstall: !busy && kind === 'missing' && !!availableVersion && data.canInstall === true,
      canUpdate: !busy && kind === 'managed' && !!availableVersion && data.canUpdate === true,
      operation: action && phase ? { action, phase } : undefined,
    },
  }
}

async function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  let cancel: (() => void) | undefined
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
  })
  try { return await Promise.race([promise, aborted]) }
  finally { if (cancel) signal.removeEventListener('abort', cancel) }
}

function closePeer(peer: LocalInstallerPeer | undefined): void {
  try { peer?.close() } catch { /* This connection remains retired. */ }
}

export class WindowsLocalInstallerClient {
  #connect: Connect
  #operations = new Map<NativeProvider, Operation>()
  #lifetime = new AbortController()

  constructor(connect: Connect) { this.#connect = connect }

  async invoke(binding: LocalInstallerBinding, provider: unknown, intent: unknown): Promise<NativeStatus> {
    if ((provider !== 'antigravity' && provider !== 'muse') || !isLocalInstallerIntent(intent) ||
        !binding.current() || this.#lifetime.signal.aborted) return unsupported()
    this.revokeStale()
    const prior = this.#operations.get(provider)
    if (prior && !isSameBinding(prior.binding, binding)) return unsupported()
    if (intent === 'install' || intent === 'update') {
      if (prior) return unsupported()
      const operation: Operation = { id: randomUUID(), action: intent, binding, controller: new AbortController() }
      this.#operations.set(provider, operation)
      return this.#invokePeer(binding, provider, intent, operation)
    }
    if (intent === 'cancelOperation' && prior && !prior.peer) {
      this.#drop(provider, prior)
      return { state: 'cancelled', runtime: { kind: 'missing', canInstall: false, canUpdate: false,
        operation: { action: prior.action, phase: 'cancelled' } } }
    }
    if (intent === 'cancelOperation' && !prior) return unsupported()
    if (prior && !prior.peer) return unsupported()
    return this.#invokePeer(binding, provider, prior ? intent : 'status', prior)
  }

  revokeStale(): void {
    for (const [provider, operation] of this.#operations) {
      if (!operation.binding.current()) this.#drop(provider, operation)
    }
  }

  close(): void {
    this.#lifetime.abort()
    for (const [provider, operation] of this.#operations) this.#drop(provider, operation)
  }

  async #invokePeer(binding: LocalInstallerBinding, provider: NativeProvider, intent: Intent,
    operation?: Operation): Promise<NativeStatus> {
    const signal = AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(timeoutMs),
      ...(operation ? [operation.controller.signal] : [])])
    let peer = operation?.peer
    try {
      signal.throwIfAborted()
      if (!peer) {
        const connecting = this.#connect(signal).then(next => {
          if (!signal.aborted) return next
          closePeer(next)
        })
        peer = await untilAborted(connecting, signal)
        if (signal.aborted || (operation && this.#operations.get(provider) !== operation)) {
          closePeer(peer)
          return unsupported()
        }
        if (operation) operation.peer = peer
      }
      if (!peer || !binding.current() || !peer.attest()) throw new Error('Installer peer unavailable')
      const request: InstallerRequest = {
        protocol: 1, request: randomUUID(), operation: operation?.id ?? null,
        host: binding.host, workspace: binding.workspace, attachment: binding.attachment, provider, intent,
      }
      const reply = await untilAborted(peer.exchange(request, signal), signal)
      const status = binding.current() && !signal.aborted && peer.attest() &&
        sanitize(reply, request, operation?.action)
      if (!status) throw new Error('Installer reply refused')
      const phase = status.runtime?.operation?.phase
      if (operation && phase && terminal.has(phase)) this.#drop(provider, operation)
      return status
    } catch {
      if (operation) this.#drop(provider, operation)
      return unsupported()
    } finally {
      if (!operation) closePeer(peer)
    }
  }

  #drop(provider: NativeProvider, operation: Operation): void {
    if (this.#operations.get(provider) !== operation) return
    this.#operations.delete(provider)
    operation.controller.abort()
    closePeer(operation.peer)
  }
}

export function createWindowsLocalInstallerClient(): WindowsLocalInstallerClient {
  // This build has no approved signed helper pin or packaged native bridge.
  // Keep this connector closed until the owner qualifies those artifacts.
  return new WindowsLocalInstallerClient(async () => undefined)
}
