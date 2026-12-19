import { atom, useAtomValue, useSetAtom } from 'jotai'
import { useCallback, useEffect } from 'react'
import type { AgentTeam } from '@craft-agent/shared/teams/types'

/** Agent Teams of each workspace (workspaceId → teams), kept current by `useTeams`. */
export const teamsByWorkspaceAtom = atom<ReadonlyMap<string, AgentTeam[]>>(new Map())

/** Where a workspace's team list stands: no entry = nobody asked yet. */
export interface TeamsLoad {
  status: 'loading' | 'ready' | 'error'
  /** The failure, when `status` is 'error' */
  error?: string
}

export const teamsLoadByWorkspaceAtom = atom<ReadonlyMap<string, TeamsLoad>>(new Map())

const EMPTY: AgentTeam[] = []

// ── One shared `teams:changed` subscription ─────────────────────────────────
//
// Every reader (session-list badges, the chat header's picker, the activity strip, the settings
// page) shares the atoms, so they share one subscription too: opened by the first mounted reader,
// closed when the last one unmounts. A push carries the workspace id, so one listener covers every
// workspace this window shows. It keeps badges current with no chat or settings page mounted.

type Apply = (workspaceId: string, teams: AgentTeam[]) => void
let subscribers = 0
let unsubscribe: (() => void) | undefined
let applyPush: Apply | undefined
/** Workspaces whose first list request is in flight (one request per workspace, however many readers). */
const requested = new Set<string>()

/** Exported for tests; components use `useTeamsState`. */
export function acquireTeamsSubscription(apply: Apply): () => void {
  applyPush = apply
  subscribers++
  // Also covers a bridge that wasn't ready at the first acquire: the next reader tries again
  if (!unsubscribe) {
    unsubscribe = window.electronAPI?.onTeamsChanged?.((workspaceId, teams) => applyPush?.(workspaceId, teams))
  }
  let released = false
  return () => {
    // Releasing twice must not take a count that belongs to another reader
    if (released) return
    released = true
    if (--subscribers === 0) {
      unsubscribe?.()
      unsubscribe = undefined
      applyPush = undefined
    }
  }
}

/** Active `teams:changed` subscriptions (1 while any reader is mounted); exported for tests. */
export function teamsSubscriptionCount(): number {
  return unsubscribe ? 1 : 0
}

export interface TeamsState {
  teams: AgentTeam[]
  /** No answer yet (nobody asked, or the first request is in flight) */
  loading: boolean
  /** The last `listTeams` failure (a failure is not "no teams") */
  error: string | undefined
  /** Ask again (after a failure) */
  reload: () => void
}

/**
 * The workspace's Agent Teams with their load state: loads them once per workspace and follows
 * `teams:changed` pushes. Safe to call from any number of components (they share the atoms and the
 * one subscription).
 */
export function useTeamsState(workspaceId: string | null | undefined): TeamsState {
  const map = useAtomValue(teamsByWorkspaceAtom)
  const loads = useAtomValue(teamsLoadByWorkspaceAtom)
  const setMap = useSetAtom(teamsByWorkspaceAtom)
  const setLoads = useSetAtom(teamsLoadByWorkspaceAtom)

  const put = useCallback((id: string, teams: AgentTeam[]) => {
    setMap(prev => new Map(prev).set(id, teams))
    setLoads(prev => new Map(prev).set(id, { status: 'ready' }))
  }, [setMap, setLoads])

  const load = useCallback((id: string) => {
    if (requested.has(id)) return
    if (typeof window.electronAPI?.listTeams !== 'function') {
      setLoads(prev => new Map(prev).set(id, { status: 'ready' }))
      return
    }
    requested.add(id)
    setLoads(prev => new Map(prev).set(id, { status: 'loading' }))
    window.electronAPI.listTeams(id)
      .then(teams => {
        // A push that arrived while this was in flight is newer: keep it
        setMap(prev => (prev.has(id) ? prev : new Map(prev).set(id, teams)))
        setLoads(prev => new Map(prev).set(id, { status: 'ready' }))
      })
      .catch((error: unknown) => {
        setLoads(prev => (prev.get(id)?.status === 'ready' ? prev : new Map(prev).set(id, {
          status: 'error',
          error: error instanceof Error ? error.message : String(error),
        })))
      })
      .finally(() => { requested.delete(id) })
  }, [setMap, setLoads])

  useEffect(() => acquireTeamsSubscription(put), [put])

  const status = workspaceId ? loads.get(workspaceId)?.status : undefined
  useEffect(() => {
    if (workspaceId && status === undefined) load(workspaceId)
  }, [workspaceId, status, load])

  const reload = useCallback(() => {
    if (!workspaceId) return
    // The old list stays shown while the retry is in flight; only the failure is replaced
    setLoads(prev => new Map(prev).set(workspaceId, { status: 'loading' }))
    load(workspaceId)
  }, [workspaceId, setLoads, load])

  const current = workspaceId ? loads.get(workspaceId) : undefined
  return {
    teams: (workspaceId && map.get(workspaceId)) || EMPTY,
    loading: !!workspaceId && (current === undefined || current.status === 'loading'),
    error: current?.status === 'error' ? (current.error || 'Unknown error') : undefined,
    reload,
  }
}

/** The workspace's teams (see `useTeamsState` for the load state). */
export function useTeams(workspaceId: string | null | undefined): AgentTeam[] {
  return useTeamsState(workspaceId).teams
}
