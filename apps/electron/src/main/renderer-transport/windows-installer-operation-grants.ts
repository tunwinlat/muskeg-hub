import { randomUUID } from 'node:crypto'

/** Unrouted host-side candidate. Every value is resolved from trusted host state. */
export type InstallerGrantBinding = Readonly<{
  operationId: string
  workspaceId: string
  attachmentGeneration: string
  provider: 'antigravity' | 'muse'
  action: 'install' | 'update'
  catalogRevision: string
  expectedGeneration: number
}>

export type InstallerGrantStatus = 'issued' | 'cancelled' | 'expired' | 'dispatched' | 'uncertain'
type Grant = {
  readonly peer: object
  readonly binding: InstallerGrantBinding
  readonly deadline: number
  readonly signal: AbortSignal
  status: InstallerGrantStatus
  checking: boolean
}

type Dependencies = Readonly<{
  // These callbacks are trusted main-process authority, not renderer input.
  resolve(): InstallerGrantBinding | undefined
  current(binding: InstallerGrantBinding, peer: object): boolean
  now(): number // monotonic milliseconds
}>

const textFields = ['operationId', 'workspaceId', 'attachmentGeneration', 'catalogRevision'] as const
function copyBinding(value: InstallerGrantBinding | undefined): InstallerGrantBinding | undefined {
  if (!value || !textFields.every(key => typeof value[key] === 'string' && value[key].length > 0 && value[key].length <= 192) ||
      (value.provider !== 'antigravity' && value.provider !== 'muse') ||
      (value.action !== 'install' && value.action !== 'update') ||
      !Number.isSafeInteger(value.expectedGeneration) || value.expectedGeneration < 0) return
  return Object.freeze({ operationId: value.operationId, workspaceId: value.workspaceId,
    attachmentGeneration: value.attachmentGeneration, provider: value.provider, action: value.action,
    catalogRevision: value.catalogRevision, expectedGeneration: value.expectedGeneration })
}

/**
 * Single-process one-use owner. The peer object is an opaque capability held by
 * bootstrap and must retain the already-authenticated live process handle.
 * `current` must recheck the exact peer, canonical workspace/attachment,
 * operation, provider, action, catalog and generation against trusted state.
 * This owner is not a durable receipt, OS consent, image admission or a channel.
 */
export class WindowsInstallerOperationGrants {
  #grants = new Map<string, Grant>()
  #deps: Dependencies
  #lastNow = -Infinity
  constructor(deps: Dependencies) { this.#deps = deps }

  issue(peer: object, signal: AbortSignal, ttlMs: number): string | undefined {
    if (!peer || typeof peer !== 'object' || signal.aborted || !Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 30_000 || this.#grants.size >= 128) return
    let binding: InstallerGrantBinding | undefined
    try { binding = copyBinding(this.#deps.resolve()) } catch { return }
    const now = this.#now()
    if (!binding || now === undefined || !this.#current(binding, peer) || signal.aborted ||
        this.#grants.size >= 128 || [...this.#grants.values()].some(existing => existing.binding.operationId === binding.operationId)) return
    const grant: Grant = { peer, binding, signal, deadline: now + ttlMs, status: 'issued', checking: false }
    const id = randomUUID()
    this.#grants.set(id, grant)
    signal.addEventListener('abort', () => {
      if (grant.status === 'issued') grant.status = 'cancelled'
      else if (grant.status === 'dispatched') grant.status = 'uncertain'
    }, { once: true })
    if (signal.aborted) grant.status = 'cancelled'
    return id
  }

  // Trusted dispatcher only. No async gap exists between the last current-state
  // check and consuming the grant; consumption precedes the first side effect.
  dispatch(id: string, peer: object, start: (binding: InstallerGrantBinding, signal: AbortSignal) => void): InstallerGrantStatus | 'refused' {
    const grant = this.#grants.get(id)
    if (!grant || grant.peer !== peer || grant.status !== 'issued' || grant.checking) return 'refused'
    // Claim preflight before invoking any injected callback. Logical status stays
    // issued so cancellation and trusted revocation remain effective.
    grant.checking = true
    try {
      const now = this.#now()
      if (grant.status !== 'issued') return grant.status
      if (grant.signal.aborted) { grant.status = 'cancelled'; return grant.status }
      if (now === undefined || now >= grant.deadline) { grant.status = 'expired'; return grant.status }
      const current = this.#current(grant.binding, peer)
      if (grant.status !== 'issued') return grant.status
      if (grant.signal.aborted || !current) { grant.status = 'cancelled'; return grant.status }
      const after = this.#now()
      if (grant.status !== 'issued') return grant.status
      if (grant.signal.aborted) { grant.status = 'cancelled'; return grant.status }
      if (after === undefined || after >= grant.deadline) { grant.status = 'expired'; return grant.status }
      // No callback or yield between the last checks and consuming the grant.
      grant.status = 'dispatched'
      try {
        const outcome: unknown = start(grant.binding, grant.signal)
        if (outcome !== undefined) {
          grant.status = 'uncertain'
          if (outcome instanceof Promise) void outcome.catch(() => {})
        }
      } catch { grant.status = 'uncertain' }
      return grant.status
    } finally {
      grant.checking = false
    }
  }

  // Bootstrap calls this when the trusted attachment or catalog changes.
  revokeStale(): void {
    for (const grant of this.#grants.values()) {
      if ((grant.status === 'issued' || grant.status === 'dispatched') && !this.#current(grant.binding, grant.peer)) {
        if (grant.status === 'issued') grant.status = 'cancelled'
        else if (grant.status === 'dispatched') grant.status = 'uncertain'
      }
    }
  }

  // Called by trusted bootstrap when the channel or dispatch outcome is lost.
  lost(id: string, peer: object): boolean {
    const grant = this.#grants.get(id)
    if (!grant || grant.peer !== peer || grant.status !== 'dispatched') return false
    grant.status = 'uncertain'
    return true
  }

  status(id: string, peer: object): InstallerGrantStatus | undefined {
    const grant = this.#grants.get(id)
    return grant?.peer === peer ? grant.status : undefined
  }

  #now(): number | undefined {
    try {
      const now = this.#deps.now()
      if (!Number.isFinite(now) || now < this.#lastNow) return
      this.#lastNow = now
      return now
    } catch { return }
  }
  #current(binding: InstallerGrantBinding, peer: object): boolean {
    try { return this.#deps.current(binding, peer) === true } catch { return false }
  }
}
