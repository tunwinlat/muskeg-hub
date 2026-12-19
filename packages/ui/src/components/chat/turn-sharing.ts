/**
 * turn-sharing.ts
 *
 * Structural sharing for the output of `groupMessagesByTurn`.
 *
 * `groupMessagesByTurn` rebuilds every `Turn` (and every `ActivityItem` inside it) on each call,
 * so after a single streamed delta every `TurnCard` receives brand-new `activities` / `response`
 * objects and its memo comparator (which compares those by identity) bails out. This module
 * reuses the previous call's object for every turn whose content did not change, so only the
 * turn that actually changed gets new identities.
 *
 * Equality is verified field by field before anything is reused, so a wrong match key can only
 * cost a missed reuse, never a stale turn.
 */

import type { Turn, AssistantTurn } from './turn-utils'

/** Shallow equality for flat records (own enumerable keys compared with Object.is). */
function shallowEqualRecord(a: object, b: object): boolean {
  if (a === b) return true
  const ak = Object.keys(a) as (keyof typeof a)[]
  const bk = Object.keys(b)
  if (ak.length !== bk.length) return false
  for (const k of ak) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false
    if (!Object.is(a[k], (b as typeof a)[k])) return false
  }
  return true
}

function shallowEqualList(a: readonly object[] | undefined, b: readonly object[] | undefined): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (!shallowEqualRecord(a[i]!, b[i]!)) return false
  }
  return true
}

function assistantTurnsEqual(a: AssistantTurn, b: AssistantTurn): boolean {
  if (
    a.turnId !== b.turnId
    || a.isStreaming !== b.isStreaming
    || a.isComplete !== b.isComplete
    || a.timestamp !== b.timestamp
    || a.intent !== b.intent
  ) return false
  if (a.response !== b.response) {
    if (!a.response || !b.response || !shallowEqualRecord(a.response, b.response)) return false
  }
  return shallowEqualList(a.activities, b.activities) && shallowEqualList(a.todos, b.todos)
}

/** True when two turns render identically (message / activity fields are compared shallowly). */
export function turnsEqual(a: Turn, b: Turn): boolean {
  if (a === b) return true
  if (a.type !== b.type) return false
  if (a.type === 'assistant') return assistantTurnsEqual(a, b as AssistantTurn)
  return a.timestamp === b.timestamp && shallowEqualRecord(a.message, (b as typeof a).message)
}

/** Match key. Not required to be unique: equality is verified before reuse. */
function turnMatchKey(turn: Turn): string {
  if (turn.type !== 'assistant') return `${turn.type}:${turn.message.id}`
  const anchor = turn.activities[0]?.id ?? turn.response?.messageId ?? ''
  return `assistant:${turn.turnId}:${turn.timestamp}:${anchor}`
}

/**
 * Return `next` with every turn that is equal to one in `previous` replaced by the previous
 * object. When nothing changed at all, `previous` itself is returned (same array identity).
 * `next` is not mutated.
 */
export function reuseUnchangedTurns(next: Turn[], previous: readonly Turn[] | undefined): Turn[] {
  if (!previous || previous.length === 0) return next

  const byKey = new Map<string, Turn>()
  for (const turn of previous) byKey.set(turnMatchKey(turn), turn)

  let allReused = next.length === previous.length
  const result = next.map((turn, i) => {
    const prev = byKey.get(turnMatchKey(turn))
    if (prev && turnsEqual(prev, turn)) {
      if (previous[i] !== prev) allReused = false
      return prev
    }
    allReused = false
    return turn
  })
  return allReused ? (previous as Turn[]) : result
}

/**
 * For each turn, whether a user turn comes after it. One backwards pass, O(n); the previous
 * `turns.slice(index + 1).some(...)` per turn was O(n^2) over the mounted turns.
 */
export function computeHasUserTurnAfter(turns: readonly Pick<Turn, 'type'>[]): boolean[] {
  const flags = new Array<boolean>(turns.length)
  let userAfter = false
  for (let i = turns.length - 1; i >= 0; i--) {
    flags[i] = userAfter
    if (turns[i]!.type === 'user') userAfter = true
  }
  return flags
}

/**
 * For each turn, whether it belongs to the latest response: it is the last turn, or no user turn
 * follows it (drives Accept Plan button visibility).
 */
export function computeIsLastResponse(turns: readonly Pick<Turn, 'type'>[]): boolean[] {
  return computeHasUserTurnAfter(turns).map(userAfter => !userAfter)
}
