import { describe, expect, test } from 'bun:test'
import { antigravity } from './antigravity.ts'
import type { NativeRpc, NativeStatus, NativeTurn } from './types.ts'

type Handler = (method: string, params: unknown) => unknown

function mockRpc(handler: Handler) {
  const calls: Array<[string, unknown]> = []
  const notifications: Array<[string, unknown]> = []
  let incoming: Parameters<NativeRpc['onRequest']>[0] = async () => { throw new Error('No handler') }
  let notification: Parameters<NativeRpc['onNotification']>[0] = () => {}
  const rpc: NativeRpc = {
    cwd: '/neutral',
    async request<T>(method: string, params: unknown) {
      calls.push([method, params])
      return await handler(method, params) as T
    },
    notify(method, params) { notifications.push([method, params]) },
    onNotification(value) { notification = value },
    onRequest(value) { incoming = value },
  }
  return {
    rpc, calls, notifications,
    receive: (method: string, params: unknown) => incoming(method, params),
    update: (update: object, sessionId = 's') => notification('session/update', { sessionId, update }),
  }
}

const error = (code: number) => Object.assign(new Error('private provider detail'), { code })
const models = (currentValue = 'model-a') => ({
  configOptions: [{
    id: 'model-picker', category: 'model', type: 'select', currentValue,
    options: [{ value: 'model-a', name: 'Model A' },
      { group: 'other', options: [{ value: 'model-b', name: 'Model B' }] }],
  }],
})
const basicTurn = (overrides: Partial<NativeTurn> = {}): NativeTurn => ({
  cwd: '/workspace', model: '', prompt: 'Hello', permissionMode: 'allow-all',
  signal: new AbortController().signal, approve: async () => false,
  onSession() {}, onEvent() {}, ...overrides,
})

describe('Antigravity ACP setup', () => {
  test('verifies authentication and discovers models in the neutral directory', async () => {
    const connection = mockRpc(method => method === 'initialize'
      ? { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } }
      : { sessionId: 's', ...models() })
    expect(await antigravity.status(connection.rpc)).toEqual({
      state: 'connected',
      models: [{ id: 'model-a', name: 'Model A' }, { id: 'model-b', name: 'Model B' }],
    })
    expect(connection.calls.slice(1)).toEqual([
      ['session/new', { cwd: '/neutral', mcpServers: [] }],
      ['session/close', { sessionId: 's' }],
    ])
  })

  test('classifies auth-required, outdated, and generic errors', async () => {
    for (const [code, status] of [
      [-32000, { state: 'signed-out', terminalLogin: true }],
      [-32601, { state: 'outdated' }],
      [-32603, { state: 'error' }],
    ] as const) {
      const connection = mockRpc(method => {
        if (method === 'initialize') return { protocolVersion: 1 }
        throw error(code)
      })
      expect(await antigravity.status(connection.rpc)).toEqual(status)
    }
    expect(await antigravity.status(mockRpc(() => ({ protocolVersion: 2 })).rpc)).toEqual({ state: 'outdated' })
  })

  test('uses advertised Google browser authentication, then verifies a session', async () => {
    const challenges: unknown[] = []
    let authenticated = false
    const connection = mockRpc((method, params) => {
      if (method === 'initialize') return { protocolVersion: 1, authMethods: [{ id: 'oauth-personal' }] }
      if (method === 'authenticate') {
        expect(params).toEqual({ methodId: 'oauth-personal' })
        authenticated = true
        return {}
      }
      if (!authenticated) throw error(-32000)
      return { sessionId: 's', ...models() }
    })
    expect((await antigravity.login(connection.rpc, state => challenges.push(state))).state).toBe('connected')
    expect(challenges).toEqual([{ state: 'pending', terminalLogin: true }])
    expect(connection.calls.map(([method]) => method)).toEqual(['initialize', 'session/new', 'authenticate', 'session/new'])
  })

  test('keeps browser login available on status and after rejected Google sign-in', async () => {
    for (const type of [undefined, 'agent', 'terminal', 'unknown']) {
      const connection = mockRpc(method => {
        if (method === 'initialize') return { protocolVersion: 1, authMethods: [{ id: 'oauth-personal', type }] }
        throw error(-32000)
      })
      const canSignIn = type === undefined || type === 'agent'
      const expected: NativeStatus = canSignIn ? { state: 'signed-out' } : { state: 'signed-out', terminalLogin: true }
      expect(await antigravity.status(connection.rpc)).toEqual(expected)
      expect(await antigravity.login(connection.rpc, () => {})).toEqual(expected)
      expect(connection.calls.some(([method]) => method === 'authenticate')).toBe(canSignIn)
    }
  })

  test('keeps preexisting host authentication and does not invoke terminal auth through RPC', async () => {
    for (const signedIn of [true, false]) {
      const connection = mockRpc(method => {
        if (method === 'initialize') {
          return { protocolVersion: 1, authMethods: [{ id: 'oauth-personal', type: 'terminal' }] }
        }
        if (!signedIn) throw error(-32000)
        return { sessionId: 's', ...models() }
      })
      expect(await antigravity.login(connection.rpc, () => { throw new Error('Unexpected challenge') })).toEqual(
        signedIn ? { state: 'connected', models: [{ id: 'model-a', name: 'Model A' }, { id: 'model-b', name: 'Model B' }] } : { state: 'signed-out', terminalLogin: true })
      expect(connection.calls.map(([method]) => method)).toEqual(['initialize', 'session/new'])
    }
  })

  test('handles a cancelled authentication without probing again', async () => {
    const connection = mockRpc(method => {
      if (method === 'initialize') return { protocolVersion: 1, authMethods: [{ id: 'oauth-personal' }] }
      throw error(method === 'authenticate' ? -32800 : -32000)
    })
    expect(await antigravity.login(connection.rpc, () => {})).toEqual({ state: 'cancelled' })
  })

  test('requires a usable model before reporting readiness and closes the probe', async () => {
    const connection = mockRpc(method => method === 'initialize'
      ? { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } }
      : { sessionId: 's', configOptions: [{ id: 'model', type: 'select', options: [{ value: '', name: 'bad' }] }] })
    expect(await antigravity.status(connection.rpc)).toEqual({ state: 'error' })
    expect(await antigravity.login(connection.rpc, () => { throw new Error('unexpected') })).toEqual({ state: 'error' })
    expect(connection.calls.filter(([method]) => method === 'session/close')).toHaveLength(2)
  })
})

describe('Antigravity ACP turns', () => {
  test('selects the model, uses the workspace, and maps only this session’s updates', async () => {
    const events: unknown[] = []
    const sessions: string[] = []
    const connection = mockRpc((method, params) => {
      if (method === 'initialize') return { protocolVersion: 1 }
      if (method === 'session/new') return { sessionId: 's', ...models() }
      if (method === 'session/set_config_option') return models('model-b')
      expect(params).toEqual({ sessionId: 's', prompt: [{ type: 'text', text: 'Hello' }] })
      connection.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'foreign' } }, 'other')
      connection.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } })
      connection.update({ sessionUpdate: 'tool_call', toolCallId: 't', kind: 'read', status: 'pending' })
      connection.update({ sessionUpdate: 'tool_call_update', toolCallId: 't', status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'done' } }] })
      return { stopReason: 'end_turn' }
    })
    await antigravity.turn(connection.rpc, basicTurn({
      model: 'model-b', onSession: id => sessions.push(id), onEvent: event => events.push(event),
    }))
    expect(sessions).toEqual(['s'])
    expect(connection.calls.slice(1, 3)).toEqual([
      ['session/new', { cwd: '/workspace', mcpServers: [] }],
      ['session/set_config_option', { sessionId: 's', configId: 'model-picker', value: 'model-b' }],
    ])
    expect(events).toEqual([
      { type: 'text_delta', text: 'OK' },
      { type: 'text_complete', text: 'OK', isIntermediate: true },
      { type: 'tool_start', toolName: 'read', toolUseId: 't', displayName: undefined, input: {} },
      { type: 'tool_result', toolName: 'read', toolUseId: 't', isError: false, result: 'done' },
    ])
  })

  test('requires a confirmed effective model for Standard while retaining Public legacy behavior', async () => {
    const legacy = (currentModelId = 'model-a') => ({ models: { currentModelId, availableModels: [
      { modelId: 'model-a', name: 'Model A' }, { modelId: 'model-b', name: 'Model B' },
    ] } })
    for (const scenario of [
      { name: 'same model', session: legacy('model-b'), response: {}, model: 'model-b', standard: true, accepted: true },
      { name: 'modern confirmed', session: models(), response: models('model-b'), model: 'model-b', standard: true, accepted: true },
      { name: 'modern mismatch', session: models(), response: models('model-a'), model: 'model-b', standard: true, accepted: false },
      { name: 'legacy unconfirmed', session: legacy(), response: {}, model: 'model-b', standard: true, accepted: false },
      { name: 'legacy mismatch', session: legacy(), response: legacy('model-a'), model: 'model-b', standard: true, accepted: false },
      { name: 'legacy confirmed', session: legacy(), response: legacy('model-b'), model: 'model-b', standard: true, accepted: true },
      { name: 'missing selected model', session: legacy(), response: {}, model: '', standard: true, accepted: false },
      { name: 'public legacy unchanged', session: legacy(), response: {}, model: 'model-b', standard: false, accepted: true },
    ]) {
      const connection = mockRpc(method => {
        if (method === 'initialize') return { protocolVersion: 1 }
        if (method === 'session/new') return { sessionId: 's', ...scenario.session }
        if (method === 'session/set_model' || method === 'session/set_config_option') return scenario.response
        if (method === 'session/prompt') return { stopReason: 'end_turn' }
        throw new Error('Unexpected request: ' + method)
      })
      const request = antigravity.turn(connection.rpc, basicTurn({ model: scenario.model, requireConfirmedModel: scenario.standard }))
      if (scenario.accepted) await request
      else await expect(request).rejects.toThrow()
      expect(connection.calls.some(([method]) => method === 'session/prompt')).toBe(scenario.accepted)
    }
  })

  test('uses resume or load and never silently creates a replacement session', async () => {
    for (const [capabilities, method] of [
      [{ sessionCapabilities: { resume: {} } }, 'session/resume'],
      [{ loadSession: true }, 'session/load'],
    ] as const) {
      const connection = mockRpc(name => {
        if (name === 'initialize') return { protocolVersion: 1, agentCapabilities: capabilities }
        if (name === method) {
          connection.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replay' } })
          return {}
        }
        return { stopReason: 'end_turn' }
      })
      await antigravity.turn(connection.rpc, basicTurn({ sessionId: 's', onEvent: () => {
        throw new Error('Unexpected replay')
      } }))
      expect(connection.calls[1]).toEqual([method, { sessionId: 's', cwd: '/workspace', mcpServers: [] }])
    }
    const connection = mockRpc(method => {
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { loadSession: true } }
      throw error(-32002)
    })
    await expect(antigravity.turn(connection.rpc, basicTurn({ sessionId: 'missing' }))).rejects.toThrow()
    expect(connection.calls.map(([method]) => method)).toEqual(['initialize', 'session/load'])
  })

  test('rejects unsupported modes and missing selections before sending a prompt', async () => {
    const connection = mockRpc(method => method === 'initialize'
      ? { protocolVersion: 1 } : { sessionId: 's', ...models() })
    await expect(antigravity.turn(connection.rpc, basicTurn({ permissionMode: 'safe' }))).rejects.toThrow()
    expect(connection.calls).toEqual([])
    await expect(antigravity.turn(connection.rpc, basicTurn({ model: 'missing' }))).rejects.toThrow()
    expect(connection.calls.map(([method]) => method)).toEqual(['initialize', 'session/new'])
  })

  test('approves supported calls once and refuses foreign, persistent and unsupported callbacks', async () => {
    const approvals: unknown[] = []
    const connection = mockRpc(async method => {
      if (method === 'initialize') return { protocolVersion: 1 }
      if (method === 'session/new') return { sessionId: 's' }
      const options = [
        { kind: 'allow_once', optionId: 'once' },
        { kind: 'allow_always', optionId: 'persistent' },
        { kind: 'reject_once', optionId: 'no' },
      ]
      const request = { sessionId: 's', options, toolCall: { toolCallId: 't', kind: 'edit', rawInput: { path: 'a' } } }
      const callback = 'session/request_permission'
      const reject = { outcome: { outcome: 'selected', optionId: 'no' } }
      expect(await connection.receive(callback, { ...request, sessionId: 'other' })).toEqual({ outcome: { outcome: 'cancelled' } })
      expect(await connection.receive(callback, request)).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
      expect(await connection.receive(callback, request)).toEqual(reject)
      expect(await connection.receive(callback, { ...request, options: options.slice(1),
        toolCall: { ...request.toolCall, toolCallId: 'persistent' } })).toEqual(reject)
      expect(await connection.receive(callback, { ...request,
        toolCall: { ...request.toolCall, toolCallId: 'unknown', kind: 'other' } })).toEqual(reject)
      for (const [i, rawInput] of [{ path: '../other' }, { path: '/etc/passwd' }, { path: 'a', command: 'other' }].entries()) {
        expect(await connection.receive(callback, { ...request,
          toolCall: { ...request.toolCall, toolCallId: 'invalid' + i, rawInput } })).toEqual(reject)
      }
      await expect(connection.receive('fs/read_text_file', { sessionId: 's' })).rejects.toThrow()
      return { stopReason: 'end_turn' }
    })
    await antigravity.turn(connection.rpc, basicTurn({
      async approve(name, input) { approvals.push([name, input]); return true },
    }))
    expect(approvals).toEqual([['edit', { path: 'a' }]])
  })

  test('cancels pending permission and sends the ACP cancel notification', async () => {
    const controller = new AbortController()
    const connection = mockRpc(async method => {
      if (method === 'initialize') return { protocolVersion: 1 }
      if (method === 'session/new') return { sessionId: 's' }
      const reply = connection.receive('session/request_permission', {
        sessionId: 's',
        options: [{ kind: 'allow_once', optionId: 'once' }],
        toolCall: { toolCallId: 't', kind: 'edit', rawInput: { path: 'a' } },
      })
      controller.abort()
      expect(await reply).toEqual({ outcome: { outcome: 'cancelled' } })
      return { stopReason: 'cancelled' }
    })
    await expect(antigravity.turn(connection.rpc, basicTurn({
      signal: controller.signal, approve: () => new Promise(() => {}),
    }))).rejects.toThrow()
    expect(connection.notifications).toEqual([['session/cancel', { sessionId: 's' }]])
  })
})
