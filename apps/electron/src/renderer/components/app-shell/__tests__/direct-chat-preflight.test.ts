import { expect, test } from 'bun:test'
import { directChatPreflight } from '../direct-chat-preflight'

test('direct create checks the exact offer and rejects retired attachment or selection', async () => {
  const row = { connectionSlug: 'saved', provider: 'muse', model: 'model', availability: 'limited', providerHistory: true, outsideWorkspace: true, canCreatePublic: true, canCreateStandard: false } as const
  const policy = { defaultPrivateMode: 'standard', admissionAvailable: false, consentScope: 'attachment', windowsDirect: [row] }
  const choice = { workspaceId: 'workspace', attachment: 'attachment' }
  const state = { status: 'connected', mode: 'local', url: 'ws://localhost', attempt: 0, updatedAt: 0, nativeSetupWorkspaceId: 'workspace', nativeSetupAttachment: 'attachment' } as const
  expect(await directChatPreflight(choice, row, () => true, async () => policy, async () => state)).toBe(true)
  expect(await directChatPreflight(choice, row, () => true, async () => ({ ...policy, windowsDirect: [{ ...row, model: 'other' }] }), async () => state)).toBe(false)
  expect(await directChatPreflight(choice, row, () => true, async () => policy, async () => ({ ...state, nativeSetupAttachment: 'new' }))).toBe(false)
  expect(await directChatPreflight(choice, row, () => true, async () => policy, async () => ({ ...state, mode: 'remote' }))).toBe(false)
  const standard = { ...choice, mode: 'standard' as const }
  expect(await directChatPreflight(standard, row, () => true, async () => policy, async () => state)).toBe(false)
  const approved = { ...row, acknowledged: true, canCreateStandard: true, consentReceiptId: 'receipt-1' }
  expect(await directChatPreflight(standard, approved, () => true, async () => ({ ...policy, windowsDirect: [approved] }), async () => state)).toBe(true)
  expect(await directChatPreflight(standard, row, () => true, async () => ({ ...policy, windowsDirect: [approved] }), async () => state)).toBe(false)
  expect(await directChatPreflight(standard, approved, () => true, async () => ({ ...policy, windowsDirect: [{ ...approved, acknowledged: false }] }), async () => state)).toBe(false)
  for (const provider of ['codex', 'antigravity'] as const) {
    const candidate = { ...approved, provider }
    expect(await directChatPreflight(standard, candidate, () => true, async () => ({ ...policy, windowsDirect: [candidate] }), async () => state)).toBe(true)
    expect(await directChatPreflight(standard, candidate, () => true, async () => ({ ...policy, windowsDirect: [{ ...candidate, canCreateStandard: false }] }), async () => state)).toBe(false)
    expect(await directChatPreflight(standard, candidate, () => true, async () => ({ ...policy, windowsDirect: [approved] }), async () => state)).toBe(false)
  }
  expect(await directChatPreflight(standard, approved, () => true, async () => ({ ...policy, windowsDirect: [{ ...approved, consentReceiptId: 'receipt-2' }] }), async () => state)).toBe(false)
  expect(await directChatPreflight(standard, { ...approved, consentReceiptId: '' }, () => true, async () => ({ ...policy, windowsDirect: [approved] }), async () => state)).toBe(false)
  let release!: (value: unknown) => void
  let current = true
  const pending = directChatPreflight(choice, row, () => current, () => new Promise(resolve => { release = resolve }), async () => state)
  current = false
  release(policy)
  expect(await pending).toBe(false)
})
