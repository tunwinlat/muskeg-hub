import { randomUUID } from 'node:crypto'

export type LaunchBinding = Readonly<{
  userSid: string
  connectionId: string
  workspaceId: string
  attachmentGeneration: string
  operationId: string
  action: 'turn' | 'status' | 'login'
  provider: 'antigravity' | 'muse'
  catalogRevision: string
}>

type DrainOutcome = 'completed' | 'quarantined'
export type LaunchReceipt = Readonly<{
  id: string
  binding: LaunchBinding
  state: 'unresolved' | DrainOutcome
}>

export interface LaunchReceiptStore {
  reserve(receipt: LaunchReceipt): boolean
  find(id: string): LaunchReceipt | undefined
  settle(id: string, outcome: DrainOutcome): boolean
}

// Single-writer synthetic store. Completed metadata rotates independently of
// pending work and quarantine; receipts never confer launch authority.
export class SyntheticLaunchReceipts implements LaunchReceiptStore {
  #unresolved = new Map<string, LaunchReceipt>()
  #completed = new Map<string, LaunchReceipt>()
  #limits: { unresolved: number; completed: number }

  constructor(limits: { unresolved: number; completed: number }) {
    if (!Number.isSafeInteger(limits.unresolved) || limits.unresolved < 1 ||
        !Number.isSafeInteger(limits.completed) || limits.completed < 1) {
      throw new TypeError('Receipt limits must be positive integers')
    }
    this.#limits = { ...limits }
  }

  reserve(receipt: LaunchReceipt): boolean {
    if (receipt.state !== 'unresolved' || this.find(receipt.id) ||
        this.#unresolved.size >= this.#limits.unresolved) return false
    this.#unresolved.set(receipt.id, receipt)
    return true
  }

  find(id: string): LaunchReceipt | undefined {
    return this.#unresolved.get(id) ?? this.#completed.get(id)
  }

  settle(id: string, outcome: DrainOutcome): boolean {
    const receipt = this.#unresolved.get(id)
    if (receipt?.state !== 'unresolved') return false
    const updated = Object.freeze({ ...receipt, state: outcome })
    if (outcome === 'quarantined') {
      this.#unresolved.set(id, updated)
    } else {
      this.#unresolved.delete(id)
      this.#completed.set(id, updated)
      if (this.#completed.size > this.#limits.completed) {
        const oldest = this.#completed.keys().next().value
        if (oldest !== undefined) this.#completed.delete(oldest)
      }
    }
    return true
  }
}

interface PreparedLaunch {
  // The trusted, synchronous callback represents the final broker resume.
  resume(): boolean
  requestStop(): void
}

interface Grant {
  binding: LaunchBinding
  phase: 'issued' | 'preparing' | 'running'
  redeemBy: number
  stopBy: number
  abort: AbortController
  process?: PreparedLaunch
}

interface GrantOptions {
  store: LaunchReceiptStore
  now(): number
  isAuthorized(binding: LaunchBinding): boolean
  redemptionMs: number
  operationMs: number
}

const ownerFields = ['userSid', 'workspaceId', 'operationId', 'action', 'provider', 'catalogRevision'] as const
const bindingFields = [...ownerFields, 'connectionId', 'attachmentGeneration'] as const

function sameOwner(left: LaunchBinding, right: LaunchBinding): boolean {
  return ownerFields.every(field => left[field] === right[field])
}

function sameBinding(left: LaunchBinding, right: LaunchBinding): boolean {
  return bindingFields.every(field => left[field] === right[field])
}

// Unrouted prototype. The host supplies an already authenticated connection
// and resolves current workspace/session authorization synchronously.
export class WindowsLaunchGrants {
  #grants = new Map<string, Grant>()
  #options: GrantOptions

  constructor(options: GrantOptions) {
    const { redemptionMs, operationMs } = options
    if (!Number.isSafeInteger(redemptionMs) || redemptionMs <= 0 ||
        !Number.isSafeInteger(operationMs) || operationMs <= 0) {
      throw new TypeError('Launch deadlines must be positive integer milliseconds')
    }
    this.#options = { ...options }
  }

  issue(binding: LaunchBinding): string | undefined {
    const now = this.#options.now()
    if (!Number.isFinite(now)) return
    if (!bindingFields.every(field => typeof binding[field] === 'string' &&
        binding[field].length > 0 && binding[field].length <= 192) ||
        !this.#authorized(binding)) return
    const storedBinding: LaunchBinding = Object.freeze({
      userSid: binding.userSid,
      connectionId: binding.connectionId,
      workspaceId: binding.workspaceId,
      attachmentGeneration: binding.attachmentGeneration,
      operationId: binding.operationId,
      action: binding.action,
      provider: binding.provider,
      catalogRevision: binding.catalogRevision,
    })
    const id = randomUUID().replaceAll('-', '')
    try {
      if (!this.#options.store.reserve(Object.freeze({ id, binding: storedBinding, state: 'unresolved' }))) return
    } catch {
      return
    }
    this.#grants.set(id, {
      binding: storedBinding,
      phase: 'issued',
      redeemBy: now + this.#options.redemptionMs,
      stopBy: Infinity,
      abort: new AbortController(),
    })
    return id
  }

  async redeem(
    id: string,
    binding: LaunchBinding,
    prepare: (signal: AbortSignal) => Promise<PreparedLaunch>,
  ): Promise<boolean> {
    const grant = this.#grants.get(id)
    if (!grant || grant.phase !== 'issued' || !sameBinding(grant.binding, binding)) return false
    if (!this.#authorized(grant.binding) || this.#grants.get(id) !== grant || this.#expired(grant)) {
      this.#stop(id, grant)
      return false
    }
    // Claim before yielding to preparation so concurrent requests cannot
    // prepare a second process or replace the pending one.
    grant.phase = 'preparing'
    // Operation expiry applies to setup. Running turns follow their owning
    // session's explicit cancellation and revocation lifecycle.
    if (grant.binding.action !== 'turn') grant.stopBy = this.#options.now() + this.#options.operationMs
    let child: PreparedLaunch
    try {
      child = await prepare(grant.abort.signal)
    } catch {
      this.#stop(id, grant)
      return false
    }
    if (!this.#authorized(grant.binding) || this.#grants.get(id) !== grant || this.#expired(grant)) {
      this.#stop(id, grant)
      child.requestStop()
      return false
    }
    grant.process = child
    grant.phase = 'running'
    try {
      if (child.resume()) return this.#grants.get(id) === grant
    } catch {
      this.#stop(id, grant)
      return false
    }
    this.#stop(id, grant)
    return false
  }

  cancel(id: string, binding: LaunchBinding): boolean {
    const grant = this.#grants.get(id)
    if (!grant || !sameBinding(grant.binding, binding) || !this.#authorized(binding)) return false
    this.#stop(id, grant)
    return true
  }

  revokeAttachment(connectionId: string, generation: string): void {
    for (const [id, grant] of this.#grants) {
      if (grant.binding.connectionId === connectionId && grant.binding.attachmentGeneration === generation) {
        this.#stop(id, grant)
      }
    }
  }

  expire(): void {
    for (const [id, grant] of this.#grants) {
      if (this.#expired(grant) || !this.#authorized(grant.binding)) this.#stop(id, grant)
    }
  }

  // Only the trusted broker may report a confirmed drain or quarantine.
  // A cancellation request alone cannot complete the receipt.
  reportDrain(id: string, outcome: DrainOutcome): boolean {
    const grant = this.#grants.get(id)
    if (grant && grant.phase !== 'running') return false
    this.#grants.delete(id)
    try {
      return this.#options.store.settle(id, outcome)
    } catch {
      return false
    }
  }

  // A new authenticated attachment can inspect its own receipt. The store
  // is never used to recreate an in-memory grant or to adopt a process.
  recover(id: string, binding: LaunchBinding): LaunchReceipt | undefined {
    if (!/^[a-f0-9]{32}$/.test(id) || !this.#authorized(binding)) return
    try {
      const receipt = this.#options.store.find(id)
      if (receipt?.id === id && sameOwner(receipt.binding, binding)) return receipt
    } catch {
      return
    }
  }

  #authorized(binding: LaunchBinding): boolean {
    try {
      return this.#options.isAuthorized(binding) === true
    } catch {
      return false
    }
  }

  #expired(grant: Grant): boolean {
    const now = this.#options.now()
    return !Number.isFinite(now) || now >= grant.stopBy ||
      (grant.phase !== 'running' && now >= grant.redeemBy)
  }

  #stop(id: string, grant: Grant): void {
    if (this.#grants.get(id) !== grant) return
    this.#grants.delete(id)
    // Mark revoked before callbacks can observe or race the transition.
    grant.abort.abort()
    grant.process?.requestStop()
    if (grant.phase === 'issued') this.reportDrain(id, 'completed')
  }
}
