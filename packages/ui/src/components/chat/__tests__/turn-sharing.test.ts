import { describe, it, expect } from 'bun:test'
import type { Message } from '@craft-agent/core'
import { groupMessagesByTurn, type AssistantTurn } from '../turn-utils'
import { computeHasUserTurnAfter, computeIsLastResponse, reuseUnchangedTurns } from '../turn-sharing'

let t = 1000
function msg(partial: Partial<Message> & Pick<Message, 'id' | 'role'>): Message {
  return { content: '', timestamp: t++, ...partial } as Message
}
const user = (id: string, content = 'hi') => msg({ id, role: 'user', content })
const tool = (id: string, extra: Partial<Message> = {}) =>
  msg({ id, role: 'tool', toolName: 'Read', toolUseId: `tu-${id}`, toolInput: { path: id }, toolStatus: 'completed', toolResult: 'ok', ...extra })
const answer = (id: string, content: string, extra: Partial<Message> = {}) =>
  msg({ id, role: 'assistant', content, isIntermediate: false, ...extra })

/** user, tool+answer, user, tool+answer */
function conversation(): Message[] {
  return [
    user('u1'), tool('t1'), answer('a1', 'first'),
    user('u2'), tool('t2'), answer('a2', 'second'),
  ]
}

describe('groupMessagesByTurn grouping (unchanged by sharing)', () => {
  it('groups user / tool+answer pairs', () => {
    const turns = groupMessagesByTurn(conversation())
    expect(turns.map(x => x.type)).toEqual(['user', 'assistant', 'user', 'assistant'])
    const a = turns[1] as AssistantTurn
    expect(a.activities).toHaveLength(1)
    expect(a.response?.text).toBe('first')
  })
})

describe('structural sharing', () => {
  it('returns the same array when nothing changed', () => {
    const msgs = conversation()
    const first = groupMessagesByTurn(msgs)
    const second = groupMessagesByTurn([...msgs], { previousTurns: first })
    expect(second).toBe(first)
  })

  it('keeps identity of unchanged turns while a streaming delta only changes the last turn', () => {
    const base = [user('u1'), tool('t1'), answer('a1', 'first'), user('u2')]
    const streaming = answer('a2', 'sec', { isStreaming: true })
    const v1 = groupMessagesByTurn([...base, streaming], { isSessionProcessing: true })
    const delta = { ...streaming, content: 'second so far' }
    const v2 = groupMessagesByTurn([...base, delta], { isSessionProcessing: true, previousTurns: v1 })

    expect(v2).not.toBe(v1)
    expect(v2).toHaveLength(v1.length)
    for (let i = 0; i < v1.length - 1; i++) expect(v2[i]).toBe(v1[i]!)
    const last1 = v1[v1.length - 1] as AssistantTurn
    const last2 = v2[v2.length - 1] as AssistantTurn
    expect(last2).not.toBe(last1)
    expect(last2.response?.text).toBe('second so far')
    // unchanged turns keep the nested objects TurnCard memoises on
    expect((v2[1] as AssistantTurn).activities).toBe((v1[1] as AssistantTurn).activities)
    expect((v2[1] as AssistantTurn).response).toBe((v1[1] as AssistantTurn).response)
  })

  it('returns a new object for a turn whose message changed', () => {
    const msgs = conversation()
    const v1 = groupMessagesByTurn(msgs)
    const changed = msgs.map(m => (m.id === 'a1' ? { ...m, content: 'first (edited)' } : m))
    const v2 = groupMessagesByTurn(changed, { previousTurns: v1 })
    expect(v2[1]).not.toBe(v1[1]!)
    expect((v2[1] as AssistantTurn).response?.text).toBe('first (edited)')
    expect(v2[0]).toBe(v1[0]!)
    expect(v2[2]).toBe(v1[2]!)
    expect(v2[3]).toBe(v1[3]!)
  })

  it('detects a tool activity changing state', () => {
    const running = [user('u1'), tool('t1', { toolStatus: 'pending', toolResult: undefined })]
    const v1 = groupMessagesByTurn(running, { isSessionProcessing: true })
    const done = [running[0]!, { ...running[1]!, toolStatus: 'completed' as const, toolResult: 'ok' }]
    const v2 = groupMessagesByTurn(done, { isSessionProcessing: true, previousTurns: v1 })
    expect(v2[1]).not.toBe(v1[1]!)
    expect((v2[1] as AssistantTurn).activities[0]!.status).toBe('completed')
  })

  it('reuses the old prefix and creates only the new turn when messages are appended', () => {
    const msgs = conversation()
    const v1 = groupMessagesByTurn(msgs)
    const v2 = groupMessagesByTurn([...msgs, user('u3')], { previousTurns: v1 })
    expect(v2).toHaveLength(v1.length + 1)
    v1.forEach((turn, i) => expect(v2[i]).toBe(turn))
  })

  it('reuses turns even when messages are prepended (indices shift)', () => {
    const msgs = conversation()
    const v1 = groupMessagesByTurn(msgs)
    const earlier = [user('u0'), answer('a0', 'zero')].map((m, i) => ({ ...m, timestamp: i }))
    const v2 = groupMessagesByTurn([...earlier, ...msgs], { previousTurns: v1 })
    expect(v2).toHaveLength(v1.length + 2)
    v1.forEach((turn, i) => expect(v2[i + 2]).toBe(turn))
  })

  it('does not reuse turns when isSessionProcessing flips and changes completion', () => {
    // A turn that ends on a tool call is promoted/completed only once processing stops.
    const msgs = [user('u1'), tool('t1')]
    const v1 = groupMessagesByTurn(msgs, { isSessionProcessing: true })
    const v2 = groupMessagesByTurn(msgs, { isSessionProcessing: false, previousTurns: v1 })
    expect((v1[1] as AssistantTurn).isComplete).toBe(false)
    expect((v2[1] as AssistantTurn).isComplete).toBe(true)
    expect(v2[1]).not.toBe(v1[1]!)
    expect(v2[0]).toBe(v1[0]!)
  })

  it('shares equal-by-value user messages that were re-created (viewer path)', () => {
    const v1 = groupMessagesByTurn(conversation())
    const rebuilt = [v1[0], v1[2]].map(turn => (turn as { message: Message }).message)
    const again = groupMessagesByTurn(rebuilt.map(m => ({ ...m })), { previousTurns: v1 })
    expect(again[0]).toBe(v1[0]!)
    expect(again[1]).toBe(v1[2]!)
  })

  it('ignores an unrelated previous list', () => {
    const other = groupMessagesByTurn([user('x1'), answer('x2', 'other')])
    const v = groupMessagesByTurn(conversation(), { previousTurns: other })
    expect(v.map(x => x.type)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(other.every(o => !v.includes(o))).toBe(true)
  })

  it('does not mutate its inputs', () => {
    const next = groupMessagesByTurn(conversation())
    const snapshot = [...next]
    const prev = groupMessagesByTurn(conversation())
    reuseUnchangedTurns(next, prev)
    expect(next).toEqual(snapshot)
  })
})

describe('computeIsLastResponse', () => {
  const types = (...xs: string[]) => xs.map(type => ({ type })) as { type: 'user' | 'assistant' | 'system' | 'auth-request' }[]

  const legacy = (turns: { type: string }[]) =>
    turns.map((_, i) => i === turns.length - 1 || !turns.slice(i + 1).some(x => x.type === 'user'))

  it('matches the previous O(n^2) definition', () => {
    const cases = [
      types(),
      types('assistant'),
      types('user'),
      types('user', 'assistant'),
      types('user', 'assistant', 'user', 'assistant', 'system'),
      types('assistant', 'user', 'assistant', 'user'),
      types('user', 'user', 'auth-request', 'assistant'),
    ]
    for (const c of cases) expect(computeIsLastResponse(c)).toEqual(legacy(c))
  })

  it('flags the last user turn and everything after it', () => {
    expect(computeIsLastResponse(types('user', 'assistant', 'user', 'assistant'))).toEqual([false, false, true, true])
    expect(computeIsLastResponse(types('user', 'assistant', 'user'))).toEqual([false, false, true])
  })

  it('hasUserTurnAfter backs the auth-request interactivity check', () => {
    expect(computeHasUserTurnAfter(types('auth-request', 'user', 'auth-request'))).toEqual([true, false, false])
  })

  it('is linear: 200k turns finish quickly', () => {
    const big = Array.from({ length: 200_000 }, (_, i) => ({ type: i % 3 === 0 ? 'user' : 'assistant' as const }))
    const start = performance.now()
    computeIsLastResponse(big)
    expect(performance.now() - start).toBeLessThan(500)
  })
})
