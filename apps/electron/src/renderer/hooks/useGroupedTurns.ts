/**
 * useGroupedTurns
 *
 * Groups a session's messages into turns once per render pass and keeps the identity of every
 * turn that did not change, so memoized TurnCards skip re-rendering while only the streaming
 * turn changes. See `reuseUnchangedTurns` in @craft-agent/ui for the equality rules.
 */

import { useMemo, useRef } from 'react'
import { groupMessagesByTurn, type Turn } from '@craft-agent/ui'
import type { Message } from '../../shared/types'

const NO_MESSAGES: Message[] = []

export function useGroupedTurns(
  sessionId: string | undefined,
  messages: Message[] | undefined,
  isProcessing: boolean | undefined,
): Turn[] {
  const previous = useRef<{ sessionId: string | undefined; turns: Turn[] }>({ sessionId, turns: [] })

  return useMemo(() => {
    // Never share across sessions: a reused turnId in another session must not alias.
    const previousTurns = previous.current.sessionId === sessionId ? previous.current.turns : undefined
    const turns = groupMessagesByTurn(messages ?? NO_MESSAGES, { isSessionProcessing: isProcessing, previousTurns })
    previous.current = { sessionId, turns }
    return turns
  }, [sessionId, messages, isProcessing])
}
