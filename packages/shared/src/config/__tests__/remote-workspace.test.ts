import { describe, expect, it } from 'bun:test'
import { publicWorkspace, validateRemoteWorkspaceConfig } from '../remote-workspace'

const saved = { url: 'wss://example.test/', token: 'synthetic-secret', remoteWorkspaceId: 'one' }

describe('remote workspace persistence validation', () => {
  it('projects a legacy workspace without its token or URL query', () => {
    const projected = publicWorkspace({ id: 'one', remoteServer: { ...saved, url: 'wss://example.test/?key=synthetic-secret' } })
    expect(projected).toEqual({ id: 'one', remoteServer: { url: 'wss://example.test/', remoteWorkspaceId: 'one', hasToken: true } })
    expect(JSON.stringify(projected)).not.toContain('synthetic-secret')
  })
  it('retains a token only for the same normalized server and allows a new workspace on it', () => {
    expect(validateRemoteWorkspaceConfig({ url: 'wss://EXAMPLE.test:443', remoteWorkspaceId: 'two' }, saved))
      .toEqual({ ...saved, remoteWorkspaceId: 'two' })
    expect(() => validateRemoteWorkspaceConfig({ url: 'wss://other.test', remoteWorkspaceId: 'two' }, saved)).toThrow()
    expect(() => validateRemoteWorkspaceConfig({ url: 'ws://example.test', remoteWorkspaceId: 'two' }, saved)).toThrow()
    const queried = { ...saved, url: 'wss://example.test/?tenant=one' }
    expect(validateRemoteWorkspaceConfig({ url: 'wss://example.test/', remoteWorkspaceId: 'two' }, queried)).toEqual({ ...queried, remoteWorkspaceId: 'two' })
    expect(validateRemoteWorkspaceConfig({ url: 'wss://example.test/', token: 'replacement', remoteWorkspaceId: 'two' }, queried)).toEqual({ ...queried, token: 'replacement', remoteWorkspaceId: 'two' })
    expect(validateRemoteWorkspaceConfig({ url: 'wss://other.test/', token: 'replacement', remoteWorkspaceId: 'two' }, queried).url).toBe('wss://other.test/')
    expect(() => validateRemoteWorkspaceConfig({ url: 'wss://example.test/?tenant=two', remoteWorkspaceId: 'two' }, queried)).toThrow()
  })

  it('requires explicit valid credentials for a new or changed server', () => {
    expect(() => validateRemoteWorkspaceConfig({ url: saved.url, remoteWorkspaceId: 'one' })).toThrow()
    expect(validateRemoteWorkspaceConfig({ ...saved, url: 'wss://other.test' }, saved).token).toBe(saved.token)
    for (const token of ['', 'x'.repeat(4097), 'x\ny']) {
      expect(() => validateRemoteWorkspaceConfig({ ...saved, token })).toThrow()
    }
  })

  it('rejects malformed, non-WebSocket, credentialed, fragmented, and oversized fields without echoing them', () => {
    for (const url of ['https://example.test', 'ftp://example.test', 'wss://user:secret@example.test', 'wss://example.test/#secret', `wss://example.test/${'x'.repeat(2049)}`]) {
      try {
        validateRemoteWorkspaceConfig({ ...saved, url })
        throw new Error('accepted invalid URL')
      } catch (error) {
        expect((error as Error).message).toBe('Invalid remote URL')
      }
    }
    for (const remoteWorkspaceId of ['', 'x'.repeat(257), 'x\ny']) {
      expect(() => validateRemoteWorkspaceConfig({ ...saved, remoteWorkspaceId })).toThrow()
    }
    expect(() => validateRemoteWorkspaceConfig({ ...saved, extra: true })).toThrow()
  })
})
