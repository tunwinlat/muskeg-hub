import type { Message } from '../../../../shared/types'

export type ToolCategory = 'reading' | 'searching' | 'editing' | 'command'
export type LiveProgress = { kind: 'waiting' | 'tool' | 'streaming'; completed?: number; startTime?: number; toolCategory?: ToolCategory }

// Exact provider tool identifiers only. Never expose a name or any tool-provided text.
export function toolCategory(name: string | undefined): ToolCategory | undefined {
  switch (name) {
    case 'Read': case 'read': return 'reading'
    case 'Grep': case 'Glob': case 'grep': case 'find': case 'ls': return 'searching'
    case 'Write': case 'Edit': case 'write': case 'edit': return 'editing'
    case 'Bash': case 'bash': return 'command'
    default: return undefined
  }
}

export function isOlderProgressFragment(scope: ReturnType<typeof progressScope>, latestPromptTime?: number): boolean {
  return !!scope.anchor && scope.anchor.timestamp < (latestPromptTime ?? -Infinity)
}

/** A confirmed prompt is the only safe boundary for attributing transcript activity. */
export function progressScope(messages: readonly Message[]) {
  const sorted = [...messages].sort((a, b) => a.timestamp - b.timestamp)
  let anchor: Message | undefined
  let latestPrompt: Message | undefined
  let tail: Message[] = []
  for (const message of sorted) {
    if (message.role === 'user') {
      if (message.isQueued) continue
      anchor = !message.hidden && !message.isPending ? message : undefined
      if (anchor) latestPrompt = anchor
      tail = []
    } else if (anchor) {
      if (message.role === 'error' || message.role === 'info' || message.role === 'warning' || message.role === 'auth-request' || message.role === 'plan' || (message.role === 'assistant' && !message.isPending && !message.isIntermediate && !message.isStreaming)) {
        anchor = undefined
        tail = []
      } else if (!message.hidden) tail.push(message)
    }
  }
  const key = anchor ? `${anchor.id}:${anchor.timestamp}` : undefined
  // Tool status is persisted and can survive an interruption; streaming is renderer-only.
  const live = tail.some(m => m.role === 'assistant' && m.isStreaming)
  return { anchor, tail, key, live, latestPrompt }
}

export function deriveLiveProgress(scope: ReturnType<typeof progressScope>, observed: boolean): LiveProgress {
  const { anchor, tail, live } = scope
  if (!anchor || (!observed && !live)) return { kind: 'waiting' }
  // Finished calls include failures; the UI does not claim that they succeeded.
  const completed = tail.filter(m => m.role === 'tool' && (m.toolStatus === 'completed' || m.toolStatus === 'error')).length
  const streaming = tail.some(m => m.role === 'assistant' && m.isStreaming)
  const running = tail.findLast(m => m.role === 'tool' && m.toolStatus === 'executing')
  const category = toolCategory(running?.toolName)
  return { kind: streaming ? 'streaming' : running ? 'tool' : 'waiting', completed, startTime: anchor.timestamp, ...(category && !streaming ? { toolCategory: category } : {}) }
}
