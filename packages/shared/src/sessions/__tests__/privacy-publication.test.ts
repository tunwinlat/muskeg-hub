import { describe, expect, test } from 'bun:test'
import { privacyPublicationConflicts } from '../jsonl'
import type { SessionHeader } from '../types'

const header = (extra: Partial<SessionHeader> = {}): SessionHeader => ({
  id: 'session', workspaceRootPath: '/fixture', createdAt: 1, lastUsedAt: 1,
  ...extra,
} as SessionHeader)

describe('privacy metadata publication', () => {
  test('full writes cannot erase or change a policy pair', () => {
    const strict = header({ isPrivate: true, privacyMode: 'strict' })
    expect(privacyPublicationConflicts(header({ isPrivate: true }), strict)).toBe(true)
    expect(privacyPublicationConflicts(header({ isPrivate: true, privacyMode: 'standard' }), strict)).toBe(true)
    expect(privacyPublicationConflicts(header({ isPrivate: false }), strict)).toBe(true)
    expect(privacyPublicationConflicts(strict, strict)).toBe(false)
    expect(privacyPublicationConflicts(header({ privacyMode: 'strict' }), null)).toBe(true)
    expect(privacyPublicationConflicts(strict, header({ isPrivate: true }))).toBe(true)
  })
})
