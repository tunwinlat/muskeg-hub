import type { StatusScope } from './owned-status.ts'

export type DurableStatusRecord = Readonly<{ scope: StatusScope; launchId: string }>
export type DurableStatusSnapshot = Readonly<{ version: 1; unresolved: readonly DurableStatusRecord[]; used: readonly string[] }>

// Only the future authenticated, single-broker native host may implement this.
// commit must publish a complete, durably flushed snapshot atomically; read
// must authenticate its complete contents. Neither accepts a caller path.
export interface TrustedStatusStore {
  read(): Promise<unknown>
  commit(snapshot: DurableStatusSnapshot): Promise<void>
  // Must consume and authenticate an operation-bound native control receipt.
  // A renderer value or a vendor protocol response is not a receipt.
  consumeVerifiedDrain(token: unknown): Promise<TrustedDrainReceipt | undefined>
}
// Supplied by the authenticated native control channel, never vendor stdio.
export type TrustedDrainReceipt = Readonly<{ kind: 'Drained'; scope: StatusScope; launchId: string }>

const key = (scope: StatusScope) => JSON.stringify([scope.provider, scope.workspaceId, scope.profileId])
const validText = (s: unknown): s is string => typeof s === 'string' && s.length > 0 && s.length <= 512 && !/[\x00-\x1f\x7f]/.test(s)
const validLaunch = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{32}$/.test(s)
const exactKeys = (value: any, keys: readonly string[]) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const actual = Object.keys(value).sort(), expected = [...keys].sort()
  return actual.length === expected.length && actual.every((key, index) => key === expected[index])
}
function copyScope(value: any): StatusScope {
  if (!value || (value.provider !== 'muse' && value.provider !== 'antigravity') ||
      !validText(value.workspaceId) || !/^[A-Za-z0-9_-]{1,128}$/.test(value.workspaceId) ||
      !validText(value.profileId) || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value.profileId)) throw new Error('Invalid registry scope')
  return Object.freeze({ provider: value.provider, workspaceId: value.workspaceId, profileId: value.profileId })
}
function validate(value: any): DurableStatusSnapshot {
  if (!exactKeys(value, ['version', 'unresolved', 'used']) || value.version !== 1 || !Array.isArray(value.unresolved) || value.unresolved.length > 256 ||
      !Array.isArray(value.used) || value.used.length > 1024) throw new Error('Invalid registry')
  const used = new Set<string>()
  for (const id of value.used) { if (!validLaunch(id) || used.has(id)) throw new Error('Invalid registry'); used.add(id) }
  const scopes = new Set<string>(), active = new Set<string>()
  const unresolved = value.unresolved.map((row: any) => {
    if (!exactKeys(row, ['scope', 'launchId']) || !exactKeys(row.scope, ['provider', 'workspaceId', 'profileId'])) throw new Error('Invalid registry')
    const scope = copyScope(row?.scope), id = row?.launchId
    if (!validLaunch(id) || !used.has(id) || active.has(id) || scopes.has(key(scope))) throw new Error('Invalid registry')
    active.add(id); scopes.add(key(scope))
    return Object.freeze({ scope, launchId: id })
  })
  return Object.freeze({ version: 1 as const, unresolved: Object.freeze(unresolved), used: Object.freeze([...used]) })
}

/** Canonical bounded bytes only; authentication and anti-rollback belong to
 * the protected store, not this codec. */
export function encodeStatusSnapshot(value: unknown): Uint8Array {
  const snapshot = validate(value)
  const unresolved = [...snapshot.unresolved].sort((a, b) => a.launchId < b.launchId ? -1 : a.launchId > b.launchId ? 1 : 0)
  const bytes = new TextEncoder().encode(JSON.stringify({ version: 1, unresolved, used: [...snapshot.used].sort() }))
  if (!bytes.length || bytes.length > 1024 * 1024) throw new Error('Invalid registry size')
  return bytes
}

export function decodeStatusSnapshot(bytes: Uint8Array): DurableStatusSnapshot {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 1024 * 1024) throw new Error('Invalid registry size')
  let text: string, parsed: unknown
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); parsed = JSON.parse(text) }
  catch { throw new Error('Invalid registry encoding') }
  const canonical = encodeStatusSnapshot(parsed)
  if (canonical.length !== bytes.length || canonical.some((byte, index) => byte !== bytes[index])) throw new Error('Noncanonical registry')
  return validate(parsed)
}

/** The host holds its independent cross-process lock for this object's entire
 * lifetime. Commit ambiguity permanently closes this instance. */
export class DurableStatusRegistry {
  private state?: DurableStatusSnapshot
  private failed = false
  private tail: Promise<void> = Promise.resolve()
  constructor(private readonly store: TrustedStatusStore) {}
  private run<T>(action: () => Promise<T>): Promise<T> {
    const next = this.tail.then(async () => {
      if (this.failed) throw new Error('Status registry unavailable')
      try { return await action() } catch (error) { this.failed = true; throw error }
    })
    this.tail = next.then(() => {}, () => {})
    return next
  }
  open(): Promise<DurableStatusSnapshot> {
    return this.run(async () => {
      if (this.state) throw new Error('Registry already opened')
      this.state = validate(await this.store.read())
      return this.state
    })
  }
  reserve(scopeInput: StatusScope, launchId: string): Promise<boolean> {
    let scope: StatusScope
    try {
      scope = copyScope(scopeInput)
      if (!validLaunch(launchId)) throw new Error('Invalid launch')
    } catch (error) {
      return this.run(async () => { throw error })
    }
    return this.run(async () => {
      if (!this.state) throw new Error('Registry not opened')
      if (this.state.used.includes(launchId) || this.state.unresolved.some(item => key(item.scope) === key(scope)) ||
          this.state.used.length >= 1024 || this.state.unresolved.length >= 256) return false
      const next = validate({ version: 1, unresolved: [...this.state.unresolved, { scope, launchId }], used: [...this.state.used, launchId] })
      await this.store.commit(next)
      this.state = next
      return true
    })
  }
  settle(token: unknown, expected?: DurableStatusRecord, signal?: AbortSignal): Promise<boolean> {
    const launch = expected && { scope: copyScope(expected.scope), launchId: expected.launchId }
    return this.run(async () => {
      if (!this.state) throw new Error('Registry not opened')
      signal?.throwIfAborted()
      const receipt = await this.store.consumeVerifiedDrain(token)
      signal?.throwIfAborted()
      if (!receipt) return false
      const scope = copyScope(receipt.scope), kind = receipt.kind, launchId = receipt.launchId
      if (kind !== 'Drained' || !validLaunch(launchId)) return false
      if (launch && (launch.launchId !== launchId || key(launch.scope) !== key(scope))) return false
      const found = this.state.unresolved.find(item => item.launchId === launchId && key(item.scope) === key(scope))
      if (!found) return false
      const next = validate({ version: 1, unresolved: this.state.unresolved.filter(item => item !== found), used: this.state.used })
      await this.store.commit(next)
      this.state = next
      return true
    })
  }
}
