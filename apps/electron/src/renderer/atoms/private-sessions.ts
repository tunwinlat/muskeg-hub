import { atom, type createStore } from 'jotai'
import { parseRouteToNavigationState } from '../../shared/route-parser'
import { panelStackAtom } from './panel-stack'
import { setBrowserInstancesAtom } from './browser-pane'

/**
 * Private sessions: which workspaces' Private lists are unlocked in this window. In memory only,
 * so a reload locks everything again; leaving the Private list locks it too (see AppShell).
 *
 * The server keeps its own unlock state per connection (#14) and is the authority: this atom only
 * decides what the UI offers. Normal relocks tell the server (`lockPrivateSessions`). Authoritative
 * redacted metadata can revoke locally without another lock request, since the server was already
 * locked. A `PRIVATE_LOCKED` error also removes the workspace (see `isPrivateLockedError`).
 */
const unlockedWorkspacesAtom = atom<ReadonlySet<string>>(new Set<string>())

type PrivateLockRequest = { workspaceId: string; lockGrantId?: string }
const pendingLocksAtom = atom<ReadonlyMap<string, PrivateLockRequest>>(new Map())
export const pendingPrivateLocksAtom = atom(get => get(pendingLocksAtom))
const privateGrantIdsAtom = atom<ReadonlyMap<string, string>>(new Map())
export const privateUnlockGenerationsAtom = atom<ReadonlyMap<string, number>>(new Map())
export const privateMetadataRevocationVersionAtom = atom(0)
const unlockAttemptsAtom = atom<ReadonlySet<object>>(new Set<object>())
export const pendingPrivateUnlockAttemptsAtom = atom(get => get(unlockAttemptsAtom))

export const setPrivateUnlockAttemptAtom = atom(null, (get, set, attempt: object, pending: boolean) => {
  const attempts = new Set(get(unlockAttemptsAtom))
  if (pending) attempts.add(attempt)
  else attempts.delete(attempt)
  set(unlockAttemptsAtom, attempts)
})

export const privateUnlockedWorkspacesAtom = atom(
  get => get(unlockedWorkspacesAtom),
  (get, set, update: ReadonlySet<string> | ((previous: ReadonlySet<string>) => ReadonlySet<string>)) => {
    const previous = get(unlockedWorkspacesAtom)
    const next = typeof update === 'function' ? update(previous) : update
    const relocked = relockedWorkspaces(previous, next)
    const pending = get(pendingLocksAtom)
    const superseded = [...pending.keys()].filter(id => next.has(id))
    if (relocked.length || superseded.length) {
      const requests = new Map(pending)
      for (const id of superseded) requests.delete(id)
      const grants = new Map(get(privateGrantIdsAtom))
      for (const id of relocked) {
        requests.set(id, { workspaceId: id, lockGrantId: grants.get(id) })
        grants.delete(id)
      }
      set(privateGrantIdsAtom, grants)
      set(pendingLocksAtom, requests)
    }
    if (relocked.length) {
      const generations = new Map(get(privateUnlockGenerationsAtom))
      for (const id of relocked) generations.set(id, (generations.get(id) ?? 0) + 1)
      set(privateUnlockGenerationsAtom, generations)
      set(setBrowserInstancesAtom, [])
    }
    set(unlockedWorkspacesAtom, next)
  },
)

export const acceptPrivateUnlockAtom = atom(null, (get, set, workspaceId: string, lockGrantId?: string) => {
  const generations = new Map(get(privateUnlockGenerationsAtom))
  generations.set(workspaceId, (generations.get(workspaceId) ?? 0) + 1)
  set(privateUnlockGenerationsAtom, generations)
  const grants = new Map(get(privateGrantIdsAtom))
  if (lockGrantId) grants.set(workspaceId, lockGrantId)
  else grants.delete(workspaceId)
  set(privateGrantIdsAtom, grants)
  set(privateUnlockedWorkspacesAtom, previous => new Set(previous).add(workspaceId))
})

/** A redacted response establishes that the server was already locked. Do not send a
 * second lock: a PIN request may be in flight, including against a legacy server. */
export const revokePrivateUnlocksFromMetadataAtom = atom(null, (get, set, payload: {
  workspaceIds: readonly string[]
  unlockedBefore: ReadonlySet<string>
  generationsBefore: ReadonlyMap<string, number>
}) => {
  const current = get(unlockedWorkspacesAtom)
  const generations = get(privateUnlockGenerationsAtom)
  const revoke = payload.workspaceIds.filter(id => payload.unlockedBefore.has(id) && current.has(id) &&
    (payload.generationsBefore.get(id) ?? 0) === (generations.get(id) ?? 0))
  if (!revoke.length) return []
  const nextGenerations = new Map(generations)
  for (const id of revoke) nextGenerations.set(id, (nextGenerations.get(id) ?? 0) + 1)
  set(privateUnlockGenerationsAtom, nextGenerations)
  const grants = new Map(get(privateGrantIdsAtom))
  for (const id of revoke) grants.delete(id)
  set(privateGrantIdsAtom, grants)
  set(setBrowserInstancesAtom, [])
  set(unlockedWorkspacesAtom, withoutWorkspaces(current, revoke))
  set(privateMetadataRevocationVersionAtom, version => version + 1)
  return revoke
})

export const acknowledgePrivateLockAtom = atom(null, (get, set, request: PrivateLockRequest) => {
  const pending = get(pendingLocksAtom)
  if (pending.get(request.workspaceId) !== request) return
  const remaining = new Map(pending)
  remaining.delete(request.workspaceId)
  set(pendingLocksAtom, remaining)
})

/** Read synchronously so an old response can't publish between an atom write and React cleanup. */
export function captureBrowserPanePublication(get: ReturnType<typeof createStore>['get']): () => boolean {
  const pending = get(pendingPrivateLocksAtom)
  const attempts = get(pendingPrivateUnlockAttemptsAtom)
  const unlocked = get(privateUnlockedWorkspacesAtom)
  return () => pending.size === 0 && pending === get(pendingPrivateLocksAtom) &&
    attempts.size === 0 && attempts === get(pendingPrivateUnlockAttemptsAtom) &&
    unlocked === get(privateUnlockedWorkspacesAtom)
}

/** The PIN prompt: open with the workspace to unlock and what to do once it is unlocked. */
export interface PrivatePinPrompt {
  workspaceId: string
  onUnlocked?: () => void
}

export const privatePinPromptAtom = atom<PrivatePinPrompt | null>(null)

/** Workspaces with Private sessions turned on (kept current by AppShell from workspace settings). */
export const privateEnabledWorkspacesAtom = atom<ReadonlySet<string>>(new Set<string>())

/** True when the route shows the Private list (with or without a session open in it). */
export function routeShowsPrivate(route: string | null | undefined): boolean {
  if (!route) return false
  const state = parseRouteToNavigationState(route)
  return state?.navigator === 'sessions' && state.filter.kind === 'private'
}

/** True when any of the panels shows the Private list. */
export function panelsShowPrivate(panels: ReadonlyArray<{ route: string }>): boolean {
  return panels.some(panel => routeShowsPrivate(panel.route))
}

/**
 * Some panel shows the Private list. Private stays unlocked while this is true and locks again
 * when it turns false (see AppShell), so focusing or opening another panel doesn't lock it (#28).
 */
export const privateListVisibleAtom = atom((get) => panelsShowPrivate(get(panelStackAtom)))

/** True when Private is unlocked in this window for the workspace. */
export function isPrivateUnlockedFor(unlocked: ReadonlySet<string>, workspaceId: string | null | undefined): boolean {
  return !!workspaceId && unlocked.has(workspaceId)
}

/** The set without the given workspaces (the same set when none of them were in it). */
export function withoutWorkspaces(unlocked: ReadonlySet<string>, workspaceIds: Iterable<string | null | undefined>): ReadonlySet<string> {
  let next: Set<string> | null = null
  for (const id of workspaceIds) {
    if (!id || !unlocked.has(id)) continue
    next ??= new Set(unlocked)
    next.delete(id)
  }
  return next ?? unlocked
}

/** Workspaces that were unlocked in `previous` and are not any more in `next`. */
export function relockedWorkspaces(previous: ReadonlySet<string>, next: ReadonlySet<string>): string[] {
  return [...previous].filter(id => !next.has(id))
}

/**
 * The server refused because this connection has not unlocked Private (or the unlock expired).
 * Branches on `.code`; in the desktop app the contextBridge drops custom error properties, so it
 * falls back to the `PRIVATE_LOCKED` token the server puts in the message.
 */
export function isPrivateLockedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return typeof error === 'string' && /\bPRIVATE_LOCKED\b/.test(error)
  if ((error as { code?: unknown }).code === 'PRIVATE_LOCKED') return true
  const message = (error as { message?: unknown }).message
  return typeof message === 'string' && /\bPRIVATE_LOCKED\b/.test(message)
}

/** Session fields the server withholds from a locked connection, and the client drops on relock. */
export interface PrivateSessionContent {
  isPrivate?: boolean
  name?: string
  preview?: string
  /** Set by the server on a redacted private session (see `Session.privateLocked`). */
  privateLocked?: boolean
}

/**
 * A private session as a locked connection sees it: the server marks it `privateLocked` and leaves
 * out its name and preview.
 */
export function isRedactedPrivateSession(session: PrivateSessionContent): boolean {
  return session.privateLocked === true
}

/**
 * Merge a session from the server over the one already in memory. A redacted copy (sent while
 * this connection was locked, e.g. a refresh that was already in flight when the PIN was entered)
 * never replaces a name or preview the window already has; a real copy always wins. Nothing is
 * kept once Private is locked again, because relocking drops them (see `redactPrivateSession`).
 */
export function mergePrivateSessionContent<T extends PrivateSessionContent>(incoming: T, existing: PrivateSessionContent | null | undefined): T {
  if (!existing || !isRedactedPrivateSession(incoming)) return incoming
  if (existing.name === undefined && existing.preview === undefined) return incoming
  return {
    ...incoming,
    privateLocked: undefined,
    name: incoming.name ?? existing.name,
    preview: incoming.preview ?? existing.preview,
  }
}

/** The session without what only an unlocked window may hold. */
export function redactPrivateSession<T extends PrivateSessionContent>(session: T): T {
  if (session.isPrivate !== true) return session
  const { name: _name, preview: _preview, ...rest } = session
  return { ...rest, privateLocked: true } as T
}
