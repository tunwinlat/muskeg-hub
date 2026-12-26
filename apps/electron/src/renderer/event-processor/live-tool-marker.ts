import type { Message } from '../../shared/types'

// Symbols survive object spreads, but cannot arrive through JSON snapshots or be persisted there.
const liveTool = Symbol('live tool start')
let generation = 0
type MarkedMessage = Message & { [liveTool]?: number }

export function markLiveTool(message: Message): Message {
  return { ...message, ...liveToolStartMarker() } as MarkedMessage
}

export function liveToolStartMarker(): object { return { [liveTool]: generation } }

export function isLiveTool(message: Message): boolean {
  const marker = (message as MarkedMessage)[liveTool]
  return message.role === 'tool' && message.toolStatus === 'executing' && marker === generation
}

export function invalidateLiveTools(): void { generation++ }
