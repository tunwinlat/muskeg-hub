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

describe('provider-scoped Git Bash onboarding', () => {
  let checks: number, claude: number, copilot: number, browses: number, paths: number, found: boolean
  let mode: 'local' | 'remote', token: string | undefined
  let routeListener: ((state: any) => void) | undefined
  const route = () => ({ mode, status: 'connected', url: 'ws://example.test', nativeSetupWorkspaceId: token ? 'workspace' : undefined, nativeSetupAttachment: token })
  const render = () => { cursor = 0; return useOnboarding({ workspaceId: 'workspace', onComplete: () => {} }) }

  beforeEach(() => {
    slots = []; cursor = 0; checks = claude = copilot = browses = paths = 0; found = false; mode = 'local'; token = 'one'; routeListener = undefined
    ;(globalThis as any).window = { electronAPI: {
      getTransportConnectionState: async () => route(),
      onTransportConnectionStateChanged: (cb: any) => { routeListener = cb; cb(route()); return () => {} },
      checkGitBash: async () => { checks++; return { platform: 'win32', found, path: found ? 'C:\\Git\\bin\\bash.exe' : null } },
      browseForGitBash: async () => { browses++; return 'C:\\Git\\bin\\bash.exe' },
      setGitBashPath: async () => { paths++; found = true; return { success: true } },
      startClaudeOAuth: async () => { claude++; return { success: true } },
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
})
