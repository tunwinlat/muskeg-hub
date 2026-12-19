import { describe, expect, it } from 'bun:test'
import { connectionSavePayload } from './connection-save'

describe('connectionSavePayload', () => {
  it('strips status fields and the media config, keeps everything else', () => {
    const payload = connectionSavePayload({
      slug: 'a', name: 'A', baseUrl: 'https://api.example.com', isAuthenticated: true, authError: 'x', isDefault: true,
      mediaModels: [{ id: 'm', role: 'image' }], mediaApi: { style: 'openai' },
    })
    expect(payload).toEqual({ slug: 'a', name: 'A', baseUrl: 'https://api.example.com' })
    expect('mediaModels' in payload).toBe(false)
    expect('mediaApi' in payload).toBe(false)
  })
})
