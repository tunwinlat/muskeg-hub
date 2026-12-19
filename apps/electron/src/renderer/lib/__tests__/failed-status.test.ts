import { describe, expect, it } from 'bun:test'
import { dismissFailedStatus, optimisticFailedDismissal } from '../failed-status'
import { getSessionRunState, runStateNeedsAttention } from '@/components/app-shell/session-run-state'
import { isSessionFailed } from '@craft-agent/shared/sessions/failed-dismissal'

const NOW = 5_000
const idle = { hasPendingPrompt: false, isProcessing: false }

describe('getSessionRunState: a dismissed error is not failed, a newer one is', () => {
  it('an error as the last message is failed and needs attention', () => {
    const rs = getSessionRunState({ lastMessageRole: 'error', lastErrorMessageId: 'e1' }, idle)
    expect(rs).toBe('failed')
    expect(runStateNeedsAttention(rs)).toBe(true)
  })

  it('a dismissed error is not failed and does not need attention', () => {
    const rs = getSessionRunState({ lastMessageRole: 'error', lastErrorMessageId: 'e1', failedDismissal: { errorMessageId: 'e1', dismissedAt: 1 } }, idle)
    expect(rs).toBeNull()
    expect(runStateNeedsAttention(rs)).toBe(false)
  })

  it('a new error id shows as failed again after an earlier dismissal', () => {
    const rs = getSessionRunState({ lastMessageRole: 'error', lastErrorMessageId: 'e2', failedDismissal: { errorMessageId: 'e1', dismissedAt: 1 } }, idle)
    expect(rs).toBe('failed')
  })

  it('an error with no known id (an old server) is never treated as dismissed', () => {
    expect(getSessionRunState({ lastMessageRole: 'error', failedDismissal: { errorMessageId: 'e1', dismissedAt: 1 } }, idle)).toBe('failed')
  })

  it('other states keep their priority: prompt > working > failed > plan', () => {
    const failed = { lastMessageRole: 'error', lastErrorMessageId: 'e1' }
    expect(getSessionRunState(failed, { hasPendingPrompt: true, isProcessing: true })).toBe('needs-you')
    expect(getSessionRunState(failed, { hasPendingPrompt: false, isProcessing: true })).toBe('working')
    expect(getSessionRunState({ lastMessageRole: 'plan' }, idle)).toBe('plan')
    // a dismissed error does not hide a plan or anything else behind it
    expect(runStateNeedsAttention(getSessionRunState({ lastMessageRole: 'plan' }, idle))).toBe(false)
  })
})

describe('optimisticFailedDismissal', () => {
  it('keys the dismissal to the error on screen', () => {
    expect(optimisticFailedDismissal({ lastMessageRole: 'error', lastErrorMessageId: 'e1' }, NOW)).toEqual({ errorMessageId: 'e1', dismissedAt: NOW })
  })

  it('keys a failed delegation to its updatedAt', () => {
    expect(optimisticFailedDismissal({ delegation: { status: 'failed', updatedAt: 42 } }, NOW)).toEqual({ delegationFailedAt: 42, dismissedAt: NOW })
  })

  it('covers both when both are failing, and keeps what an earlier dismissal covered', () => {
    expect(optimisticFailedDismissal({ lastMessageRole: 'error', lastErrorMessageId: 'e2', delegation: { status: 'failed', updatedAt: 42 } }, NOW))
      .toEqual({ errorMessageId: 'e2', delegationFailedAt: 42, dismissedAt: NOW })
    expect(optimisticFailedDismissal({
      lastMessageRole: 'error', lastErrorMessageId: 'e2', failedDismissal: { delegationFailedAt: 10, dismissedAt: 1 }, delegation: { status: 'delivered', updatedAt: 42 },
    }, NOW)).toEqual({ errorMessageId: 'e2', delegationFailedAt: 10, dismissedAt: NOW })
  })

  it('is undefined when nothing is failing or it is already dismissed', () => {
    expect(optimisticFailedDismissal({ lastMessageRole: 'assistant' }, NOW)).toBeUndefined()
    expect(optimisticFailedDismissal({ lastMessageRole: 'error', lastErrorMessageId: 'e1', failedDismissal: { errorMessageId: 'e1', dismissedAt: 1 } }, NOW)).toBeUndefined()
  })

  it('the optimistic result makes the session not failed', () => {
    const meta = { lastMessageRole: 'error', lastErrorMessageId: 'e1' }
    const failedDismissal = optimisticFailedDismissal(meta, NOW)
    expect(isSessionFailed({ ...meta, failedDismissal })).toBe(false)
  })
})

describe('dismissFailedStatus', () => {
  it('updates the session at once and sends the dismissFailedStatus command', () => {
    const calls: unknown[] = []
    let session: Record<string, unknown> = { lastMessageRole: 'error', lastErrorMessageId: 'e1' }
    dismissFailedStatus('s1', {
      update: (id, fn) => { calls.push(['update', id]); session = { ...session, ...fn(session as never) } },
      send: (id, command) => { calls.push(['send', id, command]) },
    }, NOW)
    expect(calls).toEqual([['update', 's1'], ['send', 's1', { type: 'dismissFailedStatus' }]])
    expect(session.failedDismissal).toEqual({ errorMessageId: 'e1', dismissedAt: NOW })
    // the error message itself is not touched
    expect(session.lastMessageRole).toBe('error')
  })

  it('leaves the session as it is when nothing can be dismissed (the server no-ops too)', () => {
    let session: Record<string, unknown> = { lastMessageRole: 'assistant' }
    dismissFailedStatus('s1', { update: (_id, fn) => { session = { ...session, ...fn(session as never) } }, send: () => {} }, NOW)
    expect(session).toEqual({ lastMessageRole: 'assistant' })
  })
})
