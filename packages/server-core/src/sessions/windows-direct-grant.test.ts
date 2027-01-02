import { expect, it } from 'bun:test'
import { captureDirectTurnGrant, isWindowsDirectPublicReady, type DirectTurnSnapshot } from './windows-direct-grant'

it('enables only the independently qualified public providers', () => {
  expect(isWindowsDirectPublicReady('muse')).toBe(true)
  expect(isWindowsDirectPublicReady('antigravity')).toBe(true)
  expect(isWindowsDirectPublicReady('codex')).toBe(true)
  expect(isWindowsDirectPublicReady('unknown')).toBe(false)
})

function snapshot(): DirectTurnSnapshot {
  return { provider: 'muse', workspaceId: 'workspace', workspaceRoot: '/workspace', attachmentId: 'attachment',
    sessionId: 'session', connectionSlug: 'connection', model: 'model', cwd: '/workspace', cwdIdentity: 'device:inode', registrationEpoch: 'registration',
    connectionEpoch: '1', accountRevision: '1', connectionFingerprint: 'fingerprint', approvalIdentity: 'muse:approval', policyGeneration: 'policy',
    turnGeneration: 1, signal: new AbortController().signal }
}

it('binds each server-owned authority dimension and cannot revive after a mismatch', () => {
  const original = snapshot()
  for (const [key, replacement] of Object.entries({ provider: 'codex', workspaceId: 'different', workspaceRoot: '/other',
    attachmentId: 'other', sessionId: 'other', connectionSlug: 'other', model: 'other', cwd: '/workspace/other', cwdIdentity: 'other', registrationEpoch: '2',
    connectionEpoch: '2', accountRevision: '2', connectionFingerprint: 'other', approvalIdentity: 'other', policyGeneration: '2', turnGeneration: 2,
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

it('spends a Muse claim once and rejects a result after revocation', async () => {
  let current: DirectTurnSnapshot | undefined = snapshot()
  let calls = 0
  const held = Promise.withResolvers<boolean>()
  const grant = captureDirectTurnGrant(() => current, { claimStandardFirstStart: async () => { calls++; return held.promise } })
  expect(grant.privacy).toBe('standard-private')
  const first = grant.claimStandardFirstStart!()
  expect(await grant.claimStandardFirstStart!()).toBe(false)
  current = undefined
  held.resolve(true)
  expect(await first).toBe(false)
  expect(calls).toBe(1)
  const codexSnapshot = { ...snapshot(), provider: 'codex' as const }
  const codex = captureDirectTurnGrant(() => codexSnapshot, { claimStandardFirstStart: async () => true })
  expect(await codex.claimStandardFirstStart!()).toBe(true)
  expect(await codex.claimStandardFirstStart!()).toBe(false)
  const antiSnapshot = { ...snapshot(), provider: 'antigravity' as const }; const anti = captureDirectTurnGrant(() => antiSnapshot, { claimStandardFirstStart: async () => true }); expect(await anti.claimStandardFirstStart!()).toBe(true)
})
