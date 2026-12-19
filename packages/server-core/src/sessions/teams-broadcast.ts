/**
 * One `teams:changed` push per team mutation (#39).
 *
 * A mutation through the settings RPCs pushes at once (the user is waiting), and the ConfigWatcher
 * then sees the same file write and pushes again about 100 ms later: every client re-rendered twice.
 * The RPC side records what it pushed; the next watcher push of the same workspace is skipped when it
 * arrives shortly after and carries the same teams. Anything else still goes out: an edit from
 * outside (an agent, a text editor) changes the teams, or arrives after the window, so it is pushed.
 *
 * The payload is compared, not just the timing, because worker-file changes also push `teams:changed`
 * and a watcher event for an unrelated edit must never be swallowed by an earlier RPC push.
 */

/** Longer than the watcher's debounce plus file-event latency; short enough that an unrelated edit isn't masked. */
export const TEAMS_PUSH_DEDUP_WINDOW_MS = 1500

interface PushRecord {
  at: number
  payload: string
}

const lastRpcPush = new Map<string, PushRecord>()

/** An RPC (or worker runtime) write pushed `teams` to the clients of the workspace just now. */
export function recordTeamsPush(workspaceId: string, teams: unknown, now: number = Date.now()): void {
  lastRpcPush.set(workspaceId, { at: now, payload: JSON.stringify(teams) })
}

/**
 * The ConfigWatcher saw `teams` change: true = the RPC push just made already told the clients,
 * skip this one. Consumes the record, so only the first watcher event after an RPC push is skipped.
 */
export function shouldSkipWatcherTeamsPush(workspaceId: string, teams: unknown, now: number = Date.now()): boolean {
  const last = lastRpcPush.get(workspaceId)
  if (!last) return false
  lastRpcPush.delete(workspaceId)
  return now - last.at <= TEAMS_PUSH_DEDUP_WINDOW_MS && last.payload === JSON.stringify(teams)
}
