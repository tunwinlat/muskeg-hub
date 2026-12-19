import { describe, expect, it } from 'bun:test'
import { handleError, handleTypedError, handleSessionMetadataChanged } from '../session'
import { appendMessage } from '../../helpers'
import { isSessionFailed } from '@craft-agent/shared/sessions/failed-dismissal'
import type { SessionState } from '../../types'

const state = (extra: Record<string, unknown> = {}): SessionState => ({
  session: { id: 's1', messages: [], lastMessageRole: 'assistant', ...extra } as never,
  streaming: null,
})

describe('a new error keeps lastErrorMessageId current', () => {
  it('error event: the new error is the latest failure', () => {
    const next = handleError(state(), { type: 'error', sessionId: 's1', error: 'boom' })
    const s = next.state.session
    expect(s.lastMessageRole).toBe('error')
    expect(s.lastErrorMessageId).toBe(s.messages.at(-1)!.id)
  })

  it('typed_error event: same', () => {
    const next = handleTypedError(state(), {
      type: 'typed_error', sessionId: 's1',
      error: { code: 'x', title: 'T', message: 'm', canRetry: false } as never,
    })
    const s = next.state.session
    expect(s.lastMessageRole).toBe('error')
    expect(s.lastErrorMessageId).toBe(s.messages.at(-1)!.id)
  })

  it('a dismissed error shows as failed again when the next one arrives live', () => {
    const first = handleError(state(), { type: 'error', sessionId: 's1', error: 'one' }).state.session
    const dismissed = { ...first, failedDismissal: { errorMessageId: first.lastErrorMessageId, dismissedAt: 1 } }
    expect(isSessionFailed(dismissed)).toBe(false)
    const second = handleError({ session: dismissed, streaming: null }, { type: 'error', sessionId: 's1', error: 'two' }).state.session
    expect(second.lastErrorMessageId).not.toBe(first.lastErrorMessageId)
    expect(isSessionFailed(second)).toBe(true)
  })

  it('appendMessage: an error message sets lastErrorMessageId, other messages leave it', () => {
    const withError = appendMessage(state() .session, { id: 'e9', role: 'error', content: 'x', timestamp: 1 } as never)
    expect(withError.lastErrorMessageId).toBe('e9')
    const after = appendMessage(withError, { id: 'a1', role: 'assistant', content: 'ok', timestamp: 2 } as never)
    expect(after.lastErrorMessageId).toBe('e9')
    expect(after.lastMessageRole).toBe('assistant')
  })
})

describe('session_metadata_changed carries the server-recorded dismissal', () => {
  it('stores failedDismissal and lastErrorMessageId, so the session is no longer failed', () => {
    const failed = state({ lastMessageRole: 'error', lastErrorMessageId: 'local-id' })
    expect(isSessionFailed(failed.session)).toBe(true)
    const next = handleSessionMetadataChanged(failed, {
      type: 'session_metadata_changed', sessionId: 's1',
      changes: { lastErrorMessageId: 'server-id', failedDismissal: { errorMessageId: 'server-id', dismissedAt: 7 } },
    })
    expect(next.state.session.failedDismissal).toEqual({ errorMessageId: 'server-id', dismissedAt: 7 })
    expect(isSessionFailed(next.state.session)).toBe(false)
  })
})
