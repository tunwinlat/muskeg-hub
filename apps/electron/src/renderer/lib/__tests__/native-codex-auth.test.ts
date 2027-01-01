import { describe, expect, it } from 'bun:test'
import { nativeCodexVerificationUrl, runNativeCodexSignIn, signOutOfNativeCodex } from '../native-codex-auth'

describe('signOutOfNativeCodex', () => {
  it('succeeds only when the server reports success', async () => {
    expect(await signOutOfNativeCodex({ logoutCodex: async () => ({ success: true }) })).toEqual({ ok: true })
  })

  it('surfaces the server error from a resolved { success: false }', async () => {
    expect(await signOutOfNativeCodex({
      logoutCodex: async () => ({ success: false, error: 'Codex app-server disconnected' }),
    })).toEqual({ ok: false, error: 'Codex app-server disconnected' })
  })

  it('falls back to a generic error when the server gives none', async () => {
    expect(await signOutOfNativeCodex({ logoutCodex: async () => ({ success: false, error: '  ' }) }))
      .toEqual({ ok: false, error: 'Sign-out failed' })
  })

  it('reports a rejected RPC (e.g. transport down) as a failure', async () => {
    expect(await signOutOfNativeCodex({ logoutCodex: async () => { throw new Error('Not connected') } }))
      .toEqual({ ok: false, error: 'Not connected' })
  })
})

describe('signOutOfNativeCodex fallback text', () => {
  it('uses the caller-supplied (translated) fallback', async () => {
    expect(await signOutOfNativeCodex({ logoutCodex: async () => ({ success: false }) }, 'Abmeldung fehlgeschlagen'))
      .toEqual({ ok: false, error: 'Abmeldung fehlgeschlagen' })
    expect(await signOutOfNativeCodex({ logoutCodex: async () => { throw new Error('') } }, 'Abmeldung fehlgeschlagen'))
      .toEqual({ ok: false, error: 'Abmeldung fehlgeschlagen' })
  })
})

describe('runNativeCodexSignIn', () => {
  const messages = { signInFailed: 'sign-in failed (i18n)', notReady: 'not ready (i18n)' }
  const setup = (api: Partial<Parameters<typeof runNativeCodexSignIn>[0]>, current = () => true) => {
    const saved: string[] = []
    const tested: string[] = []
    const fullApi = {
      startCodexOAuth: async () => ({ success: true, connectionSlug: 'my-codex' }),
      testLlmConnection: async (slug: string) => { tested.push(slug); return { success: true } },
      ...api,
    }
    return {
      saved, tested,
      run: () => runNativeCodexSignIn(fullApi, { isCurrent: current, onConnectionSaved: () => saved.push('x'), messages }),
    }
  }

  it('notifies the caller once sign-in succeeded so the connection list refreshes at once', async () => {
    const t = setup({})
    expect(await t.run()).toEqual({ ok: true })
    expect(t.saved).toHaveLength(1)
    expect(t.tested).toEqual(['my-codex'])
  })

  it('defaults the connection slug when the server sends none', async () => {
    const t = setup({ startCodexOAuth: async () => ({ success: true }) })
    await t.run()
    expect(t.tested).toEqual(['chatgpt-codex-native'])
  })

  it('refreshes the list even when the readiness check fails (the connection exists)', async () => {
    const t = setup({ testLlmConnection: async () => ({ success: false }) })
    expect(await t.run()).toEqual({ ok: false, error: 'not ready (i18n)' })
    expect(t.saved).toHaveLength(1)
  })

  it('reports the server error, or the translated fallback, and does not notify on a failed sign-in', async () => {
    const withText = setup({ startCodexOAuth: async () => ({ success: false, error: 'Sign-in was cancelled.' }) })
    expect(await withText.run()).toEqual({ ok: false, error: 'Sign-in was cancelled.' })
    const without = setup({ startCodexOAuth: async () => ({ success: false }) })
    expect(await without.run()).toEqual({ ok: false, error: 'sign-in failed (i18n)' })
    expect(withText.saved).toHaveLength(0)
    expect(without.saved).toHaveLength(0)
    expect(without.tested).toHaveLength(0)
  })

  it('distinguishes successful sign-in from a readiness failure', async () => {
    const t = setup({ testLlmConnection: async () => ({ success: false, error: 'app-server missing' }) })
    expect(await t.run()).toEqual({ ok: false, error: 'not ready (i18n): app-server missing' })
  })

  it('keeps the signed-in context when the readiness RPC rejects', async () => {
    const t = setup({ testLlmConnection: async () => { throw new Error('disconnected') } })
    expect(await t.run()).toEqual({ ok: false, error: 'not ready (i18n): disconnected' })
    expect(t.saved).toHaveLength(1)
  })

  it('drops the outcome of an attempt the user already cancelled', async () => {
    let current = true
    const t = setup({
      startCodexOAuth: async () => { current = false; return { success: true, connectionSlug: 'my-codex' } },
    }, () => current)
    expect(await t.run()).toBeNull()
    expect(t.saved).toHaveLength(0)
    expect(t.tested).toHaveLength(0)
  })

  it('drops a readiness result that arrives after cancel', async () => {
    let current = true
    const t = setup({ testLlmConnection: async () => { current = false; return { success: true } } }, () => current)
    expect(await t.run()).toBeNull()
  })

  it('does not surface a rejection that arrives after the user cancelled', async () => {
    let current = true
    const t = setup({
      startCodexOAuth: async () => { current = false; throw new Error('Not connected') },
    }, () => current)
    expect(await t.run()).toBeNull()
    expect(t.saved).toHaveLength(0)
  })

  it('does not surface a readiness-check rejection after cancel either', async () => {
    let current = true
    const t = setup({
      testLlmConnection: async () => { current = false; throw new Error('Not connected') },
    }, () => current)
    expect(await t.run()).toBeNull()
  })

  it('lets a rejected RPC reach the caller (the hook shows it as an error)', async () => {
    const t = setup({ startCodexOAuth: async () => { throw new Error('Not connected') } })
    await expect(t.run()).rejects.toThrow('Not connected')
  })
})

describe('nativeCodexVerificationUrl', () => {
  it('accepts the https device page', () => {
    expect(nativeCodexVerificationUrl('https://auth.openai.com/codex/device'))
      .toBe('https://auth.openai.com/codex/device')
  })

  it('rejects missing, relative, non-https, and credential-bearing URLs', () => {
    for (const uri of [undefined, '', 'auth.openai.com/codex/device', 'http://auth.openai.com/codex/device',
      'javascript:alert(1)', 'file:///etc/passwd', 'https://user:pw@auth.openai.com/']) {
      expect(nativeCodexVerificationUrl(uri)).toBeNull()
    }
  })
})
