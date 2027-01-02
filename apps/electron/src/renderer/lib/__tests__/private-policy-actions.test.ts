import { expect, test } from 'bun:test'
import { defaultPreferenceStillValid, mayChoosePrivateMode, mayUseLegacyPrivateFallback, modeChoiceStillValid, retryPrivateMove } from '../private-policy-actions'
import type { WorkspacePrivacyPolicy } from '../../../shared/privacy-policy'

test('mode choices require admission and Strict requires a verified capability', () => {
  const p: WorkspacePrivacyPolicy = { admissionAvailable: false, defaultPrivateMode: 'standard', policyVersion: 'v1', strictAvailable: false, providers: [] }
  expect(mayChoosePrivateMode(undefined, 'standard')).toBe(false)
  expect(mayChoosePrivateMode(p, 'standard')).toBe(false)
  expect(mayChoosePrivateMode({ ...p, admissionAvailable: true }, 'standard')).toBe(true)
  expect(mayChoosePrivateMode({ ...p, admissionAvailable: true }, 'strict')).toBe(false)
  expect(mayChoosePrivateMode({ ...p, admissionAvailable: true, strictAvailable: true }, 'strict')).toBe(true)
})

test('PIN retry retains explicit Strict despite default changes and refuses a retired attachment', async () => {
  const p: WorkspacePrivacyPolicy = { admissionAvailable: true, defaultPrivateMode: 'standard', policyVersion: 'v1', strictAvailable: true, providers: [] }
  const snapshot = { workspaceId: 'ws', attachment: 'current', policy: p }
  const calls: unknown[][] = []
  retryPrivateMove(async (...args) => { calls.push(args) }, 'strict', 'current')()
  expect(calls).toEqual([['strict', 'current', undefined, undefined]])
  retryPrivateMove(async (...args) => { calls.push(args) }, undefined, 'current')()
  expect(calls[1]).toEqual([undefined, 'current', undefined, undefined])
  retryPrivateMove(async (...args) => { calls.push(args) }, undefined, 'current', false, 'standard')()
  expect(calls[2]).toEqual([undefined, 'current', false, 'standard'])
  expect(modeChoiceStillValid(snapshot, 'ws', 'strict', 'current')).toBe(true)
  expect(modeChoiceStillValid({ ...snapshot, policy: { ...p, defaultPrivateMode: 'strict' } }, 'ws', 'standard', 'current')).toBe(true)
  expect(modeChoiceStillValid({ ...snapshot, attachment: 'new' }, 'ws', 'strict', 'current')).toBe(false)
  expect(modeChoiceStillValid({ ...snapshot, policy: { ...p, strictAvailable: false } }, 'ws', 'strict', 'current')).toBe(false)
})


test('Legacy fallback requires explicit closed-host unset-preference attestation', () => {
  const base: WorkspacePrivacyPolicy = { admissionAvailable: false, defaultPrivateMode: 'standard', policyVersion: 'v1', strictAvailable: false, providers: [] }
  expect(mayUseLegacyPrivateFallback(undefined)).toBe(false)
  expect(mayUseLegacyPrivateFallback(base)).toBe(false)
  expect(mayUseLegacyPrivateFallback({ ...base, legacyPrivateFallbackAvailable: true })).toBe(true)
  expect(mayUseLegacyPrivateFallback({ ...base, admissionAvailable: true, legacyPrivateFallbackAvailable: true })).toBe(false)
})


test('refreshed preference must match the target captured before the request or PIN retry', () => {
  const base: WorkspacePrivacyPolicy = { admissionAvailable: true, defaultPrivateMode: 'standard', policyVersion: 'v1', strictAvailable: true, providers: [] }
  expect(defaultPreferenceStillValid(base, 'standard')).toBe(true)
  expect(defaultPreferenceStillValid({ ...base, defaultPrivateMode: 'strict' }, 'standard')).toBe(false)
  expect(defaultPreferenceStillValid(base, 'strict')).toBe(false)
  expect(defaultPreferenceStillValid(undefined, 'standard')).toBe(false)
})
