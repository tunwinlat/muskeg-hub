import { useCallback, useEffect, useState } from 'react'
import type { TeamSetupInfo } from '@craft-agent/shared/teams/types'

const EMPTY: TeamSetupInfo = { connections: [], sources: [], skills: [] }

/**
 * Connections (+ models), sources and skills a team profile can use. Loaded when `enabled`
 * turns on (e.g. when an editor opens) so the lists are current.
 */
export function useTeamSetupInfo(workspaceId: string | null | undefined, enabled: boolean): {
  info: TeamSetupInfo
  loading: boolean
  /** The lists have arrived (selects bound to them must wait for this, or they reset their value). */
  loaded: boolean
  /** Why the lists could not be loaded (they are empty then, which is not the same as "none exist") */
  error: string | null
  /** Ask again after a failure */
  retry: () => void
} {
  const [info, setInfo] = useState<TeamSetupInfo>(EMPTY)
  const [loading, setLoading] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!enabled || !workspaceId || typeof window.electronAPI?.getTeamSetupInfo !== 'function') return
    let cancelled = false
    setLoading(true)
    setError(null)
    window.electronAPI.getTeamSetupInfo(workspaceId)
      .then(result => { if (!cancelled) { setInfo(result ?? EMPTY); setLoaded(true) } })
      .catch((err: unknown) => {
        if (cancelled) return
        setInfo(EMPTY)
        setLoaded(true)
        setError(err instanceof Error && err.message ? err.message : String(err))
      })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [workspaceId, enabled, attempt])

  const retry = useCallback(() => setAttempt(n => n + 1), [])

  return { info, loading, loaded, error, retry }
}
