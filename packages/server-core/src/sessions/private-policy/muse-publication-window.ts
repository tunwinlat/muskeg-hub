/** Process-local fence held from before enrollment until publication completes or fails. */
const pending = new Map<string, number>()
const revisions = new Map<string, number>()

export function beginMusePublication(workspaceId: string): () => void {
  if (!workspaceId) throw new Error('Private Muse publication is unavailable')
  revisions.set(workspaceId, (revisions.get(workspaceId) ?? 0) + 1)
  pending.set(workspaceId, (pending.get(workspaceId) ?? 0) + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    revisions.set(workspaceId, (revisions.get(workspaceId) ?? 0) + 1)
    const remaining = (pending.get(workspaceId) ?? 1) - 1
    if (remaining) pending.set(workspaceId, remaining)
    else pending.delete(workspaceId)
  }
}

/** Detect a publication that started and finished during an asynchronous evidence read. */
export function musePublicationRevision(workspaceId: string): number {
  return revisions.get(workspaceId) ?? 0
}

/** PIN disable checks this synchronously immediately before its config write. */
export function musePublicationPending(workspaceId: string): boolean {
  return (pending.get(workspaceId) ?? 0) > 0
}
