import { beforeEach, describe, expect, mock, test } from 'bun:test'

// Exercise the hook's real actions with an isolated, synchronous hook host. Async RPC replies
// still settle on the normal event loop; each render reads the accumulated state updates.
let slots: any[] = []
let cursor = 0
const equal = (a: unknown[], b: unknown[]) => a?.length === b?.length && a.every((v, i) => Object.is(v, b[i]))
mock.module('react', () => ({
  useState(initial: any) {
    const i = cursor++
    if (!slots[i]) slots[i] = { value: typeof initial === 'function' ? initial() : initial }
    return [slots[i].value, (next: any) => { slots[i].value = typeof next === 'function' ? next(slots[i].value) : next }]
  },
  useRef(initial: any) { const i = cursor++; return slots[i] ??= { current: initial } },
  useCallback(fn: any, deps: unknown[]) {
    const i = cursor++
    if (!slots[i] || !equal(slots[i].deps, deps)) slots[i] = { deps, value: fn }
    return slots[i].value
  },
  useEffect(fn: () => void | (() => void), deps: unknown[]) {
    const i = cursor++
    if (!slots[i] || !equal(slots[i].deps, deps)) {
      slots[i]?.cleanup?.()
      slots[i] = { deps, cleanup: fn() }
    }
  },
}))
mock.module('@/lib/platform', () => ({ isWebUI: false }))
const { useOnboarding } = await import('./useOnboarding')
const tick = () => new Promise(resolve => setTimeout(resolve, 15))

describe('host-bound Windows onboarding', () => {
  let checks: number, claude: number, copilot: number, browses: number, paths: number, exchanges: number, saves: number, found: boolean
  let mode: 'local' | 'remote', token: string | undefined
  let routeListener: ((state: any) => void) | undefined
  const route = () => ({ mode, status: 'connected', url: 'ws://example.test', nativeSetupWorkspaceId: token ? 'workspace' : undefined, nativeSetupAttachment: token })
  const render = () => {
    cursor = 0
    // eslint-disable-next-line react-hooks/rules-of-hooks -- The isolated host above supplies the mocked React hooks.
    return useOnboarding({ workspaceId: 'workspace', onComplete: () => {} })
  }

  beforeEach(() => {
    slots = []; cursor = 0; checks = claude = copilot = browses = paths = exchanges = saves = 0; found = false; mode = 'local'; token = 'one'; routeListener = undefined
    ;(globalThis as any).window = { electronAPI: {
      getTransportConnectionState: async () => route(),
      onTransportConnectionStateChanged: (cb: any) => { routeListener = cb; cb(route()); return () => {} },
      checkGitBash: async () => { checks++; return { platform: 'win32', found, path: found ? 'C:\\Git\\bin\\bash.exe' : null } },
      browseForGitBash: async () => { browses++; return 'C:\\Git\\bin\\bash.exe' },
      setGitBashPath: async () => { paths++; found = true; return { success: true } },
      startClaudeOAuth: async () => { claude++; return { success: true } },
      exchangeClaudeCode: async () => { exchanges++; return { success: true, token: 'fixture-token' } },
      setupLlmConnection: async () => { saves++; return { success: true } },
      testLlmConnection: async () => ({ success: true }),
      onCopilotDeviceCode: () => () => {},
      startCopilotOAuth: async () => { copilot++; return { success: false } },
      clearClaudeOAuthState: async () => {},
    } }
  })

  test('Copilot reaches OAuth without a Git Bash check on Windows', async () => {
    render().handleSelectProvider('copilot'); await tick()
    const hook = render()
    expect(hook.state.step).toBe('credentials')
    expect(copilot).toBe(1); expect(checks).toBe(0)
  })
  test('Claude offers remediation and resumes OAuth after recheck', async () => {
    render().handleSelectProvider('claude'); await tick()
    let hook = render()
    expect(hook.state.step).toBe('git-bash'); expect(claude).toBe(0)
    found = true
    await hook.handleRecheckGitBash(); await tick(); hook = render()
    expect(hook.state.step).toBe('credentials'); expect(claude).toBe(1)
  })
  test('Claude custom-path remediation resumes the pending credentials flow', async () => {
    render().handleSelectProvider('claude'); await tick()
    expect(render().state.step).toBe('git-bash')
    render().handleUseGitBashPath('C:\\Git\\bin\\bash.exe'); await tick()
    expect(render().state.step).toBe('credentials'); expect(claude).toBe(1)
  })
  test('back from remediation returns to provider choices without starting Claude', async () => {
    render().handleSelectProvider('claude'); await tick()
    render().handleBack()
    expect(render().state.step).toBe('provider-select'); expect(claude).toBe(0)
  })
  test('Pi API credentials do not trigger the Claude prerequisite', async () => {
    render().handleSelectProvider('api_key')
    expect(render().state.step).toBe('credentials'); expect(checks).toBe(0)
  })
  test('editing a Claude API connection checks Bash while editing Pi does not', async () => {
    render().jumpToCredentials('anthropic_api_key', true); await tick()
    expect(render().state.step).toBe('git-bash')
    render().handleBack()
    const before = checks
    render().jumpToCredentials('pi_api_key', false); await tick()
    expect(render().state.step).toBe('credentials'); expect(checks).toBe(before)
  })
  test('missing attachment defers host-specific remediation', async () => {
    token = undefined
    render().handleSelectProvider('claude'); await tick()
    expect(render().state.step).toBe('credentials'); expect(checks).toBe(0); expect(claude).toBe(1)
    expect(await render().handleBrowseGitBash()).toBeNull()
    render().handleUseGitBashPath('C:\\Git\\bin\\bash.exe'); await tick()
    expect(browses).toBe(0); expect(paths).toBe(0)
  })
  test('a remote workspace is never gated by the local desktop probe', async () => {
    mode = 'remote'
    render().handleSelectProvider('claude'); await tick()
    expect(render().state.step).toBe('credentials')
    expect(checks).toBe(0); expect(claude).toBe(1)
  })
  test('a route switch closes pending remediation without starting Claude', async () => {
    render().handleSelectProvider('claude'); await tick()
    expect(render().state.step).toBe('git-bash')
    token = 'two'; routeListener?.(route())
    expect(render().state.step).toBe('provider-select'); expect(claude).toBe(0)
  })
  test('a late Claude check cannot interrupt a newer Copilot selection', async () => {
    const check = Promise.withResolvers<any>()
    ;(window.electronAPI as any).checkGitBash = () => check.promise
    render().handleSelectProvider('claude'); await tick()
    render().handleSelectProvider('copilot'); await tick()
    check.resolve({ platform: 'win32', found: false, path: null }); await tick()
    expect(render().state.step).toBe('credentials'); expect(copilot).toBe(1); expect(claude).toBe(0)
  })
  test('a route switch during recheck cannot resume the old Claude flow', async () => {
    render().handleSelectProvider('claude'); await tick()
    const check = Promise.withResolvers<any>()
    ;(window.electronAPI as any).checkGitBash = () => check.promise
    render().handleRecheckGitBash(); await tick()
    token = 'two'; routeListener?.(route())
    check.resolve({ platform: 'win32', found: true, path: 'C:\\Git\\bin\\bash.exe' }); await tick()
    expect(render().state.step).toBe('provider-select'); expect(claude).toBe(0)
  })
  test('a route switch during path validation cannot resume the old Claude flow', async () => {
    render().handleSelectProvider('claude'); await tick()
    const result = Promise.withResolvers<any>()
    ;(window.electronAPI as any).setGitBashPath = () => result.promise
    render().handleUseGitBashPath('C:\\Git\\bin\\bash.exe'); await tick()
    token = 'two'; routeListener?.(route())
    result.resolve({ success: true }); await tick()
    expect(render().state.step).toBe('provider-select'); expect(claude).toBe(0)
  })
  test('a route switch while browsing discards the selected local path', async () => {
    render().handleSelectProvider('claude'); await tick()
    const dialog = Promise.withResolvers<string | null>()
    ;(window.electronAPI as any).browseForGitBash = () => dialog.promise
    const selection = render().handleBrowseGitBash(); await tick()
    token = 'two'; routeListener?.(route())
    dialog.resolve('C:\\Git\\bin\\bash.exe')
    expect(await selection).toBeNull(); expect(paths).toBe(0)
  })
  test('a replacement observed before the route event discards a browsed path', async () => {
    render().handleSelectProvider('claude'); await tick()
    const dialog = Promise.withResolvers<string | null>()
    ;(window.electronAPI as any).browseForGitBash = () => dialog.promise
    const selection = render().handleBrowseGitBash(); await tick()
    token = 'two'
    dialog.resolve('C:\\Git\\bin\\bash.exe')
    expect(await selection).toBeNull(); expect(render().state.step).toBe('provider-select')
  })
  test('a replacement observed before the route event cannot resume after a path write', async () => {
    render().handleSelectProvider('claude'); await tick()
    const result = Promise.withResolvers<any>()
    ;(window.electronAPI as any).setGitBashPath = () => result.promise
    render().handleUseGitBashPath('C:\\Git\\bin\\bash.exe'); await tick()
    token = 'two'; found = true; result.resolve({ success: true }); await tick()
    expect(claude).toBe(0); expect(render().state.step).toBe('provider-select')
  })
  test('a replacement observed before the route event cannot resume after recheck', async () => {
    render().handleSelectProvider('claude'); await tick()
    const check = Promise.withResolvers<any>()
    ;(window.electronAPI as any).checkGitBash = () => check.promise
    render().handleRecheckGitBash(); await tick()
    token = 'two'; check.resolve({ platform: 'win32', found: true, path: null }); await tick()
    expect(claude).toBe(0); expect(render().state.step).toBe('provider-select')
  })
  for (const delayedRead of [3, 5]) {
    test(`a replacement during route read ${delayedRead} cannot start Claude`, async () => {
      found = true
      const read = Promise.withResolvers<void>()
      let calls = 0
      ;(window.electronAPI as any).getTransportConnectionState = async () => {
        if (++calls === delayedRead) await read.promise
        return route()
      }
      render().handleSelectProvider('claude'); await tick()
      token = 'two'; read.resolve(); await tick()
      expect(claude).toBe(0)
    })
    test(`cancellation during route read ${delayedRead} cannot start Claude`, async () => {
      found = true
      const read = Promise.withResolvers<void>()
      let calls = 0
      ;(window.electronAPI as any).getTransportConnectionState = async () => {
        if (++calls === delayedRead) await read.promise
        return route()
      }
      render().handleSelectProvider('claude'); await tick()
      render().handleCancelOAuth(); read.resolve(); await tick()
      expect(claude).toBe(0); expect(render().state.credentialStatus).toBe('idle')
    })
  }
  test('a replacement before remediation cannot receive a path write or a new probe', async () => {
    render().handleSelectProvider('claude'); await tick()
    const priorChecks = checks
    token = 'two'
    render().handleUseGitBashPath('C:\\Git\\bin\\bash.exe'); await tick()
    expect(paths).toBe(0); expect(checks).toBe(priorChecks); expect(render().state.step).toBe('provider-select')
  })
  test('a remote replacement before remediation never receives a local picker or path write', async () => {
    render().handleSelectProvider('claude'); await tick()
    mode = 'remote'; token = 'two'
    expect(await render().handleBrowseGitBash()).toBeNull()
    render().handleUseGitBashPath('C:\\Git\\bin\\bash.exe'); await tick()
    expect(browses).toBe(0); expect(paths).toBe(0); expect(claude).toBe(0)
  })
  for (const action of ['browse', 'path'] as const) {
    test(`a replacement after the ${action} probe prevents dispatch`, async () => {
      render().handleSelectProvider('claude'); await tick()
      const read = Promise.withResolvers<void>()
      let calls = 0
      ;(window.electronAPI as any).getTransportConnectionState = async () => {
        if (++calls === 3) await read.promise
        return route()
      }
      if (action === 'browse') void render().handleBrowseGitBash()
      else render().handleUseGitBashPath('C:\\Git\\bin\\bash.exe')
      await tick(); token = 'two'; read.resolve(); await tick()
      expect(browses).toBe(0); expect(paths).toBe(0); expect(claude).toBe(0)
    })
  }
  test('a replacement before its route event discards the old OAuth reply', async () => {
    found = true
    const login = Promise.withResolvers<any>()
    ;(window.electronAPI as any).startClaudeOAuth = () => login.promise
    render().handleSelectProvider('claude'); await tick()
    token = 'two'; login.resolve({ success: true }); await tick()
    const hook = render()
    expect(hook.isWaitingForCode).toBe(false); expect(hook.state.credentialStatus).toBe('idle')
  })
  test('a late Claude OAuth reply cannot update a switched workspace', async () => {
    found = true
    const login = Promise.withResolvers<any>()
    ;(window.electronAPI as any).startClaudeOAuth = () => login.promise
    render().handleSelectProvider('claude'); await tick()
    token = 'two'; routeListener?.(route())
    login.resolve({ success: true }); await tick()
    const hook = render()
    expect(hook.isWaitingForCode).toBe(false)
    expect(hook.state.credentialStatus).toBe('idle')
  })
  test('a late Claude OAuth reply cannot undo cancellation', async () => {
    found = true
    const login = Promise.withResolvers<any>()
    ;(window.electronAPI as any).startClaudeOAuth = () => login.promise
    render().handleSelectProvider('claude'); await tick()
    render().handleCancelOAuth(); await tick()
    login.resolve({ success: true }); await tick()
    const hook = render()
    expect(hook.isWaitingForCode).toBe(false)
    expect(hook.state.credentialStatus).toBe('idle')
  })
  test('Claude authorization code completes on the same attachment', async () => {
    found = true
    render().handleSelectProvider('claude'); await tick()
    expect(render().isWaitingForCode).toBe(true)
    render().handleSubmitAuthCode('fixture-code'); await tick()
    expect(exchanges).toBe(1); expect(saves).toBe(1); expect(render().state.step).toBe('complete')
  })
  test('a replacement before code submission cannot exchange the old code', async () => {
    found = true
    render().handleSelectProvider('claude'); await tick()
    token = 'two'; render().handleSubmitAuthCode('fixture-code'); await tick()
    expect(exchanges).toBe(0); expect(saves).toBe(0); expect(render().isWaitingForCode).toBe(false)
  })
  test('a replacement during code exchange cannot save the old account', async () => {
    found = true
    const exchange = Promise.withResolvers<any>()
    ;(window.electronAPI as any).exchangeClaudeCode = () => { exchanges++; return exchange.promise }
    render().handleSelectProvider('claude'); await tick()
    render().handleSubmitAuthCode('fixture-code'); await tick()
    token = 'two'; exchange.resolve({ success: true, token: 'fixture-token' }); await tick()
    expect(exchanges).toBe(1); expect(saves).toBe(0); expect(render().isWaitingForCode).toBe(false)
  })
  test('a replacement during an already-dispatched save cannot continue validation', async () => {
    found = true
    const save = Promise.withResolvers<any>()
    let tests = 0
    ;(window.electronAPI as any).setupLlmConnection = () => { saves++; return save.promise }
    ;(window.electronAPI as any).testLlmConnection = async () => { tests++; return { success: true } }
    render().handleSelectProvider('claude'); await tick()
    render().handleSubmitAuthCode('fixture-code'); await tick()
    token = 'two'; save.resolve({ success: true }); await tick()
    expect(saves).toBe(1); expect(tests).toBe(0); expect(render().state.step).not.toBe('complete')
  })
  test('a replacement during validation cannot complete the old login', async () => {
    found = true
    const validation = Promise.withResolvers<any>()
    ;(window.electronAPI as any).testLlmConnection = () => validation.promise
    render().handleSelectProvider('claude'); await tick()
    render().handleSubmitAuthCode('fixture-code'); await tick()
    token = 'two'; validation.resolve({ success: true }); await tick()
    expect(render().state.step).not.toBe('complete')
  })
  test('a duplicate custom-path submission does not dispatch a second write', async () => {
    render().handleSelectProvider('claude'); await tick()
    const pending = Promise.withResolvers<any>()
    ;(window.electronAPI as any).setGitBashPath = () => { paths++; return pending.promise }
    render().handleUseGitBashPath('C:\\Git\\bin\\bash.exe'); await tick()
    render().handleUseGitBashPath('C:\\Git\\bin\\bash.exe'); await tick()
    expect(paths).toBe(1)
    found = true; pending.resolve({ success: true }); await tick()
    expect(render().state.step).toBe('credentials'); expect(claude).toBe(1)
  })

  test('direct Codex account sign-in and readiness keep the local attachment through retry and cancellation', async () => {
    const start = mock(async (_attachment?: string) => ({ success: false }))
    const cancel = mock(async (_attachment?: string) => ({ success: true }))
    const verify = mock(async (_slug: string, _attachment?: string) => ({ success: true }))
    Object.assign(window.electronAPI, {
      startCodexOAuth: start,
      cancelCodexOAuth: cancel,
      testLlmConnection: verify,
      onCodexDeviceCode: () => () => {},
    })
    render().handleStartOAuth('codex_native', undefined, { windowsDirectAttachment: 'one' })
    await tick()
    expect(start.mock.calls).toEqual([['one']])

    // The selected account host belongs to this attempt, not the new routed workspace.
    token = 'two'
    const pending = Promise.withResolvers<{ success: boolean }>()
    start.mockImplementationOnce(() => pending.promise)
    render().handleStartOAuth()
    await tick()
    expect(start.mock.calls).toEqual([['one'], ['one']])
    render().handleCancelOAuth()
    pending.resolve({ success: true })
    await tick()
    expect(cancel.mock.calls).toEqual([['one']])
    expect(verify).not.toHaveBeenCalled()

    start.mockResolvedValueOnce({ success: true })
    render().handleStartOAuth()
    await tick()
    expect(verify.mock.calls).toEqual([['chatgpt-codex-native', 'one']])
  })
})
