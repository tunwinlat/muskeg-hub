import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { StoredMessage } from '@craft-agent/core/types'
import {
  canDismissFailedStatus,
  isDelegationFailed,
  isDelegationFailureDismissed,
  isSessionErrorDismissed,
  isSessionFailed,
  type FailedMetaInput,
} from '../failed-dismissal'
import { createSessionHeader, readSessionHeader, writeSessionJsonl } from '../jsonl'
import { getSessionFilePath } from '../storage'
import type { StoredSession } from '../types'
import { mkdirSync } from 'fs'
import { dirname } from 'path'

describe('session error dismissal', () => {
  const failed: FailedMetaInput = { lastMessageRole: 'error', lastErrorMessageId: 'e1' }

  it('an error as the last message is failed until dismissed', () => {
    expect(isSessionFailed(failed)).toBe(true)
    expect(isSessionErrorDismissed(failed)).toBe(false)
    expect(canDismissFailedStatus(failed)).toBe(true)
  })

  it('a dismissal of that error stops it counting as failed', () => {
    const meta = { ...failed, failedDismissal: { errorMessageId: 'e1', dismissedAt: 5 } }
    expect(isSessionErrorDismissed(meta)).toBe(true)
    expect(isSessionFailed(meta)).toBe(false)
    expect(canDismissFailedStatus(meta)).toBe(false)
  })

  it('a NEW error after the dismissal shows as failed again', () => {
    const meta = { lastMessageRole: 'error', lastErrorMessageId: 'e2', failedDismissal: { errorMessageId: 'e1', dismissedAt: 5 } }
    expect(isSessionFailed(meta)).toBe(true)
    expect(canDismissFailedStatus(meta)).toBe(true)
  })

  it('is never dismissed when the meta has no error id (unsure shows as failed)', () => {
    expect(isSessionFailed({ lastMessageRole: 'error', failedDismissal: { errorMessageId: 'e1', dismissedAt: 5 } })).toBe(true)
    expect(isSessionFailed({ lastMessageRole: 'error', lastErrorMessageId: 'e1', failedDismissal: { delegationFailedAt: 9, dismissedAt: 5 } })).toBe(true)
  })

  it('a session that is not on an error is not failed, dismissed or not', () => {
    expect(isSessionFailed({ lastMessageRole: 'assistant', lastErrorMessageId: 'e1' })).toBe(false)
    expect(canDismissFailedStatus({ lastMessageRole: 'assistant', lastErrorMessageId: 'e1' })).toBe(false)
    expect(canDismissFailedStatus({})).toBe(false)
  })
})

describe('delegation failure dismissal', () => {
  const failedDelegation = (updatedAt: number) => ({ status: 'failed' as const, updatedAt })

  it('a failed delegation can be dismissed, and then stops counting', () => {
    const open = { delegation: failedDelegation(100) }
    expect(isDelegationFailed(open)).toBe(true)
    expect(canDismissFailedStatus(open)).toBe(true)
    const dismissed = { ...open, failedDismissal: { delegationFailedAt: 100, dismissedAt: 150 } }
    expect(isDelegationFailureDismissed(dismissed)).toBe(true)
    expect(isDelegationFailed(dismissed)).toBe(false)
    expect(canDismissFailedStatus(dismissed)).toBe(false)
  })

  it('a later failure (retry that failed again) shows as failed again', () => {
    const meta = { delegation: failedDelegation(300), failedDismissal: { delegationFailedAt: 100, dismissedAt: 150 } }
    expect(isDelegationFailureDismissed(meta)).toBe(false)
    expect(isDelegationFailed(meta)).toBe(true)
    expect(canDismissFailedStatus(meta)).toBe(true)
  })

  it('only a failed delegation counts: running, delivered and stopped never do', () => {
    for (const status of ['running', 'delivered', 'stopped'] as const) {
      expect(isDelegationFailed({ delegation: { status, updatedAt: 1 } })).toBe(false)
      expect(isDelegationFailureDismissed({ delegation: { status, updatedAt: 1 }, failedDismissal: { delegationFailedAt: 1, dismissedAt: 2 } })).toBe(false)
    }
  })

  it('an error dismissal does not cover a delegation failure, nor the reverse', () => {
    const meta = { lastMessageRole: 'error', lastErrorMessageId: 'e1', delegation: failedDelegation(100), failedDismissal: { errorMessageId: 'e1', dismissedAt: 5 } }
    expect(isSessionFailed(meta)).toBe(false)
    expect(isDelegationFailed(meta)).toBe(true)
    expect(canDismissFailedStatus(meta)).toBe(true)
  })
})

describe('failed dismissal on the persisted header', () => {
  let root: string
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'failed-dismissal-')) })
  afterEach(() => { rmSync(root, { recursive: true, force: true }) })

  const msg = (id: string, type: string) => ({ id, type, content: id, timestamp: 1 }) as StoredMessage
  const session = (messages: StoredMessage[], extra: Partial<StoredSession> = {}) =>
    ({ id: 's1', workspaceRootPath: root, createdAt: 1, lastUsedAt: 1, messages, ...extra }) as StoredSession

  it('computes lastErrorMessageId from the messages, filling it in for sessions saved before the field', () => {
    const header = createSessionHeader(session([msg('u1', 'user'), msg('e1', 'error'), msg('u2', 'user'), msg('e2', 'error')]))
    expect(header.lastMessageRole).toBe('error')
    expect(header.lastErrorMessageId).toBe('e2')
    expect(createSessionHeader(session([msg('u1', 'user')])).lastErrorMessageId).toBeUndefined()
  })

  it('persists failedDismissal with the header, and a later error is a different key', () => {
    const file = getSessionFilePath(root, 's1')
    mkdirSync(dirname(file), { recursive: true })
    const dismissal = { errorMessageId: 'e1', dismissedAt: 7 }
    writeSessionJsonl(file, session([msg('u1', 'user'), msg('e1', 'error')], { failedDismissal: dismissal }))
    const header = readSessionHeader(file)!
    expect(header.failedDismissal).toEqual(dismissal)
    expect(isSessionFailed(header)).toBe(false)

    writeSessionJsonl(file, session([msg('u1', 'user'), msg('e1', 'error'), msg('u2', 'user'), msg('e2', 'error')], { failedDismissal: dismissal }))
    const later = readSessionHeader(file)!
    expect(later.failedDismissal).toEqual(dismissal)
    expect(isSessionFailed(later)).toBe(true)
  })
})
