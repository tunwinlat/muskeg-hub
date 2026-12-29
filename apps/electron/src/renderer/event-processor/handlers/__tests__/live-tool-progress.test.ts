import { describe, expect, test } from 'bun:test'
import { processEvent } from '../../processor'
import { invalidateLiveTools } from '../../live-tool-marker'
import { deriveLiveProgress, progressScope } from '../../../components/app-shell/chat-display/live-progress'
import { mergeLiveTranscript } from '../../../lib/live-transcript'
import type { SessionState } from '../../types'
import type { Message } from '../../../../shared/types'

const prompt: Message = { id: 'prompt', role: 'user', content: '', timestamp: 10 }
const history: Message[] = [prompt, { id: 'old', role: 'tool', content: '', toolUseId: 'old', toolName: 'Bash', toolStatus: 'executing', timestamp: 11 }, { id: 'done', role: 'tool', content: '', toolUseId: 'done', toolStatus: 'completed', timestamp: 12 }]
const state = (messages: Message[]): SessionState => ({ session: { id: 's', messages, isProcessing: true } as SessionState['session'], streaming: null })
const start = { type: 'tool_start' as const, sessionId: 's', toolUseId: 'new', toolName: 'Read', timestamp: 13 }

describe('live tool progress provenance', () => {
  test('history waits, and a real start establishes activity through the event processor', () => {
    expect(progressScope(history).running).toBe(false)
    expect(deriveLiveProgress(progressScope(history), false)).toEqual({ kind: 'waiting' })
    const started = processEvent(state(history), start).state
    const merged = mergeLiveTranscript(history, started.session.messages, history)
    const scope = progressScope(merged)
    expect(scope.running).toBe(true)
    expect(deriveLiveProgress(scope, scope.running)).toEqual({ kind: 'tool', completed: 1, startTime: 10, toolCategory: 'reading' })
    expect(progressScope(JSON.parse(JSON.stringify(merged))).running).toBe(false)
    const finished = processEvent(started, { type: 'tool_result', sessionId: 's', toolUseId: 'new', result: 'ok' }).state
    expect(progressScope(finished.session.messages).running).toBe(false)
    expect(deriveLiveProgress(progressScope(finished.session.messages), true)).toEqual({ kind: 'waiting', completed: 2, startTime: 10 })
  })
  test('a live start received before history load becomes visible after the confirmed prompt arrives', () => {
    const started = processEvent(state([]), start).state
    expect(progressScope(started.session.messages).running).toBe(false)
    const merged = mergeLiveTranscript(history, started.session.messages, [])
    const scope = progressScope(merged)
    expect(scope.running).toBe(true)
    expect(deriveLiveProgress(scope, scope.running).toolCategory).toBe('reading')
  })
  test('new prompts, interruptions and reconnect invalidate old proof', () => {
    const started = processEvent(state(history), start).state
    expect(progressScope([...started.session.messages, { ...prompt, id: 'new-prompt', timestamp: 14 }]).running).toBe(false)
    expect(progressScope([...started.session.messages, { id: 'interrupted', role: 'info', content: '', timestamp: 14 }]).running).toBe(false)
    invalidateLiveTools()
    expect(progressScope(started.session.messages).running).toBe(false)
  })
  test('a late old start stays outside the current prompt boundary', () => {
    const newPrompt = { ...prompt, id: 'new-prompt', timestamp: 20 }
    const started = processEvent(state([...history, newPrompt]), start).state
    expect(progressScope(started.session.messages).running).toBe(false)
  })
  test('a live start marks an existing executing row but not a terminal row or result-only event', () => {
    const replay = processEvent(state(history), { ...start, toolUseId: 'old' }).state
    expect(progressScope(replay.session.messages).running).toBe(true)
    const terminal = processEvent(state(history), { ...start, toolUseId: 'done' }).state
    expect(progressScope(terminal.session.messages).running).toBe(false)
    const result = processEvent(state(history), { type: 'tool_result', sessionId: 's', toolUseId: 'late', result: 'ok', timestamp: 14 }).state
    expect(progressScope(result.session.messages).running).toBe(false)
  })
})
