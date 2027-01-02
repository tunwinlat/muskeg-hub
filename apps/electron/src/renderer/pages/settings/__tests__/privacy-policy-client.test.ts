import { expect, test } from 'bun:test'
import { parsePrivacyPolicy } from '../privacy-policy-client'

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
