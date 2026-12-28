import { describe, expect, it } from 'bun:test'
import { composerDelivery, canSteerComposer } from '../message-delivery'

describe('composer delivery', () => {
  it('queues busy orchestrator messages when the server supports it', () => {
    expect(composerDelivery(undefined, true, true, true)).toBe('queue')
  })
  it('preserves legacy defaults for old servers, idle chats and other sessions', () => {
    expect(composerDelivery(undefined, true, true, false)).toBeUndefined()
    expect(composerDelivery(undefined, true, false, true)).toBeUndefined()
    expect(composerDelivery(undefined, false, true, true)).toBeUndefined()
  })
  it('preserves explicit choices', () => {
    expect(composerDelivery('steer', true, true, true)).toBe('steer')
    expect(composerDelivery('queue', false, false, true)).toBe('queue')
  })
})

describe('steer availability', () => {
  const eligible = { processing: true, orchestrator: true, capability: true, provider: 'codex', text: 'Please adjust course', attachmentCount: 0, followUpCount: 0, loadingCount: 0 }
  it('allows only a supported busy Codex orchestrator with a plain draft', () => {
    expect(canSteerComposer(eligible)).toBe(true)
    for (const change of [{ processing: false }, { orchestrator: false }, { capability: false }, { provider: 'claude' }, { text: ' ' }, { text: '@skill do this' }, { text: '/compact' }, { attachmentCount: 1 }, { followUpCount: 1 }, { loadingCount: 1 }]) {
      expect(canSteerComposer({ ...eligible, ...change })).toBe(false)
    }
  })
})
