import { describe, expect, test } from 'bun:test'
import { authorizeStandardPrivateGrant, type PrivateGrantSnapshot } from './authority'

function snapshot(): PrivateGrantSnapshot {
  return {
    origin: 'embedded-desktop', attachmentId: 'attachment', attachmentActive: true,
    workspaceId: 'workspace', sessionId: 'session', privacyMode: 'standard',
    userIdentity: 'user', hostIdentity: 'host', providerIdentity: 'provider-revision', model: 'model',
    policyVersion: '1', policyGeneration: 'generation', availability: 'limited',
    consent: { userIdentity: 'user', hostIdentity: 'host', workspaceId: 'workspace',
      providerIdentity: 'provider-revision', model: 'model', policyVersion: '1' },
  }
}

describe('Standard Private grant authority', () => {
  test('refuses missing proof and ineligible origins or modes', () => {
    for (const change of [
      { origin: 'other' }, { attachmentActive: false }, { privacyMode: 'legacy' },
      { privacyMode: 'strict' }, { availability: 'unsupported' }, { consent: undefined },
      { userIdentity: undefined }, { hostIdentity: undefined }, { providerIdentity: undefined },
    ]) {
      expect(() => authorizeStandardPrivateGrant(() => ({ ...snapshot(), ...change } as PrivateGrantSnapshot))).toThrow()
    }
  })

  test('refuses stale consent and revokes on changes or read failure', () => {
    for (const change of [
      { userIdentity: 'other' }, { hostIdentity: 'other' }, { workspaceId: 'other' },
      { providerIdentity: 'other' }, { model: 'other' }, { policyVersion: '2' },
    ]) {
      expect(() => authorizeStandardPrivateGrant(() => ({ ...snapshot(), ...change }))).toThrow()
    }
    for (const change of [
      { attachmentId: 'other' }, { sessionId: 'other' }, { policyGeneration: 'other' },
      { availability: 'verified' }, { attachmentActive: false }, { privacyMode: 'strict' },
    ]) {
      let current: PrivateGrantSnapshot | undefined = snapshot()
      const authority = authorizeStandardPrivateGrant(() => current)
      expect(authority.isCurrent()).toBe(true)
      current = { ...current, ...change } as PrivateGrantSnapshot
      expect(authority.isCurrent()).toBe(false)
      current = undefined
      expect(authority.isCurrent()).toBe(false)
      current = snapshot()
      expect(authority.isCurrent()).toBe(false)
    }
    let fail = false
    const authority = authorizeStandardPrivateGrant(() => { if (fail) throw new Error('read failed'); return snapshot() })
    fail = true
    expect(authority.isCurrent()).toBe(false)
  })
})
