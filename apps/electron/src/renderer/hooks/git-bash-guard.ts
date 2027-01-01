import type { GitBashStatus, TransportConnectionState } from '../../shared/types'

type GuardApi = Pick<typeof window.electronAPI, 'getTransportConnectionState' | 'checkGitBash'>
export type GitBashProbe = { kind: 'stale' | 'error' } | { kind: 'ready' | 'remote' | 'unconfirmed'; witness: string } | { kind: 'missing'; status: GitBashStatus; witness: string }

function routeKey(state: TransportConnectionState): string {
  return JSON.stringify([state.status, state.mode, state.url, state.nativeSetupWorkspaceId ?? null, state.nativeSetupAttachment ?? null])
}

/** Git Bash RPCs are local-only in the routed desktop client. Never treat a local result as a remote host check. */
export function createGitBashGuard(api: GuardApi, web: boolean, workspaceId: () => string | null | undefined) {
  let generation = 0
  const witness = (state: TransportConnectionState) => JSON.stringify([routeKey(state), workspaceId() ?? null])
  const isCurrent = async (expected: string): Promise<boolean> => {
    try {
      const state = await api.getTransportConnectionState()
      return state.status === 'connected' && witness(state) === expected
    } catch { return false }
  }
  return {
    invalidate() { generation++ },
    isCurrent,
    async probe(expected?: string): Promise<GitBashProbe> {
      const current = ++generation
      let route: string | undefined
      try {
        const before = await api.getTransportConnectionState()
        if (current !== generation || before.status !== 'connected') return { kind: 'stale' }
        route = witness(before)
        if (expected && expected !== route) return { kind: 'stale' }
        if (web || before.mode !== 'local') return { kind: 'remote', witness: route }
        const workspace = workspaceId()
        if (!workspace || before.nativeSetupWorkspaceId !== workspace || !before.nativeSetupAttachment) return { kind: 'unconfirmed', witness: route }
        const status = await api.checkGitBash()
        const after = await api.getTransportConnectionState()
        if (current !== generation || workspaceId() !== workspace || routeKey(before) !== routeKey(after)) return { kind: 'stale' }
        return status.platform === 'win32' && !status.found ? { kind: 'missing', status, witness: route } : { kind: 'ready', witness: route }
      } catch {
        const expectedRoute = route ?? expected
        if (current !== generation || (expectedRoute && !await isCurrent(expectedRoute)) || current !== generation) return { kind: 'stale' }
        return { kind: 'error' }
      }
    },
  }
}
