import type { Message } from '../../shared/types'

// A second window may have received only the tail of a turn when its first
// transcript arrives. Event-generated tool and assistant IDs are client-local.
export function mergeLiveTranscript(history: Message[], live: Message[], atRequest: Message[] = live): Message[] {
  if (!live.length) return history
  if (!history.length) return live
  const rows = history.slice()
  const byId = new Map<string, number>()
  const tools = new Map<string, number>()
  const responses = new Map<string, number>()
  const requested = new Map(atRequest.map(m => [m.id, m]))
  history.forEach((m, i) => {
    byId.set(m.id, i)
    if (m.role === 'tool' && m.toolUseId) tools.set(m.toolUseId, i)
    if (m.role === 'assistant' && m.turnId && !m.isIntermediate) responses.set(m.turnId, i)
  })
  for (const m of live) {
    let i = byId.get(m.serverMessageId ?? m.id)
    if (i === undefined && m.role === 'tool' && m.toolUseId) i = tools.get(m.toolUseId)
    if (i === undefined && m.role === 'assistant' && m.turnId && !m.isIntermediate) i = responses.get(m.turnId)
    if (i === undefined) rows.push(m)
    else if (m.role === 'user') {
      const previous = requested.get(m.id)
      const changed = previous !== m && (!previous || previous.isQueued !== m.isQueued || previous.timestamp !== m.timestamp || previous.isPending !== m.isPending)
      rows[i] = { ...history[i], id: m.id, serverMessageId: history[i].id, isPending: false,
        ...(changed ? { isQueued: m.isQueued, timestamp: m.timestamp, isPending: m.isPending } : {}) }
    }
    else if (m.role === 'tool' && history[i].toolStatus !== 'completed' && history[i].toolStatus !== 'error') rows[i] = m
  }
  return rows
}
