import type { Message } from '../../shared/types'

// Reconcile only queue changes made while a snapshot was in flight. Match by
// stable IDs, never by content: distinct submissions may have identical text.
export function reconcileQueueDuringLoad(history: Message[], atRequest: Message[], live: Message[]): Message[] {
  const current = new Map(live.filter(m => m.role === 'user').map(m => [m.id, m]))
  const requested = new Map(atRequest.filter(m => m.role === 'user').map(m => [m.id, m]))
  const removed = new Set<string>()
  const changed = new Map<string, Message>()
  for (const previous of requested.values()) {
    const now = current.get(previous.id)
    const key = previous.serverMessageId ?? previous.id
    if (!now && previous.isQueued) removed.add(key)
    else if (now && (previous.isQueued !== now.isQueued || previous.timestamp !== now.timestamp || previous.isPending !== now.isPending || previous.serverMessageId !== now.serverMessageId)) {
      changed.set(key, now)
      if (now.serverMessageId) changed.set(now.serverMessageId, now)
    }
  }
  for (const now of current.values()) {
    if (!requested.has(now.id)) changed.set(now.serverMessageId ?? now.id, now)
  }
  const rows = history.filter(m => !(m.role === 'user' && m.isQueued && removed.has(m.serverMessageId ?? m.id))).map(m => {
    const now = m.role === 'user' ? changed.get(m.serverMessageId ?? m.id) : undefined
    if (!now) return m
    // Promotion is re-stamped by the server; a later processed snapshot has
    // advanced beyond an earlier queue event. Equal timestamps are ambiguous.
    if (now.isQueued && m.isQueued === false && m.timestamp > now.timestamp) {
      return { ...m, id: now.id, serverMessageId: m.serverMessageId ?? m.id }
    }
    return { ...m, id: now.id, serverMessageId: m.serverMessageId ?? m.id, isQueued: now.isQueued, isPending: now.isPending, timestamp: now.timestamp }
  })
  const ids = new Set(rows.flatMap(m => [m.id, m.serverMessageId ?? m.id]))
  for (const now of current.values()) {
    if (changed.has(now.serverMessageId ?? now.id) && !ids.has(now.id) && !ids.has(now.serverMessageId ?? now.id)) {
      rows.push(now)
      ids.add(now.id)
      if (now.serverMessageId) ids.add(now.serverMessageId)
    }
  }
  return rows
}

// A second window may have received only the tail of a turn when its first
// transcript arrives. Event-generated tool and assistant IDs are client-local.
export function mergeLiveTranscript(history: Message[], live: Message[], atRequest: Message[] = live): Message[] {
  if (!live.length) return reconcileQueueDuringLoad(history, atRequest, live)
  if (!history.length) return live
  const rows = history.slice()
  const byId = new Map<string, number>()
  const tools = new Map<string, number>()
  const responses = new Map<string, number>()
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
      rows[i] = { ...history[i], id: m.id, serverMessageId: history[i].id, isPending: false }
    }
    else if (m.role === 'tool' && history[i].toolStatus !== 'completed' && history[i].toolStatus !== 'error') rows[i] = m
  }
  return reconcileQueueDuringLoad(rows, atRequest, live)
}
