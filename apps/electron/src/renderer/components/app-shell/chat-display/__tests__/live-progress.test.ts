import { describe, expect, test } from 'bun:test'
import { deriveLiveProgress as derive, isOlderProgressFragment, progressScope, toolCategory } from '../live-progress'
import type { Message } from '../../../../../shared/types'
import { markLiveTool } from '../../../../event-processor/live-tool-marker'

const deriveLiveProgress = (messages: Message[], observed: boolean) => derive(progressScope(messages), observed)

const user = (id = 'u', extra = {}) => ({ id, role: 'user' as const, timestamp: 1, content: '', ...extra })
const tool = (status: 'executing' | 'completed' | 'error', extra = {}) => ({ id: 't', role: 'tool' as const, timestamp: 2, content: '', toolStatus: status, toolName: 'SECRET', toolInput: { secret: 'private' }, ...extra })
const assistant = (extra = {}) => ({ id: 'a', role: 'assistant' as const, timestamp: 3, content: 'private', ...extra })
const live = (extra = {}) => markLiveTool(tool('executing', extra))

describe('live progress', () => {
  test('requires an anchor and evidence for historical completed tools', () => {
    expect(deriveLiveProgress([tool('completed')], false).kind).toBe('waiting')
    expect(deriveLiveProgress([user(), tool('completed')], false).kind).toBe('waiting')
    expect(deriveLiveProgress([user(), tool('completed'), tool('executing', { id: 't2', timestamp: 3 })], false)).toEqual({ kind: 'waiting' })
    expect(deriveLiveProgress([user(), tool('completed')], true)).toEqual({ kind: 'waiting', completed: 1, startTime: 1 })
  })
  test('shows running tools in an observed turn without exposing input or name', () => {
    expect(deriveLiveProgress([user(), tool('completed'), live({ id: 't2', timestamp: 3 })], true)).toEqual({ kind: 'tool', completed: 1, startTime: 1 })
  })
  test('queued user does not interrupt; pending and hidden user do', () => {
    expect(deriveLiveProgress([user(), live(), user('q', { timestamp: 3, isQueued: true })], true).kind).toBe('tool')
    expect(deriveLiveProgress([user(), tool('executing'), user('p', { timestamp: 3, isPending: true })], true).kind).toBe('waiting')
    expect(deriveLiveProgress([user(), tool('executing'), user('h', { timestamp: 3, hidden: true })], true).kind).toBe('waiting')
  })
  test('final and error are barriers; streaming wins over tools', () => {
    expect(deriveLiveProgress([user(), tool('executing'), assistant()], true).kind).toBe('waiting')
    expect(deriveLiveProgress([user(), tool('executing'), { id: 'e', role: 'error', timestamp: 3, content: '' }], true).kind).toBe('waiting')
    expect(deriveLiveProgress([user(), tool('executing'), assistant({ isStreaming: true })], false).kind).toBe('streaming')
  })
  test('allows only known built-in names and does not mistake pending text for streaming', () => {
    expect(deriveLiveProgress([user(), live({ toolName: 'Read' })], true).toolCategory).toBe('reading')
    expect(deriveLiveProgress([user(), live({ toolName: 'private label' })], true).toolCategory).toBeUndefined()
    expect(deriveLiveProgress([user(), assistant({ isPending: true })], false).kind).toBe('waiting')
  })
  test('maps verified Claude, Pi and Codex names to fixed categories', () => {
    for (const name of ['Read', 'read']) expect(toolCategory(name)).toBe('reading')
    for (const name of ['Grep', 'Glob', 'grep', 'find', 'ls']) expect(toolCategory(name)).toBe('searching')
    for (const name of ['Write', 'Edit', 'write', 'edit']) expect(toolCategory(name)).toBe('editing')
    for (const name of ['Bash', 'bash']) expect(toolCategory(name)).toBe('command')
    for (const name of ['__proto__', 'READ', 'mcp__private', 'Read secret']) expect(toolCategory(name)).toBeUndefined()
  })
  test('older executing fragments cannot outrank a newer prompt, and failed calls are finished', () => {
    expect(isOlderProgressFragment(progressScope([user(), tool('executing')]), 10)).toBe(true)
    expect(deriveLiveProgress([user(), tool('error')], true).completed).toBe(1)
  })
  test('uses chronological order for out-of-order inserts and latest running category', () => {
    const messages = [live({ id: 'later', timestamp: 5, toolName: 'Bash' }), user(), tool('completed', { timestamp: 2 }), live({ id: 'earlier', timestamp: 4, toolName: 'Read' })]
    expect(deriveLiveProgress(messages, true)).toEqual({ kind: 'tool', completed: 1, startTime: 1, toolCategory: 'command' })
    expect(deriveLiveProgress([messages[0]!, user('new', { timestamp: 6 }), ...messages.slice(1)], true)).toEqual({ kind: 'waiting', completed: 0, startTime: 6 })
  })
  test('preserves source order for tied timestamps and ignores queued boundaries', () => {
    const prompt = user('u', { timestamp: 3 })
    const running = live({ timestamp: 3, toolName: 'Read' })
    const final = assistant({ timestamp: 3 })
    expect(deriveLiveProgress([prompt, running, final], true)).toEqual({ kind: 'waiting' })
    expect(deriveLiveProgress([final, prompt, running], true)).toEqual({ kind: 'tool', completed: 0, startTime: 3, toolCategory: 'reading' })
    expect(deriveLiveProgress([prompt, running, user('queued', { timestamp: 3, isQueued: true })], true).kind).toBe('tool')
    expect(deriveLiveProgress([prompt, running, user('hidden', { timestamp: 3, hidden: true })], true)).toEqual({ kind: 'waiting' })
    expect(progressScope([user('latest', { timestamp: 8 }), user('older', { timestamp: 4 }), final]).latestPrompt?.id).toBe('latest')
  })
})
