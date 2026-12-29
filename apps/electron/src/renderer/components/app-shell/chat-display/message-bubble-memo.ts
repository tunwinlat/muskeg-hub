import type { MessageBubbleProps } from './MessageBubble'

export function messageBubblePropsEqual(prev: MessageBubbleProps, next: MessageBubbleProps) {
  // Always re-render streaming messages (content is changing)
  if (prev.message.isStreaming || next.message.isStreaming) {
    return false
  }
  // Skip re-render if key props unchanged
  return (
    prev.message.id === next.message.id &&
    prev.message.content === next.message.content &&
    prev.message.role === next.message.role &&
    prev.message.isQueued === next.message.isQueued &&
    prev.message.teamReport?.fromSessionId === next.message.teamReport?.fromSessionId &&
    prev.message.teamReport?.outcome === next.message.teamReport?.outcome &&
    prev.sessionId === next.sessionId &&
    prev.compactMode === next.compactMode
  )
}
