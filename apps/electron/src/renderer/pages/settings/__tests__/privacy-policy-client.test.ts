import { expect, test } from 'bun:test'
import { parsePrivacyPolicy } from '../privacy-policy-client'

test('desktop capabilities remain independent of disabled Private admission and fail closed', () => {
  const base = { defaultPrivateMode: 'standard', admissionAvailable: false, consentScope: 'attachment' } as const
  const row = { connectionSlug: 'example', provider: 'muse', model: 'example-model', availability: 'limited', providerHistory: true, outsideWorkspace: true, canCreatePublic: true, canCreateStandard: false } as const
  expect(parsePrivacyPolicy({ ...base, windowsDirect: [row] })?.windowsDirect).toEqual([row])
  for (const provider of ['codex', 'antigravity'] as const) {
    const approved = { ...row, provider, acknowledged: true, canCreateStandard: true }
    expect(parsePrivacyPolicy({ ...base, windowsDirect: [approved] })?.windowsDirect).toEqual([approved])
  }
  for (const invalid of [
    [{ ...row, outsideWorkspace: false }],
    [{ ...row, policyVersion: '' }],
    [{ ...row, policyVersion: 42 }],
    [{ ...row, provider: 'codex', canCreateStandard: true }],
    [{ ...row, availability: 'unsupported' }],
    [{ ...row, consentReceiptId: 'receipt' }],
    [{ ...row, acknowledged: true, consentReceiptId: '' }],
    [row, row],
  ]) {
    const policy = parsePrivacyPolicy({ ...base, windowsDirect: invalid })
    expect(policy?.admissionAvailable).toBe(false)
    expect(policy?.windowsDirect).toBeUndefined()
  }
  const enabled = { ...base, admissionAvailable: true, policyVersion: 'v1', strictAvailable: false, providers: [] }
  expect(parsePrivacyPolicy({ ...enabled, windowsDirect: [{ ...row, providerHistory: false }] })).toEqual(enabled)
})

test('disabled admission exposes the persisted default but no capability or consent', () => {
  expect(parsePrivacyPolicy({ defaultPrivateMode: 'strict', admissionAvailable: false, consentScope: 'attachment' })).toEqual({
    defaultPrivateMode: 'strict', admissionAvailable: false, strictAvailable: false, policyVersion: '', providers: [],
  })
})

test('incomplete, unknown, or ambiguous enabled responses fail closed', () => {
  const candidate = { admissionAvailable: true, consentScope: 'attachment', policyVersion: 'v1', defaultPrivateMode: 'standard' as const, strictAvailable: false,
    providers: [{ connectionSlug: 'a', name: 'A', model: 'model-a', availability: 'limited' as const, providerHistory: true, outsideWorkspace: true, acknowledged: false, acknowledgementToken: 'offer' }] }
  expect(parsePrivacyPolicy(candidate)).toEqual(candidate)
  expect(parsePrivacyPolicy({ ...candidate, admissionAvailable: false })).toEqual({ ...candidate, admissionAvailable: false })
  expect(parsePrivacyPolicy({ ...candidate, providers: [{ ...candidate.providers[0], model: undefined }] })).toBeUndefined()
  expect(parsePrivacyPolicy({ ...candidate, admissionAvailable: undefined })).toBeUndefined()
  expect(parsePrivacyPolicy({ ...candidate, providers: [{ ...candidate.providers[0], availability: 'unknown' }] })).toBeUndefined()
  expect(parsePrivacyPolicy({ ...candidate, providers: [candidate.providers[0], candidate.providers[0]] })).toBeUndefined()
  expect(parsePrivacyPolicy({ ...candidate, providers: [{ ...candidate.providers[0], outsideWorkspace: undefined }] })).toBeUndefined()
})


test('legacy fallback attestation is validated and absent on older responses', () => {
  const base = { defaultPrivateMode: 'standard', admissionAvailable: false, consentScope: 'attachment', policyVersion: 'v1', strictAvailable: false, providers: [] } as const
  expect(parsePrivacyPolicy({ ...base, legacyPrivateFallbackAvailable: true })).toMatchObject({ legacyPrivateFallbackAvailable: true })
  expect(parsePrivacyPolicy({ ...base, legacyPrivateFallbackAvailable: 'true' })).toBeUndefined()
  expect(parsePrivacyPolicy({ ...base, legacyPrivateFallbackAvailable: true, defaultPrivateMode: 'strict' })).toBeUndefined()
  expect(parsePrivacyPolicy({ ...base, legacyPrivateFallbackAvailable: true, admissionAvailable: true })).toBeUndefined()
  expect(parsePrivacyPolicy(base)).not.toHaveProperty('legacyPrivateFallbackAvailable')
})
