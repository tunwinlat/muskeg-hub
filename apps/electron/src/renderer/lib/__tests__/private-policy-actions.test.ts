import { expect, test } from 'bun:test'
import { mayChoosePrivateMode, modeChoiceStillValid, retryPrivateMove } from '../private-policy-actions'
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
  expect(calls).toEqual([['strict', 'current', undefined]])
  retryPrivateMove(async (...args) => { calls.push(args) }, undefined, 'current')()
  expect(calls[1]).toEqual([undefined, 'current', undefined])
  expect(modeChoiceStillValid(snapshot, 'ws', 'strict', 'current')).toBe(true)
  expect(modeChoiceStillValid({ ...snapshot, policy: { ...p, defaultPrivateMode: 'strict' } }, 'ws', 'standard', 'current')).toBe(true)
  expect(modeChoiceStillValid({ ...snapshot, attachment: 'new' }, 'ws', 'strict', 'current')).toBe(false)
  expect(modeChoiceStillValid({ ...snapshot, policy: { ...p, strictAvailable: false } }, 'ws', 'strict', 'current')).toBe(false)
})
