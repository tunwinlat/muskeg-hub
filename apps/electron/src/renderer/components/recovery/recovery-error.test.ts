import { describe, expect, test } from 'bun:test'
import { recoveryError } from './recovery-error'

describe('recovery error presentation', () => {
  test('distinguishes unsupported lineage without exposing the error message', () => {
    expect(recoveryError({ code: 'SDK_RECOVERY_UNSUPPORTED_LINEAGE', message: 'private content' })).toBe('lineage')
    expect(recoveryError({ code: 'SDK_RECOVERY_UNREADABLE' })).toBe('generic')
    expect(recoveryError(new Error('private content'))).toBe('generic')
    expect(recoveryError(null)).toBe('generic')
  })
})
