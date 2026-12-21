/**
 * Private sessions: server-side enforcement of the workspace PIN (#14, #13).
 *
 * The PIN used to be checked only in the client. This module holds the one place the server
 * decides whether a connection may see a private session:
 *
 * - `PrivateUnlockStore`: per-connection unlock state. `workspacePrivate:unlock` with the right
 *   PIN unlocks Private for (connection, workspace) for `PRIVATE_UNLOCK_TTL_MS`, refreshed each
 *   time the connection reaches a private session (sliding, but never past `PRIVATE_UNLOCK_MAX_LIFETIME_MS`
 *   after the PIN entry): a session RPC, or a file read inside
 *   an unlocked private session's folder (an open session's images and attachments). `workspacePrivate:lock` clears it;
 *   disabling Private or changing the PIN clears it for every connection of the workspace; a
 *   connection that is gone for good (past the transport's reconnect window) is forgotten.
 * - `canSeeSession`: the visibility predicate. Every RPC check below goes through it.
 * - `assertCanSeeSession` / `privateLockedError`: refuse with the `PRIVATE_LOCKED` transport code.
 * - `redactPrivateSession`: what a locked connection gets instead of a private session's metadata.
 * - `isPathInLockedPrivateSession`: file RPCs must not read a locked private session's folder.
 *
 * Connections are keyed by the transport's `clientId` (one per renderer window / web tab), which
 * survives a transient reconnect inside the reconnect window. The state is in memory only: a
 * server restart locks everything again.
 *
 * Internal callers without a PIN context use the persisted visibility flag directly.
 */

import { realpathSync } from 'node:fs'
import { join, normalize, sep } from 'node:path'
import { CodedError, isPrivateSession, type BrowserInstanceInfo, type Session } from '@craft-agent/shared/protocol'
import { getWorkspaces } from '@craft-agent/shared/config'
import { assertSessionArtifactReadable } from '../handlers/file-access'
import { isTaskPrivate, listPrivateTaskSlugs, taskDir, tasksRoot } from '@craft-agent/shared/tasks'

/** How long an unlock lasts without use. Sliding: refreshed whenever the connection reaches a private session. */
export const PRIVATE_UNLOCK_TTL_MS = 30 * 60_000

/**
 * Absolute cap on one unlock, measured from the PIN entry. Sliding alone never ends for a window
 * that keeps using a private session, so after this long the PIN is asked again.
 */
export const PRIVATE_UNLOCK_MAX_LIFETIME_MS = 12 * 60 * 60_000

/**
 * The message every guarded RPC refuses with. It starts with the code itself because Electron's
 * contextBridge drops custom Error properties (`err.code`) on the way to the renderer; the client
 * checks `err.code === 'PRIVATE_LOCKED'` first, then `/\bPRIVATE_LOCKED\b/` in the message.
 */
export const PRIVATE_LOCKED_MESSAGE = 'PRIVATE_LOCKED: This session is private. Unlock the Private list to open it.'

export function privateLockedError(): CodedError {
  return new CodedError('PRIVATE_LOCKED', PRIVATE_LOCKED_MESSAGE)
}

/** Who is asking: the connection of the RPC (RequestContext.clientId). */
export interface PrivateViewer {
  clientId: string
}

/** The fields of a session the predicate needs. */
export interface PrivateSessionRef {
  isPrivate?: boolean
  workspaceId: string
}

export class PrivateUnlockStore {
  /** clientId → workspaceId → sliding expiry and absolute deadline (epoch ms) */
  private readonly unlocks = new Map<string, Map<string, { expiresAt: number; hardDeadline: number }>>()

  constructor(
    private readonly now: () => number = Date.now,
    readonly ttlMs: number = PRIVATE_UNLOCK_TTL_MS,
    readonly maxLifetimeMs: number = PRIVATE_UNLOCK_MAX_LIFETIME_MS,
  ) {}

  /** The connection entered the right PIN for the workspace. */
  unlock(clientId: string, workspaceId: string): void {
    if (!clientId || !workspaceId) return
    this.sweep()
    let byWorkspace = this.unlocks.get(clientId)
    if (!byWorkspace) {
      byWorkspace = new Map()
      this.unlocks.set(clientId, byWorkspace)
    }
    const now = this.now()
    byWorkspace.set(workspaceId, { expiresAt: now + Math.min(this.ttlMs, this.maxLifetimeMs), hardDeadline: now + this.maxLifetimeMs })
  }

  /** The connection locked Private again (workspacePrivate:lock). */
  lock(clientId: string, workspaceId: string): void {
    const byWorkspace = this.unlocks.get(clientId)
    if (!byWorkspace) return
    byWorkspace.delete(workspaceId)
    if (byWorkspace.size === 0) this.unlocks.delete(clientId)
  }

  /** Every connection loses its unlock for the workspace (PIN changed, Private turned off). */
  lockWorkspace(workspaceId: string): void {
    for (const [clientId, byWorkspace] of this.unlocks) {
      byWorkspace.delete(workspaceId)
      if (byWorkspace.size === 0) this.unlocks.delete(clientId)
    }
  }

  /** The connection is gone for good (not a transient reconnect). */
  forgetClient(clientId: string): void {
    this.unlocks.delete(clientId)
  }

  /** Whether the connection has an unexpired unlock for the workspace. Expired entries are dropped here. */
  isUnlocked(clientId: string, workspaceId: string): boolean {
    const byWorkspace = this.unlocks.get(clientId)
    const entry = byWorkspace?.get(workspaceId)
    if (entry === undefined) return false
    if (this.now() >= entry.expiresAt) {
      this.lock(clientId, workspaceId)
      return false
    }
    return true
  }

  /** Whether the connection has an unexpired unlock for any workspace. Expired entries are dropped here. */
  hasLiveUnlock(clientId: string): boolean {
    const byWorkspace = this.unlocks.get(clientId)
    if (!byWorkspace) return false
    for (const workspaceId of [...byWorkspace.keys()]) {
      if (this.isUnlocked(clientId, workspaceId)) return true
    }
    return false
  }

  /** Slide the TTL of a live unlock (no-op when locked or expired: never unlocks). */
  touch(clientId: string, workspaceId: string): void {
    if (!this.isUnlocked(clientId, workspaceId)) return
    const entry = this.unlocks.get(clientId)!.get(workspaceId)!
    entry.expiresAt = Math.min(this.now() + this.ttlMs, entry.hardDeadline)
  }

  /** Drop expired entries (optional; reads already ignore them). */
  sweep(): void {
    const now = this.now()
    for (const [clientId, byWorkspace] of this.unlocks) {
      for (const [workspaceId, entry] of byWorkspace) {
        if (now >= entry.expiresAt) byWorkspace.delete(workspaceId)
      }
      if (byWorkspace.size === 0) this.unlocks.delete(clientId)
    }
  }

  /** For tests and diagnostics. */
  size(): number {
    let n = 0
    for (const byWorkspace of this.unlocks.values()) n += byWorkspace.size
    return n
  }

  clear(): void {
    this.unlocks.clear()
  }
}

/** The process-wide store the RPC handlers use (HandlerDeps.privateUnlocks overrides it in tests). */
export const privateUnlocks = new PrivateUnlockStore()

/**
 * THE visibility predicate: a non-private session is visible to every connection; a private one only
 * to a connection with an unexpired unlock for the session's workspace.
 */
export function canSeeSession(
  viewer: PrivateViewer,
  session: PrivateSessionRef,
  store: PrivateUnlockStore = privateUnlocks,
): boolean {
  if (!isPrivateSession(session)) return true
  return store.isUnlocked(viewer.clientId, session.workspaceId)
}

/**
 * Throw `PRIVATE_LOCKED` unless the viewer can see the session; on success with a private session,
 * slide the unlock's TTL. A missing session (null) passes: the guarded call reports "not found" itself.
 */
export function assertCanSeeSession(
  viewer: PrivateViewer,
  session: PrivateSessionRef | null | undefined,
  store: PrivateUnlockStore = privateUnlocks,
): void {
  if (!session) return
  if (!canSeeSession(viewer, session, store)) throw privateLockedError()
  if (session.isPrivate === true) store.touch(viewer.clientId, session.workspaceId)
}

/**
 * Fields a redacted private session keeps. Allowlist, so a field added to Session later is
 * redacted by default. Each kept field is identity or list mechanics, none is derived from the
 * conversation:
 * - id, workspaceId, workspaceName: identity (the id is needed to address the session after unlock)
 * - isPrivate, privateLocked: the locked placeholder
 * - messages ([]), isProcessing, lastMessageAt, createdAt: shape and sort order of the list
 * - hidden, isArchived, archivedAt, parentSessionId: which bucket/tree position (keeps a hidden
 *   mini session or an archived one out of lists the same way as before)
 * - hasUnread: an indicator for the locked placeholder in the Private list
 */
const REDACTED_SESSION_KEEP = [
  'id', 'workspaceId', 'workspaceName', 'isProcessing', 'lastMessageAt', 'createdAt',
  'hidden', 'isArchived', 'archivedAt', 'parentSessionId', 'hasUnread',
] as const satisfies ReadonlyArray<keyof Session>

/** A private session as a locked connection sees it: content-derived fields removed. */
export function redactPrivateSession(session: Session): Session {
  const redacted: Record<string, unknown> = {}
  for (const key of REDACTED_SESSION_KEEP) {
    if (session[key] !== undefined) redacted[key] = session[key]
  }
  return {
    ...redacted,
    id: session.id,
    workspaceId: session.workspaceId,
    workspaceName: session.workspaceName,
    messages: [],
    isProcessing: session.isProcessing === true,
    lastMessageAt: session.lastMessageAt ?? 0,
    isPrivate: true,
    privateLocked: true,
  }
}

/**
 * What a locked connection still learns about a browser pane of a private session (#51): the fields
 * that locate it, never anything from the page. Everything else is replaced by `LOCKED_BROWSER_BLANK`.
 * - id, workspaceId: the pane's identity and the renderer's per-workspace tab filter (opaque ids)
 * - boundSessionId, ownerSessionId, ownerType: which session the pane belongs to. The session id is
 *   already public through the redacted session list; the renderer files the pane under it
 * - isVisible: whether the pane window is shown (window state, not page state)
 */
export const LOCKED_BROWSER_KEEP = [
  'id', 'workspaceId', 'boundSessionId', 'ownerSessionId', 'ownerType', 'isVisible',
] as const satisfies ReadonlyArray<keyof BrowserInstanceInfo>

/**
 * The locked value of every other field. Page content (url, title, favicon, themeColor) and
 * activity derived from it (loading and history state, whether the agent is driving the page) are
 * blanked rather than dropped, so the object still has the shape a renderer expects.
 */
export const LOCKED_BROWSER_BLANK = {
  url: 'about:blank', title: '', favicon: null, themeColor: null,
  isLoading: false, canGoBack: false, canGoForward: false, agentControlActive: false,
} as const satisfies Partial<BrowserInstanceInfo>

// Adding a key to `BrowserInstanceInfo` without putting it in one of the two lists above fails to
// compile here, so a new field can't reach a locked connection by default.
type UnclassifiedBrowserKeys = Exclude<
  keyof BrowserInstanceInfo, typeof LOCKED_BROWSER_KEEP[number] | keyof typeof LOCKED_BROWSER_BLANK>
const _everyBrowserKeyClassified: [UnclassifiedBrowserKeys] extends [never] ? true : UnclassifiedBrowserKeys = true
void _everyBrowserKeyClassified

/** A browser pane of a private session as a locked connection sees it: built from the keep-list. */
export function redactBrowserPaneInfo(info: BrowserInstanceInfo): BrowserInstanceInfo {
  const kept: Record<string, unknown> = {}
  for (const key of LOCKED_BROWSER_KEEP) {
    if (info[key] !== undefined) kept[key] = info[key]
  }
  return { ...kept, ...LOCKED_BROWSER_BLANK } as unknown as BrowserInstanceInfo
}

/** The session as this viewer may receive it: unchanged when visible, redacted otherwise. */
export function sessionForViewer<T extends Session | null | undefined>(
  viewer: PrivateViewer,
  session: T,
  store: PrivateUnlockStore = privateUnlocks,
): T {
  if (!session || canSeeSession(viewer, session, store)) return session
  return redactPrivateSession(session) as T
}

const caseInsensitiveFs = process.platform === 'darwin' || process.platform === 'win32'

function canonical(path: string): string {
  let resolved = normalize(path)
  try {
    resolved = realpathSync.native(resolved)
  } catch {
    // Not on disk (yet): compare the normalized path
  }
  return caseInsensitiveFs ? resolved.toLowerCase() : resolved
}

function isInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep)
}

/**
 * Whether `path` is inside the folder of a private session the viewer has not unlocked.
 * Sessions come from `SessionManager.getSessions()` (they carry `sessionFolderPath`). Both sides
 * are realpath'd so a symlinked workspace root can't slip past.
 */
export function isPathInLockedPrivateSession(
  viewer: PrivateViewer,
  path: string,
  sessions: ReadonlyArray<Pick<Session, 'isPrivate' | 'workspaceId' | 'sessionFolderPath'>>,
  store: PrivateUnlockStore = privateUnlocks,
): boolean {
  if (!path) return false
  let target: string | null = null
  for (const session of sessions) {
    if (session.isPrivate !== true || !session.sessionFolderPath) continue
    if (canSeeSession(viewer, session, store)) continue
    target ??= canonical(path)
    const folder = canonical(session.sessionFolderPath)
    const raw = caseInsensitiveFs ? normalize(session.sessionFolderPath).toLowerCase() : normalize(session.sessionFolderPath)
    if (isInside(target, folder) || isInside(target, raw)) return true
  }
  return false
}

/**
 * Canonical folders of the private sessions the viewer hasn't unlocked, for checking many paths
 * at once (`isInsideAnyFolder`). Each folder is listed as realpath and as given.
 */
export function lockedPrivateSessionFolders(
  viewer: PrivateViewer,
  sessions: ReadonlyArray<Pick<Session, 'isPrivate' | 'workspaceId' | 'sessionFolderPath'>>,
  store: PrivateUnlockStore = privateUnlocks,
): string[] {
  const folders = new Set<string>()
  for (const session of sessions) {
    if (session.isPrivate !== true || !session.sessionFolderPath) continue
    if (canSeeSession(viewer, session, store)) continue
    folders.add(canonical(session.sessionFolderPath))
    folders.add(caseInsensitiveFs ? normalize(session.sessionFolderPath).toLowerCase() : normalize(session.sessionFolderPath))
  }
  return [...folders]
}

/** Canonical form of a path for `isInsideAnyFolder` (realpath when it exists, case-folded where the FS is). */
export function canonicalPath(path: string): string {
  return canonical(path)
}

/**
 * Lexical form only (normalize + case-fold, no realpath): for paths built under an already
 * canonical base, where a per-entry realpath would be too slow (e.g. walking a tree).
 */
export function foldPath(path: string): string {
  return caseInsensitiveFs ? normalize(path).toLowerCase() : normalize(path)
}

/** Whether a canonical path (see `canonicalPath`) is one of the folders or inside one. */
export function isInsideAnyFolder(canonicalTarget: string, folders: ReadonlyArray<string>): boolean {
  return folders.some(folder => isInside(canonicalTarget, folder))
}

/** Whether an error is the PRIVATE_LOCKED refusal (handlers that wrap errors must rethrow it as is). */
export function isPrivateLockedError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'PRIVATE_LOCKED'
}

/** Throw `PRIVATE_LOCKED` when `path` is inside a private session folder the viewer hasn't unlocked. */
export function assertPathVisible(
  viewer: PrivateViewer,
  path: string,
  sessions: ReadonlyArray<Pick<Session, 'isPrivate' | 'workspaceId' | 'sessionFolderPath'>>,
  store: PrivateUnlockStore = privateUnlocks,
): void {
  if (isPathInLockedPrivateSession(viewer, path, sessions, store)) throw privateLockedError()
}

/** What the async guards need from the session manager. */
export interface PrivateSessionSource {
  waitForSessionsLoaded(): Promise<void>
  getSessions(): Array<Pick<Session, 'isPrivate' | 'workspaceId' | 'sessionFolderPath'>>
  getPendingBranchFolders?(): string[]
}

function pendingFolders(source: PrivateSessionSource): string[] {
  return (source.getPendingBranchFolders?.() ?? []).flatMap(folder => [canonical(folder), foldPath(folder)])
}

/** Check the current pending set, including branches registered after enumeration started. */
export function isPendingBranchPath(path: string, source: PrivateSessionSource): boolean {
  const folders = pendingFolders(source)
  if (!folders.length) return false
  return isInsideAnyFolder(canonical(path), folders) || isInsideAnyFolder(foldPath(path), folders)
}

/**
 * Whether the session map is loaded, so the guards can tell which sessions are private. Before the
 * background load finishes the map is empty and every check would pass; callers wait for it, and
 * fail closed if loading failed (the map stays incomplete).
 */
export async function sessionsLoaded(source: Pick<PrivateSessionSource, 'waitForSessionsLoaded'>): Promise<boolean> {
  try {
    await source.waitForSessionsLoaded()
    return true
  } catch {
    return false
  }
}

/**
 * Folders a viewer must not read from: the private session folders it hasn't unlocked, or, when
 * the session map couldn't be loaded, every workspace's whole sessions folder (fail closed).
 */
export async function lockedFoldersFor(
  viewer: PrivateViewer,
  source: PrivateSessionSource,
  store: PrivateUnlockStore = privateUnlocks,
): Promise<string[]> {
  if (!await sessionsLoaded(source)) return [...failClosedFolders(), ...pendingFolders(source)]
  const folders = lockedPrivateSessionFolders(viewer, source.getSessions(), store)
  folders.push(...pendingFolders(source))
  for (const workspace of getWorkspaces()) {
    if (store.isUnlocked(viewer.clientId, workspace.id)) continue
    for (const slug of listPrivateTaskSlugs(workspace.rootPath)) {
      const folder = taskDir(workspace.rootPath, slug)
      folders.push(canonical(folder), foldPath(folder))
    }
  }
  return folders
}

/** Every workspace's whole sessions folder: what a viewer may not read from while the session map is unknown. */
function failClosedFolders(): string[] {
  const folders: string[] = []
  for (const workspace of getWorkspaces()) {
    const sessionsDir = join(workspace.rootPath, 'sessions')
    const tasksDir = tasksRoot(workspace.rootPath)
    folders.push(canonical(sessionsDir), foldPath(sessionsDir), canonical(tasksDir), foldPath(tasksDir))
  }
  return folders
}

/**
 * The workspaces whose private session folders (unlocked by this viewer) contain `path`.
 * Only sessions the viewer can see are looked at, so this never widens access: it tells which
 * unlock a file read belongs to, so the read can keep that unlock alive. The lexical match runs
 * first (no filesystem call); the realpath of a folder is taken only when it misses, to still
 * match a path reached through a symlink or a symlinked workspace root.
 */
function unlockedWorkspacesContaining(
  viewer: PrivateViewer,
  path: string,
  canonicalTarget: string,
  sessions: ReadonlyArray<Pick<Session, 'isPrivate' | 'workspaceId' | 'sessionFolderPath'>>,
  store: PrivateUnlockStore,
): Set<string> {
  const workspaces = new Set<string>()
  const lexicalTarget = foldPath(path)
  for (const session of sessions) {
    if (session.isPrivate !== true || !session.sessionFolderPath) continue
    if (workspaces.has(session.workspaceId) || !canSeeSession(viewer, session, store)) continue
    if (
      isInsideAnyFolder(lexicalTarget, [foldPath(session.sessionFolderPath)]) ||
      isInsideAnyFolder(canonicalTarget, [canonical(session.sessionFolderPath)])
    ) {
      workspaces.add(session.workspaceId)
    }
  }
  return workspaces
}

/**
 * Throw `PRIVATE_LOCKED` when `path` is inside a folder from `lockedFoldersFor`.
 *
 * A read inside a private session the viewer has unlocked slides that unlock's TTL, like a session
 * RPC does (`assertCanSeeSession`): the images and attachments of an open private session load
 * through these file RPCs, and without the slide the unlock lapsed under a session that was still
 * on screen, so its images failed with PRIVATE_LOCKED while its other calls still worked. Sliding
 * never unlocks (`touch`), and only a path inside one of the viewer's own unlocked folders slides it.
 */
export async function assertPathReadable(
  viewer: PrivateViewer,
  path: string,
  source: PrivateSessionSource,
  store: PrivateUnlockStore = privateUnlocks,
): Promise<void> {
  if (!path) return
  const loaded = await sessionsLoaded(source)
  const sessions = loaded ? source.getSessions() : []
  const folders = loaded ? lockedPrivateSessionFolders(viewer, sessions, store) : failClosedFolders()
  folders.push(...pendingFolders(source))
  const target = canonical(path)
  const lexical = foldPath(path)
  if (folders.length > 0 && (isInsideAnyFolder(target, folders) || isInsideAnyFolder(lexical, folders))) throw privateLockedError()
  assertSessionArtifactReadable(path)
  if (target !== lexical) assertSessionArtifactReadable(target)
  // Task artifacts are stored beside sessions, including after the orchestrator is deleted.
  // Ordinary attachment and image reads do not scan workspace task directories.
  const taskSegment = `${sep}tasks${sep}`
  if (loaded && (lexical.includes(taskSegment) || target.includes(taskSegment))) {
    for (const workspace of getWorkspaces()) {
      const tasks = tasksRoot(workspace.rootPath)
      for (const [candidate, root] of [[lexical, foldPath(tasks)], [target, canonical(tasks)]] as const) {
        if (!candidate.startsWith(root + sep)) continue
        const slug = candidate.slice(root.length + 1).split(sep, 1)[0]!
        if (isTaskPrivate(workspace.rootPath, slug)) {
          assertCanSeeSession(viewer, { workspaceId: workspace.id, isPrivate: true }, store)
        }
      }
    }
  }
  // Nothing to slide unless this connection has a live unlock somewhere
  if (!loaded || !store.hasLiveUnlock(viewer.clientId)) return
  for (const workspaceId of unlockedWorkspacesContaining(viewer, path, target, sessions, store)) {
    store.touch(viewer.clientId, workspaceId)
  }
}
