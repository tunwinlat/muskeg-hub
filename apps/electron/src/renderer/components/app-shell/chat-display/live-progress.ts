import type { Message } from '../../../../shared/types'
import { isLiveTool } from '../../../event-processor/live-tool-marker'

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
  let latestPrompt: Message | undefined
  let promptIndex = -1
  let boundary: Message | undefined
  let boundaryIndex = -1
  const after = (message: Message, index: number, previous: Message | undefined, previousIndex: number) =>
    !previous || message.timestamp > previous.timestamp || (message.timestamp === previous.timestamp && index > previousIndex)

  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!
    if (message.role === 'user' && !message.isQueued && !message.hidden && !message.isPending && after(message, index, latestPrompt, promptIndex)) {
      latestPrompt = message
      promptIndex = index
    }
    const isBoundary = (message.role === 'user' && !message.isQueued)
      || message.role === 'error' || message.role === 'info' || message.role === 'warning'
      || message.role === 'auth-request' || message.role === 'plan'
      || (message.role === 'assistant' && !message.isPending && !message.isIntermediate && !message.isStreaming)
    if (isBoundary && after(message, index, boundary, boundaryIndex)) {
      boundary = message
      boundaryIndex = index
    }
  }
  const anchor = boundary?.role === 'user' && !boundary.hidden && !boundary.isPending ? boundary : undefined
  const key = anchor ? `${anchor.id}:${anchor.timestamp}` : undefined
  let live = false
  let completed = 0
  let running: Message | undefined
  let runningIndex = -1
  if (anchor) {
    for (let index = 0; index < messages.length; index++) {
      const message = messages[index]!
      if (message.hidden || !after(message, index, boundary, boundaryIndex)) continue
      // Tool status is persisted and can survive an interruption; streaming is renderer-only.
      if (message.role === 'assistant' && message.isStreaming) live = true
      if (message.role === 'tool') {
        const isLive = isLiveTool(message)
        // Finished calls include failures; the UI does not claim that they succeeded.
        if (message.toolStatus === 'completed' || message.toolStatus === 'error') completed++
        if (isLive && after(message, index, running, runningIndex)) {
          running = message
          runningIndex = index
        }
      }
    }
  }
  return { anchor, key, live, latestPrompt, completed, toolCategory: toolCategory(running?.toolName), running: !!running }
}

export function deriveLiveProgress(scope: ReturnType<typeof progressScope>, observed: boolean): LiveProgress {
  const { anchor, live, completed, running, toolCategory: category } = scope
  if (!anchor || (!observed && !live)) return { kind: 'waiting' }
  return { kind: live ? 'streaming' : running ? 'tool' : 'waiting', completed, startTime: anchor.timestamp, ...(category && !live ? { toolCategory: category } : {}) }
}
