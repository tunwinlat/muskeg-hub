import { describe, expect, test } from 'bun:test'
import type { NativeStatus } from '@craft-agent/shared/agent/native'
import { googleAuthorizationChallenge, googleRemoteLoginAvailable } from './native-google-auth'

describe('remote Google sign-in', () => {
  const status: NativeStatus = { state: 'pending', remoteLogin: 'authorization-code', awaitingCode: true, url: 'https://accounts.google.com/o/oauth2/auth?client_id=example&response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=example-state&code_challenge=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ&code_challenge_method=S256' }
  test('requires an explicit capability and secure remote attachment', () => {
    expect(googleRemoteLoginAvailable('antigravity', true, true, status)).toBe(true)
    expect(googleRemoteLoginAvailable('antigravity', true, false, status)).toBe(false)
    expect(googleRemoteLoginAvailable('antigravity', true, true, { state: 'signed-out' })).toBe(false)
    expect(googleRemoteLoginAvailable('muse', true, true, status)).toBe(false)
  })
  test('rejects unoffered, insecure and unverified challenges', () => {
    expect(googleAuthorizationChallenge('antigravity', true, true, status)).toBe(status.url)
    expect(googleAuthorizationChallenge('antigravity', true, false, status)).toBeUndefined()
    expect(googleAuthorizationChallenge('antigravity', false, true, status)).toBeUndefined()
    expect(googleAuthorizationChallenge('muse', true, true, status)).toBeUndefined()
    expect(googleAuthorizationChallenge('antigravity', true, true, { ...status, awaitingCode: false })).toBeUndefined()
    expect(googleAuthorizationChallenge('antigravity', true, true, { ...status, url: 'https://example.com/' })).toBeUndefined()
    expect(googleAuthorizationChallenge('antigravity', true, true, { ...status, state: 'expired' })).toBeUndefined()
  })
})
