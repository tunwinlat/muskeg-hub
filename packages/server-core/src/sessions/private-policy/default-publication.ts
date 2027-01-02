// Serialize this process's preference writes with default-based session creation.
// This does not claim authority over external writers to the workspace config.
const tails = new Map<string, Promise<void>>()

export async function withPrivateDefaultPublication<T>(workspaceId: string, work: () => Promise<T> | T): Promise<T> {
  const previous = tails.get(workspaceId) ?? Promise.resolve()
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const tail = previous.then(() => held)
  tails.set(workspaceId, tail)
  await previous
  try {
    return await work()
  } finally {
    release()
    if (tails.get(workspaceId) === tail) tails.delete(workspaceId)
  }
}
