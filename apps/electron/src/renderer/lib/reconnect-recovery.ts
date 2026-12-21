import type { SessionMeta } from '@/atoms/sessions'

export function getSessionsToRefreshAfterStaleReconnect(
  metaMap: Map<string, SessionMeta>,
  activeSessionId: string | null,
  loadedSessionIds: ReadonlySet<string>,
  previousMetaMap: ReadonlyMap<string, SessionMeta> = metaMap,
  visibleSessionIds: ReadonlySet<string> = new Set(),
): string[] {
  const refreshIds = new Set<string>(visibleSessionIds)

  if (activeSessionId) {
    refreshIds.add(activeSessionId)
  }

  for (const [sessionId, meta] of metaMap) {
    if (loadedSessionIds.has(sessionId) && (meta.isProcessing || previousMetaMap.get(sessionId)?.isProcessing)) {
      refreshIds.add(sessionId)
    }
  }

  return [...refreshIds]
}

type StaleRecovery = { workspaceGeneration: number; targets: Set<string>; witnesses: Map<string, string> }

/** Retain outstanding work when a replay reconnect supersedes an in-flight stale recovery. */
export function createStaleReconnectRecovery() {
  let pending: StaleRecovery | null = null
  return {
    begin(isStale: boolean, workspaceGeneration: number, priorMetadata: ReadonlyMap<string, SessionMeta> = new Map()): StaleRecovery | null {
      if (pending?.workspaceGeneration !== workspaceGeneration) pending = null
      if (isStale && !pending) pending = { workspaceGeneration, targets: new Set(), witnesses: new Map([...priorMetadata].filter(([, meta]) => !meta.isPrivate).map(([id, meta]) => [id, meta.workspaceId])) }
      return pending
    },
    complete(recovery: StaleRecovery, isCurrent: () => boolean): void {
      if (isCurrent() && pending === recovery && recovery.targets.size === 0) pending = null
    },
  }
}

export type SessionRefreshResult = 'refreshed' | 'preserved_stale_messages' | 'private_locked' | 'deleted' | 'failed'

/** An absence scoped to another workspace cannot retire this target. */
export function canRetireAbsentSession(owner: string | undefined, attached: string | null): boolean {
  return attached !== null && (!owner || owner === attached)
}

/** Only a public session known before the stale gap can witness workspace continuity. */
export function chooseRecoveryWitness(
  prior: ReadonlyMap<string, string>, current: ReadonlyMap<string, SessionMeta>,
  attached: string | null, target: string, visible: ReadonlySet<string>,
): string | undefined {
  if (!attached) return undefined
  const ids = [...new Set([...visible, ...prior.keys()])]
  return ids.find(id => id !== target && prior.get(id) === attached && current.get(id)?.workspaceId === attached && current.get(id)?.isPrivate !== true)
}

export async function recoverReconnectSessions(options: {
  stale: boolean
  isCurrent?: () => boolean
  selected: string | null
  getSelected?: () => string | null
  pendingTargets?: Set<string>
  prepare: () => Promise<string[]>
  refresh: (id: string) => Promise<SessionRefreshResult>
}): Promise<{ activePrivateLocked: boolean }> {
  if (!options.stale) return { activePrivateLocked: false }
  let activePrivateLocked = false
  const prepared = await options.prepare()
  if (options.isCurrent && !options.isCurrent()) return { activePrivateLocked }
  const targets = options.pendingTargets ?? new Set<string>()
  for (const id of prepared) targets.add(id)
  // Visible/selected targets must not wait behind stale background retry sleeps.
  const ordered = [...new Set([...prepared, ...targets])]
  for (const id of ordered) {
    if (options.isCurrent && !options.isCurrent()) break
    const result = await options.refresh(id)
    if (options.isCurrent && !options.isCurrent()) break
    if (result === 'refreshed' || result === 'private_locked' || result === 'deleted') targets.delete(id)
    if (id === (options.getSelected ? options.getSelected() : options.selected) && result === 'private_locked') activePrivateLocked = true
  }
  return { activePrivateLocked }
}

/**
 * Refresh one session after a stale reconnect, retrying while the server may still be restarting
 * the session subprocess or lazy-loading its messages. `private_locked` is final: a stale
 * reconnect hands the window a new connection id, so the server has no unlock for it, and asking
 * again (or forcing a reload) can only be refused again until the PIN is entered (#101).
 */
export async function refreshSessionWithRetry(
  refresh: () => Promise<SessionRefreshResult>,
  options: {
    delaysMs?: readonly number[]
    sleep?: (ms: number) => Promise<void>
    onRetry?: (delayMs: number, previous: SessionRefreshResult) => void
    isCurrent?: () => boolean
  } = {},
): Promise<SessionRefreshResult> {
  const delays = options.delaysMs ?? [2000, 4000]
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))
  if (options.isCurrent && !options.isCurrent()) return 'failed'
  let result = await refresh()
  for (const delay of delays) {
    if (options.isCurrent && !options.isCurrent()) break
    if (result === 'refreshed' || result === 'private_locked' || result === 'deleted') break
    options.onRetry?.(delay, result)
    await sleep(delay)
    if (options.isCurrent && !options.isCurrent()) break
    result = await refresh()
  }
  return result
}
