import type { GitBashStatus, TransportConnectionState } from '../../shared/types'

type GuardApi = Pick<typeof window.electronAPI, 'getTransportConnectionState' | 'checkGitBash'>
export type GitBashProbe = { kind: 'ready' | 'remote' | 'unconfirmed' | 'stale' | 'error' } | { kind: 'missing'; status: GitBashStatus }

function routeKey(state: TransportConnectionState): string {
  return JSON.stringify([state.status, state.mode, state.url, state.nativeSetupWorkspaceId ?? null, state.nativeSetupAttachment ?? null])
}

/** Git Bash RPCs are local-only in the routed desktop client. Never treat a local result as a remote host check. */
export function createGitBashGuard(api: GuardApi, web: boolean, workspaceId: () => string | null | undefined) {
  let generation = 0
  return {
    invalidate() { generation++ },
    async probe(): Promise<GitBashProbe> {
      const current = ++generation
      try {
        const before = await api.getTransportConnectionState()
        if (current !== generation || before.status !== 'connected') return { kind: 'stale' }
        if (web || before.mode !== 'local') return { kind: 'remote' }
        const workspace = workspaceId()
        if (!workspace || before.nativeSetupWorkspaceId !== workspace || !before.nativeSetupAttachment) return { kind: 'unconfirmed' }
        const status = await api.checkGitBash()
        const after = await api.getTransportConnectionState()
        if (current !== generation || workspaceId() !== workspace || routeKey(before) !== routeKey(after)) return { kind: 'stale' }
        return status.platform === 'win32' && !status.found ? { kind: 'missing', status } : { kind: 'ready' }
      } catch {
        return current === generation ? { kind: 'error' } : { kind: 'stale' }
      }
    },
  }
}
