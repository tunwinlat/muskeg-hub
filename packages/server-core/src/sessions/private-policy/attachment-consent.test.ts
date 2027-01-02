import { describe, expect, test } from 'bun:test'
import { AttachmentConsentStore, type ConsentBinding } from './attachment-consent'

const binding = (): ConsentBinding => ({ workspaceId: 'ws', providerIdentity: 'provider-rev', model: 'model',
  policyVersion: 'v1', generation: 'g1', credentialClass: 'cookie' })
const attachment = () => { const controller = new AbortController(); return { id: 'attachment', signal: controller.signal, controller } }

describe('attachment-scoped consent', () => {
  test('requires a live exact attachment and one-use offer', () => {
    const store = new AttachmentConsentStore()
    const a = attachment(), other = attachment()
    const token = store.offer(a, binding())
    expect(() => store.acknowledge(other, token, binding())).toThrow()
    expect(() => store.acknowledge(a, token, binding())).toThrow()
    const accepted = store.offer(a, binding())
    const wrapper = { id: a.id, signal: a.signal }
    store.acknowledge(wrapper, accepted, binding())
    expect(store.has(a, binding())).toBe(true)
    expect(store.has(wrapper, binding())).toBe(true)
    expect(store.has({ id: 'different', signal: a.signal }, binding())).toBe(false)
    expect(store.has(other, binding())).toBe(false)
    expect(() => store.acknowledge(a, accepted, binding())).toThrow()
    a.controller.abort()
    expect(store.has(a, binding())).toBe(false)
    expect(new AttachmentConsentStore().has(other, binding())).toBe(false)
  })

  test('rejects stale offer and changes to every binding component', () => {
    let now = 1
    const store = new AttachmentConsentStore(() => now, 10)
    const a = attachment()
    const expired = store.offer(a, binding())
    now = 11
    expect(() => store.acknowledge(a, expired, binding())).toThrow()
    const token = store.offer(a, binding())
    store.acknowledge(a, token, binding())
    for (const change of [{ workspaceId: 'other' }, { providerIdentity: 'other' }, { model: 'other' },
      { policyVersion: 'v2' }, { generation: 'g2' }, { credentialClass: 'bearer' }] as const) {
      expect(store.has(a, { ...binding(), ...change })).toBe(false)
      const stale = store.offer(a, binding())
      expect(() => store.acknowledge(a, stale, { ...binding(), ...change })).toThrow()
    }
  })

  test('spends a server-resolved offer before awaiting and refuses changed authority', async () => {
    const store = new AttachmentConsentStore()
    const a = attachment()
    const token = store.offer(a, binding())
    const held = Promise.withResolvers<ConsentBinding>()
    const pending = store.acknowledgeResolved(a, token, () => held.promise)
    await expect(store.acknowledgeResolved(a, token, async () => binding())).rejects.toThrow()
    held.resolve({ ...binding(), model: 'other' })
    await expect(pending).rejects.toThrow()
    expect(store.has(a, binding())).toBe(false)
    const accepted = store.offer(a, binding())
    await store.acknowledgeResolved(a, accepted, async offered => ({ ...offered }))
    expect(store.has(a, binding())).toBe(true)
  })

  test('receipt selection is attachment-bound and rotates on re-acknowledgement', () => {
    const store = new AttachmentConsentStore()
    const a = attachment(), other = attachment()
    store.acknowledge(a, store.offer(a, binding()), binding())
    const first = store.receiptId(a, binding())
    expect(first).toBeTruthy()
    expect(store.receiptId(other, binding())).toBeUndefined()
    expect(store.receiptId({ id: 'other', signal: a.signal }, binding())).toBeUndefined()
    expect(store.receiptId(a, { ...binding(), model: 'other' })).toBeUndefined()
    store.acknowledge(a, store.offer(a, binding()), binding())
    expect(store.receiptId(a, binding())).not.toBe(first)
    a.controller.abort()
    expect(store.receiptId(a, binding())).toBeUndefined()
  })
})
