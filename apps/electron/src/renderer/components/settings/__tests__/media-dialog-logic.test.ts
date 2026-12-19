import { describe, expect, it } from 'bun:test'
import {
  canHostMediaModels, discoverMedia, rpcFailure, saveMediaSettings, shouldReseed, type MediaDialogApi,
} from '../media-dialog-logic'

const media = { mediaModels: [{ id: 'm1', role: 'image' as const }], mediaApi: { style: 'openai' as const } }

function api(over: Partial<MediaDialogApi> = {}): MediaDialogApi & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    setConnectionMedia: async () => { calls.push('models'); return { success: true } },
    setDefaultMediaConnection: async (slug) => { calls.push(`default:${slug}`); return { success: true } },
    discoverConnectionMedia: async () => ({ success: true, models: [] }),
    ...over,
  }
}

describe('shouldReseed (unsaved edits survive background refreshes)', () => {
  it('seeds when the dialog opens', () => {
    expect(shouldReseed(null, { open: true, slug: 'a' })).toBe(true)
    expect(shouldReseed({ open: false, slug: 'a' }, { open: true, slug: 'a' })).toBe(true)
  })
  it('does not reseed while open on the same connection (a refresh gives a new object, same slug)', () => {
    expect(shouldReseed({ open: true, slug: 'a' }, { open: true, slug: 'a' })).toBe(false)
  })
  it('reseeds when the slug changes while open', () => {
    expect(shouldReseed({ open: true, slug: 'a' }, { open: true, slug: 'b' })).toBe(true)
  })
  it('never seeds while closed or without a connection', () => {
    expect(shouldReseed({ open: true, slug: 'a' }, { open: false, slug: 'a' })).toBe(false)
    expect(shouldReseed(null, { open: true, slug: null })).toBe(false)
  })
})

describe('rpcFailure', () => {
  it('reads both failure shapes and treats success / unknown as ok', () => {
    expect(rpcFailure({ success: false, error: 'bad slug' })).toBe('bad slug')
    expect(rpcFailure({ ok: false, error: 'nope' })).toBe('nope')
    expect(rpcFailure({ success: false })).toBe('')
    expect(rpcFailure({ error: 'boom' })).toBe('boom')
    expect(rpcFailure({ success: true })).toBeNull()
    expect(rpcFailure({ ok: true })).toBeNull()
    expect(rpcFailure(undefined)).toBeNull()
  })
})

describe('saveMediaSettings (never reports success on failure)', () => {
  it('succeeds and switches the default when asked', async () => {
    const a = api()
    expect(await saveMediaSettings(a, 'conn', media, { want: true, was: false })).toEqual({ ok: true })
    expect(a.calls).toEqual(['models', 'default:conn'])
  })

  it('clears the default with null and skips the call when unchanged', async () => {
    const a = api()
    await saveMediaSettings(a, 'conn', media, { want: false, was: true })
    expect(a.calls).toEqual(['models', 'default:null'])
    const b = api()
    await saveMediaSettings(b, 'conn', media, { want: true, was: true })
    expect(b.calls).toEqual(['models'])
  })

  it('reports a thrown models RPC and stops before the default switch', async () => {
    const a = api({ setConnectionMedia: async () => { throw new Error('socket closed') } })
    expect(await saveMediaSettings(a, 'conn', media, { want: true, was: false }))
      .toEqual({ ok: false, stage: 'models', error: 'socket closed' })
    expect(a.calls).toEqual([])
  })

  it('reports a failed models result', async () => {
    const a = api({ setConnectionMedia: async () => ({ success: false, error: 'invalid' }) })
    expect(await saveMediaSettings(a, 'conn', media, { want: true, was: false }))
      .toEqual({ ok: false, stage: 'models', error: 'invalid' })
  })

  it('reports a failed default switch ({ success: false, error }) as stage "default"', async () => {
    const a = api({ setDefaultMediaConnection: async () => ({ success: false, error: 'Unknown connection' }) })
    expect(await saveMediaSettings(a, 'conn', media, { want: true, was: false }))
      .toEqual({ ok: false, stage: 'default', error: 'Unknown connection' })
  })

  it('reports a thrown default switch', async () => {
    const a = api({ setDefaultMediaConnection: async () => { throw new Error('rejected') } })
    expect(await saveMediaSettings(a, 'conn', media, { want: true, was: false }))
      .toEqual({ ok: false, stage: 'default', error: 'rejected' })
  })
})

describe('discoverMedia', () => {
  it('returns models, and failures instead of throwing', async () => {
    const models = [{ id: 'x', role: 'image' as const }]
    expect(await discoverMedia(api({ discoverConnectionMedia: async () => ({ success: true, models }) }), 's', { style: 'openai' }))
      .toEqual({ ok: true, models })
    expect(await discoverMedia(api({ discoverConnectionMedia: async () => ({ success: false, error: 'HTTP 401' }) }), 's', { style: 'openai' }))
      .toEqual({ ok: false, error: 'HTTP 401' })
    expect(await discoverMedia(api({ discoverConnectionMedia: async () => { throw new Error('offline') } }), 's', { style: 'openai' }))
      .toEqual({ ok: false, error: 'offline' })
  })
})

describe('canHostMediaModels', () => {
  it('hides the entry for OAuth-only connections and ones without a base URL', () => {
    expect(canHostMediaModels({ baseUrl: 'https://api.example.com/v1', authType: 'oauth' })).toBe(false)
    expect(canHostMediaModels({ authType: 'api_key' })).toBe(false)
  })
  it('keeps it for api-key and no-auth connections', () => {
    expect(canHostMediaModels({ baseUrl: 'https://api.example.com/v1', authType: 'api_key' })).toBe(true)
    expect(canHostMediaModels({ baseUrl: 'https://api.example.com/v1', authType: 'api_key_with_endpoint' })).toBe(true)
    expect(canHostMediaModels({ baseUrl: 'http://127.0.0.1:8080/v1', authType: 'none' })).toBe(true)
  })
})
