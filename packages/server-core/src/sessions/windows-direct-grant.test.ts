import { expect, it } from 'bun:test'
import { captureDirectTurnGrant, type DirectTurnSnapshot } from './windows-direct-grant'

function snapshot(): DirectTurnSnapshot {
  return { provider: 'muse', workspaceId: 'workspace', workspaceRoot: '/workspace', attachmentId: 'attachment',
    sessionId: 'session', connectionSlug: 'connection', model: 'model', registrationEpoch: 'registration',
    connectionEpoch: '1', connectionFingerprint: 'fingerprint', approvalIdentity: 'muse:approval', policyGeneration: 'policy',
    turnGeneration: 1, signal: new AbortController().signal }
}

it('binds each server-owned authority dimension and cannot revive after a mismatch', () => {
  const original = snapshot()
  for (const [key, replacement] of Object.entries({ provider: 'codex', workspaceId: 'different', workspaceRoot: '/other',
    attachmentId: 'other', sessionId: 'other', connectionSlug: 'other', model: 'other', registrationEpoch: '2',
    connectionEpoch: '2', connectionFingerprint: 'other', approvalIdentity: 'other', policyGeneration: '2', turnGeneration: 2,
    signal: new AbortController().signal })) {
    let current: DirectTurnSnapshot | undefined = original
    const grant = captureDirectTurnGrant(() => current)
    expect(Object.isFrozen(grant)).toBe(true)
    expect(grant.isCurrent()).toBe(true)
    current = { ...original, [key]: replacement }
    expect(grant.isCurrent()).toBe(false)
    current = original
    expect(grant.isCurrent()).toBe(false)
  }
})

it('refuses missing authority and treats read errors or attachment abort as revocation', () => {
  expect(() => captureDirectTurnGrant(() => undefined)).toThrow()
  const controller = new AbortController()
  let fail = false
  const current = { ...snapshot(), signal: controller.signal }
  const grant = captureDirectTurnGrant(() => { if (fail) throw new Error('unavailable'); return current })
  fail = true
  expect(grant.isCurrent()).toBe(false)
  fail = false
  expect(grant.isCurrent()).toBe(false)
  const second = captureDirectTurnGrant(() => current)
  controller.abort()
  expect(second.isCurrent()).toBe(false)
})
