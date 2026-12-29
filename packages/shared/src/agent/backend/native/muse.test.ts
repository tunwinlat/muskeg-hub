import { describe, expect, test } from 'bun:test'
import { muse } from './muse'
import type { NativeRpc, NativeTurn } from './types'

function fixture(options: { experimental?: boolean; loggedIn?: boolean; loginError?: number; outcome?: string; url?: string; code?: string; emptyModels?: boolean; modelError?: boolean } = {}) {
  const calls: string[] = []
  let handler: (method: string, params: any) => void = () => {}
  let authenticated = !!options.loggedIn
  const rpc: NativeRpc = {
    cwd: '/workspace',
    async request<T>(method: string, params: any): Promise<T> {
      calls.push(method)
      let result: any
      if (method === 'initialize') {
        expect(params.capabilities.experimentalApi).toBe(true)
        result = { experimentalApi: options.experimental !== false }
      } else if (method === 'account/read') result = { state: authenticated ? 'accountLogin' : 'loggedOut', credentialRequired: true }
      else if (method === 'model/list') {
        if (options.modelError) throw new Error('sensitive provider detail')
        result = { models: options.emptyModels ? [] : [{ modelId: 'example-model', displayLabel: 'Example' }] }
      }
      else if (method === 'account/loginStart') {
        expect(params).toEqual({ type: 'deviceCode' })
        if (options.loginError) throw Object.assign(new Error('unsupported'), { code: options.loginError })
        if (options.outcome) {
          authenticated = options.outcome === 'granted'
          handler('account/loginCompleted', { outcome: options.outcome })
        }
        result = { verificationUrl: options.url ?? 'https://auth.meta.com/device', userCode: options.code ?? 'TEST-CODE' }
      } else if (method === 'account/loginCancel') result = { cancelled: true }
      else throw new Error(`unexpected ${method}`)
      return result as T
    },
    notify(method) { calls.push(method) },
    onNotification(fn) { handler = fn },
    onRequest() {},
  }
  return { rpc, calls }
}

describe('Muse MSP adapter', () => {
  test('handshakes before account and model discovery', async () => {
    const { rpc, calls } = fixture({ loggedIn: true })
    expect(await muse.status(rpc)).toEqual({ state: 'connected', models: [{ id: 'example-model', name: 'Example' }] })
    expect(calls).toEqual(['initialize', 'initialized', 'account/read', 'model/list'])
  })
  test('reports signed out and supports terminal fallback on unsupported account API', async () => {
    expect(await muse.status(fixture().rpc)).toEqual({ state: 'signed-out' })
    expect(await muse.status(fixture({ experimental: false }).rpc)).toEqual({ state: 'outdated' })
    const closing = fixture().rpc
    expect(await muse.login({ ...closing, closed: Promise.resolve(new Error('closed')) }, () => {})).toEqual({ state: 'cancelled' })
    expect(await muse.login(fixture({ loginError: -32601 }).rpc, () => {})).toEqual({ state: 'signed-out', terminalLogin: true })
  })
  test('device flow handles completion even before the start reply and verifies account', async () => {
    const { rpc } = fixture({ outcome: 'granted' })
    const shown: unknown[] = []
    expect(await muse.login(rpc, value => shown.push(value))).toEqual({ state: 'connected', models: [{ id: 'example-model', name: 'Example' }] })
    expect(shown).toEqual([{ state: 'pending', url: 'https://auth.meta.com/device', code: 'TEST-CODE' }])
  })
  test('denies invalid challenge URLs and distinguishes cancellation', async () => {
    expect(await muse.login(fixture({ url: 'http://example.com' }).rpc, () => { throw new Error('unexpected challenge') })).toEqual({ state: 'error' })
    expect(await muse.login(fixture({ outcome: 'cancelled' }).rpc, () => {})).toEqual({ state: 'cancelled' })
  })
  test('refuses untrusted or malformed challenges and cancels the started flow', async () => {
    for (const options of [{ url: 'https://auth.meta.com.evil.example/device' }, { url: 'https://auth.meta.com:444/device' }, { code: 'secret\nline' }, { url: `https://auth.meta.com/${'x'.repeat(2048)}` }]) {
      const f = fixture(options)
      expect(await muse.login(f.rpc, () => { throw new Error('unexpected') })).toEqual({ state: 'error' })
      expect(f.calls.at(-1)).toBe('account/loginCancel')
    }
  })
  test('requires discovered models for status and after device login', async () => {
    expect(await muse.status(fixture({ loggedIn: true, emptyModels: true }).rpc)).toEqual({ state: 'error' })
    expect(await muse.login(fixture({ outcome: 'granted', emptyModels: true }).rpc, () => {})).toEqual({ state: 'error' })
    expect(await muse.login(fixture({ outcome: 'expired' }).rpc, () => {})).toEqual({ state: 'expired' })
    expect(await muse.login(fixture({ outcome: 'granted', modelError: true }).rpc, () => {})).toEqual({ state: 'error' })
    expect(await muse.login(fixture({ outcome: 'denied' }).rpc, () => {})).toEqual({ state: 'error' })
  })
  test('abort during loginStart sends a parameterless cancel without showing a challenge', async () => {
    const base = fixture().rpc
    const controller = new AbortController()
    let started!: () => void
    const startedPromise = new Promise<void>(resolve => { started = resolve })
    let cancelled = false
    const rpc: NativeRpc = { ...base, async request<T>(method: string, params: unknown): Promise<T> {
      if (method === 'account/loginStart') { started(); return await new Promise<T>(() => {}) }
      if (method === 'account/loginCancel') { expect(params).toBeUndefined(); cancelled = true; return {} as T }
      return base.request<T>(method, params)
    } }
    const result = muse.login(rpc, () => { throw new Error('unexpected challenge') }, controller.signal)
    await startedPromise
    controller.abort()
    expect(await result).toEqual({ state: 'cancelled' })
    expect(cancelled).toBe(true)
  })
  test('non Execute turns fail before any provider RPC', async () => {
    const { rpc, calls } = fixture()
    for (const permissionMode of ['safe', 'ask', 'guarded'] as const) {
      await expect(muse.turn(rpc, { permissionMode } as NativeTurn)).rejects.toThrow('Execute mode')
    }
    expect(calls).toEqual([])
  })
})

function turnFixture(opts: { resume?: boolean; cancel?: boolean; mismatch?: boolean; fail?: boolean; unsafePosture?: boolean; readPath?: string; rejectRead?: boolean } = {}) {
  let emit: (method: string, params: any) => void = () => {}
  let serverRequest: (method: string, params: unknown) => Promise<unknown>
  const calls: Array<[string, any]> = []
  const events: any[] = []
  const prompts: unknown[] = []
  const controller = new AbortController()
  const rpc: NativeRpc = {
    cwd: '/workspace',
    async request<T>(method: string, params: any): Promise<T> {
      calls.push([method, params])
      let result: any = {}
      if (method === 'initialize') result = { experimentalApi: true }
      else if (method === 'session/start' || method === 'session/resume') result = { session: { sessionId: 'session', modelId: opts.mismatch ? 'other' : 'model', workspaceRoot: '/workspace', activeTurnId: null }, pendingRequests: [] }
      else if (method === 'session/setApprovalMode') {
        result = {
          status: 'accepted',
          applyOutcome: opts.resume ? 'completed' : 'noop',
          effectiveMode: { mode: opts.unsafePosture ? 'allowAll' : 'denyUnmatched' },
        }
      }
      else if (method === 'turn/start') {
        emit('item/started', { sessionId: 'session', item: { turnId: 'turn', itemId: 'item', kind: 'agentMessage' } })
        emit('item/delta', { sessionId: 'session', itemId: 'item', delta: 'hello' })
        emit('item/completed', { sessionId: 'session', item: { turnId: 'turn', itemId: 'item', kind: 'agentMessage', text: 'hello!' } })
        emit('item/completed', { sessionId: 'other', item: { turnId: 'turn', itemId: 'ignored', kind: 'agentMessage', text: 'foreign' } })
        emit('item/started', { sessionId: 'session', item: { turnId: 'turn', itemId: 'tool-1', kind: 'toolCall', tool: 'shell', args: '{"command":"pwd"}' } })
        emit('item/completed', { sessionId: 'session', item: { turnId: 'turn', itemId: 'tool-1', kind: 'toolCall', tool: 'shell', status: 'completed', result: 'ok' } })
        const approval = {
          sessionId: 'session', turnId: 'turn', approvalId: 'approval', protectedWrite: false, judgeEscalated: false,
          subject: opts.readPath ? { kind: 'fileAccess', access: 'read', path: opts.readPath } : { kind: 'shell', command: 'pwd' },
          currentRequirementId: { approvalId: 'approval', sourceIndex: 0 },
          availableChoices: [{ choiceId: 'reject', decision: 'denied', scope: 'once' }, { choiceId: 'remember', decision: 'approved', scope: 'session' }, { choiceId: 'allow', decision: 'approved', scope: 'once' }],
        }
        emit('approval/requested', approval)
        expect(await serverRequest('approval/request', approval)).toEqual({})
        result = { turnId: 'turn', disposition: 'started' }
      } else if (method === 'approval/decide') {
        if (!opts.cancel) emit('turn/completed', { sessionId: 'session', turnId: 'turn', terminal: opts.fail ? 'failed' : 'completed' })
      } else if (method === 'turn/interrupt') result = {}
      else throw new Error(`unexpected ${method}`)
      return result as T
    },
    notify() {}, onNotification(fn) { emit = fn }, onRequest(fn) { serverRequest = fn },
  }
  const turn: NativeTurn = { cwd: '/workspace', model: 'model', prompt: 'hello', sessionId: opts.resume ? 'session' : undefined, permissionMode: 'allow-all', signal: controller.signal, approve: async (tool, input) => { prompts.push([tool, input]); return !opts.rejectRead }, onSession() {}, onEvent(e) { events.push(e) } }
  return { rpc, turn, calls, events, controller, prompts }
}

test('Muse starts or resumes, correlates streamed items and denies approvals', async () => {
  for (const resume of [false, true]) {
    const f = turnFixture({ resume })
    await muse.turn(f.rpc, f.turn)
    expect(f.calls.map(c => c[0])).toEqual(['initialize', resume ? 'session/resume' : 'session/start', 'session/setApprovalMode', 'turn/start', 'approval/decide'])
    expect(f.calls[1]?.[1].modelId).toBe('model')
    if (resume) expect(f.calls[1]?.[1]).toMatchObject({ excludeItems: true, approvalRules: [], commandId: expect.stringMatching(/^[0-9a-f-]{14}7/) })
    expect(f.calls.at(-1)?.[1].choiceId).toBe('reject')
    expect(f.prompts).toEqual([])
    expect(f.events).toEqual([{ type: 'text_delta', text: 'hello' }, { type: 'text_complete', text: 'hello!' }, { type: 'tool_start', toolUseId: 'tool-1', toolName: 'shell', input: { command: 'pwd' } }, { type: 'tool_result', toolUseId: 'tool-1', toolName: 'shell', isError: false, result: 'ok' }])
  }
})
test('Muse prompts once for a workspace read and refuses traversal without prompting', async () => {
  const safe = turnFixture({ readPath: 'docs/guide.md' })
  await muse.turn(safe.rpc, safe.turn)
  expect(safe.prompts).toEqual([['Read', { path: 'docs/guide.md' }]])
  expect(safe.calls.at(-1)?.[1].choiceId).toBe('allow')
  const declined = turnFixture({ readPath: 'docs/guide.md', rejectRead: true })
  await muse.turn(declined.rpc, declined.turn)
  expect(declined.prompts).toHaveLength(1)
  expect(declined.calls.at(-1)?.[1].choiceId).toBe('reject')
  const unsafe = turnFixture({ readPath: '../guide.md' })
  await muse.turn(unsafe.rpc, unsafe.turn)
  expect(unsafe.prompts).toEqual([])
  expect(unsafe.calls.at(-1)?.[1].choiceId).toBe('reject')
})
test('Muse refuses mismatched sessions and failed turns', async () => {
  const bad = turnFixture({ mismatch: true })
  await expect(muse.turn(bad.rpc, bad.turn)).rejects.toThrow('did not match')
  expect(bad.calls.some(c => c[0] === 'turn/start')).toBe(false)
  const failed = turnFixture({ fail: true })
  await expect(muse.turn(failed.rpc, failed.turn)).rejects.toThrow('did not complete')
})
test('Muse rejects an accepted no-op if the effective approval mode is unsafe', async () => {
  const f = turnFixture({ unsafePosture: true })
  await expect(muse.turn(f.rpc, f.turn)).rejects.toThrow('approval posture not applied')
  expect(f.calls.some(([method]) => method === 'turn/start')).toBe(false)
})
test('Muse attempts bounded interrupt on cancellation', async () => {
  const f = turnFixture({ cancel: true })
  const result = muse.turn(f.rpc, f.turn)
  await new Promise(resolve => setTimeout(resolve, 5))
  f.controller.abort()
  await expect(result).rejects.toThrow('cancelled')
  expect(f.calls.find(c => c[0] === 'turn/interrupt')?.[1].turnId).toBe('turn')
})
