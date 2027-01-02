export function forwardHandoffAbort(source: AbortSignal | undefined, target: AbortController): () => void {
  if (!source) return () => {}
  const abort = () => target.abort()
  source.addEventListener('abort', abort, { once: true })
  if (source.aborted) abort()
  return () => source.removeEventListener('abort', abort)
}

/** Bound the caller's wait without implying that the underlying work has drained. */
export async function raceHandoffDeadline<T>(
  work: Promise<T>, controller: AbortController, deadlineMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort!: () => void
  const deadline = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error('Handoff summary cancelled'))
    controller.signal.addEventListener('abort', onAbort, { once: true })
    if (controller.signal.aborted) onAbort()
    timer = setTimeout(() => {
      reject(new Error('Handoff summary timed out'))
      controller.abort()
    }, deadlineMs)
  })
  try {
    return await Promise.race([work, deadline])
  } finally {
    clearTimeout(timer)
    controller.signal.removeEventListener('abort', onAbort)
  }
}
