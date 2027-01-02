import { getAppVersion } from '../../../version/index.ts'
import type { NativeAdapter, NativeRpc, NativeStatus, NativeTurn } from './types.ts'

type Data = Record<string, unknown>

const asObject = (value: unknown): Data | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Data : undefined
const asList = (value: unknown): unknown[] => Array.isArray(value) ? value : []
const asString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value : undefined

class UnsupportedProtocol extends Error {}

async function initialize(rpc: NativeRpc) {
  const result = asObject(await rpc.request<unknown>('initialize', {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: 'muskeg_hub', version: getAppVersion() },
  }))
  if (result?.protocolVersion !== 1) throw new UnsupportedProtocol('Unsupported Antigravity ACP protocol')
  return result
}

const errorCode = (error: unknown) => asObject(error)?.code

function supportsBrowserLogin(init: Data) {
  return asList(init.authMethods).map(asObject).some(method =>
    method?.id === 'oauth-personal' && (method.type === undefined || method.type === 'agent'))
}

function classify(error: unknown, browserLogin: boolean): NativeStatus {
  if (error instanceof UnsupportedProtocol || errorCode(error) === -32601) return { state: 'outdated' }
  if (errorCode(error) === -32000) {
    return browserLogin ? { state: 'signed-out' } : { state: 'signed-out', terminalLogin: true }
  }
  if (errorCode(error) === -32800) return { state: 'cancelled' }
  return { state: 'error' }
}

function sessionCapabilities(init: Data) {
  return asObject(asObject(init.agentCapabilities)?.sessionCapabilities)
}

function modelChoice(session: Data) {
  const option = asList(session.configOptions).map(asObject).find(item =>
    item?.type === 'select' && (item.category === 'model' || item.id === 'model'))
  const legacy = asObject(session.models)
  const available = option
    ? asList(option.options).flatMap(entry => {
        const group = asObject(entry)
        return Array.isArray(group?.options) ? group.options : [entry]
      })
    : asList(legacy?.availableModels)

  const byId = new Map<string, { id: string; name: string }>()
  for (const entry of available) {
    const item = asObject(entry)
    const id = asString(option ? item?.value : item?.modelId)
    const name = asString(item?.name)
    if (id && name) byId.set(id, { id, name })
  }
  return {
    models: [...byId.values()],
    current: asString(option ? option.currentValue : legacy?.currentModelId),
    configId: asString(option?.id),
  }
}

async function probeSession(rpc: NativeRpc, init: Data): Promise<NativeStatus> {
  const session = asObject(await rpc.request<unknown>('session/new', { cwd: rpc.cwd, mcpServers: [] }))
  const sessionId = asString(session?.sessionId)
  if (!session || !sessionId) throw new Error('Invalid Antigravity ACP session')
  const { models } = modelChoice(session)
  if (asObject(sessionCapabilities(init)?.close)) {
    await rpc.request('session/close', { sessionId }, 2_000).catch(() => {})
  }
  return models.length ? { state: 'connected', models } : { state: 'error' }
}

async function openSession(rpc: NativeRpc, init: Data, turn: NativeTurn) {
  const base = { cwd: turn.cwd, mcpServers: [] }
  const selected = turn.sessionId
  let method = 'session/new'
  if (selected) {
    if (asObject(sessionCapabilities(init)?.resume)) method = 'session/resume'
    else if (asObject(init.agentCapabilities)?.loadSession === true) method = 'session/load'
    else throw new Error('This Antigravity version cannot reopen sessions')
  }
  const session = asObject(await rpc.request<unknown>(method, selected ? { ...base, sessionId: selected } : base))
  const returned = asString(session?.sessionId)
  const sessionId = selected ?? returned
  if (!session || !sessionId || (returned && sessionId !== returned)) {
    throw new Error('Invalid Antigravity ACP session')
  }
  return { session, sessionId }
}

async function selectModel(rpc: NativeRpc, sessionId: string, session: Data, model: string, requireConfirmed: boolean) {
  const choice = modelChoice(session)
  if (!model) {
    if (requireConfirmed) throw new Error('Antigravity model is unavailable')
    return
  }
  if (choice.current === model) return
  if (!choice.models.some(item => item.id === model)) throw new Error('Antigravity model is unavailable')
  if (choice.configId) {
    const result = asObject(await rpc.request<unknown>('session/set_config_option', {
      sessionId, configId: choice.configId, value: model,
    }))
    if (!result || modelChoice(result).current !== model) throw new Error('Antigravity model selection failed')
  } else {
    const result = asObject(await rpc.request<unknown>('session/set_model', { sessionId, modelId: model }))
    if (requireConfirmed && (!result || modelChoice(result).current !== model)) {
      throw new Error('Antigravity model selection was not confirmed')
    }
  }
}

function permissionOption(params: Data | undefined, kind: 'reject_once' | 'allow_once') {
  const options = asList(params?.options).map(asObject)
  const matches = options.filter(option => option?.kind === kind)
  const id = matches.length === 1 ? asString(matches[0]?.optionId) : undefined
  return id && options.filter(option => option?.optionId === id).length === 1 ? id : undefined
}

const cancelled = { outcome: { outcome: 'cancelled' } }
const selected = (optionId: string) => ({ outcome: { outcome: 'selected', optionId } })
// ACP rawInput is vendor-defined. Only prompt for a known, single-file shape.
// The mount namespace enforces the actual filesystem boundary during execution.
function fileRequest(kind: string, input: Data) {
  const path = asString(input.path)
  if (!path || /[\\:\x00-\x1f]/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) return false
  if (kind !== 'read' && kind !== 'edit') return false
  return Object.keys(input).every(key => key === 'path' ||
    (kind === 'edit' && ['content', 'oldText', 'newText'].includes(key) && typeof input[key] === 'string'))
}
const stopReasons = new Set(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled'])

async function prompt(rpc: NativeRpc, turn: NativeTurn, sessionId: string) {
  const { signal, onEvent } = turn
  const tools = new Map<string, Data>()
  const asked = new Set<string>()
  const finished = Promise.withResolvers<false>()
  let text = ''
  let running = true
  const flush = (isIntermediate: boolean) => {
    if (!text) return
    onEvent({ type: 'text_complete', text, isIntermediate })
    text = ''
  }

  rpc.onNotification((method, params: unknown) => {
    const data = asObject(params)
    if (!running || signal.aborted || method !== 'session/update' || data?.sessionId !== sessionId) return
    const update = asObject(data.update)
    if (!update) return
    if (update.sessionUpdate === 'agent_message_chunk') {
      const content = asObject(update.content)
      if (content?.type === 'text' && typeof content.text === 'string') {
        text += content.text
        onEvent({ type: 'text_delta', text: content.text })
      }
      return
    }
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return
    const id = asString(update.toolCallId)
    if (!id) return
    const previous = tools.get(id)
    if (!previous && (update.sessionUpdate !== 'tool_call' || tools.size >= 2048)) return
    const tool = { ...previous, ...update }
    tools.set(id, tool)
    const name = asString(tool.kind) ?? 'other'
    if (!previous) {
      flush(true)
      onEvent({ type: 'tool_start', toolUseId: id, toolName: name,
        displayName: asString(tool.title), input: asObject(tool.rawInput) ?? {} })
    }
    if (previous?.status === 'completed' || previous?.status === 'failed') return
    if (tool.status !== 'completed' && tool.status !== 'failed') return
    const result = asList(tool.content).flatMap(item => {
      const entry = asObject(item)
      const content = asObject(entry?.content)
      return entry?.type === 'content' && content?.type === 'text' && typeof content.text === 'string'
        ? [content.text] : []
    }).join('\n')
    onEvent({ type: 'tool_result', toolUseId: id, toolName: name, isError: tool.status === 'failed', result })
  })

  rpc.onRequest(async (method, params: unknown) => {
    if (method !== 'session/request_permission') throw new Error('Unsupported Antigravity ACP callback')
    const data = asObject(params)
    if (!running || signal.aborted || data?.sessionId !== sessionId) return cancelled
    const reject = permissionOption(data, 'reject_once')
    const denied = reject ? selected(reject) : cancelled
    const request = asObject(data.toolCall)
    const id = asString(request?.toolCallId)
    if (!id || asked.has(id) || asked.size >= 2048) return denied
    asked.add(id)
    const base = tools.get(id)
    if (base?.status === 'completed' || base?.status === 'failed') return denied
    const tool = { ...base, ...request }
    const kind = asString(tool.kind)
    const input = asObject(tool.rawInput)
    const allow = permissionOption(data, 'allow_once')
    if (!kind || !input || !fileRequest(kind, input) || !allow) return denied
    try {
      const approved = await Promise.race([turn.approve(kind, input), finished.promise])
      if (signal.aborted || !running) return cancelled
      const status = tools.get(id)?.status
      if (status === 'completed' || status === 'failed') return denied
      return approved === true ? selected(allow) : denied
    } catch {
      return signal.aborted || !running ? cancelled : denied
    }
  })

  const abort = () => {
    running = false
    finished.resolve(false)
    try { rpc.notify('session/cancel', { sessionId }) } catch { /* Process teardown can win the race. */ }
  }
  signal.throwIfAborted()
  signal.addEventListener('abort', abort, { once: true })
  try {
    const result = asObject(await rpc.request<unknown>('session/prompt', {
      sessionId, prompt: [{ type: 'text', text: turn.prompt }],
    }, 3_600_000))
    signal.throwIfAborted()
    const reason = asString(result?.stopReason)
    if (!reason || !stopReasons.has(reason)) throw new Error('Invalid Antigravity prompt result')
    if (reason === 'cancelled') throw new Error('Antigravity turn cancelled')
    flush(false)
  } finally {
    running = false
    finished.resolve(false)
    signal.removeEventListener('abort', abort)
  }
}

export const antigravity: NativeAdapter = {
  async status(rpc) {
    let browserLogin = false
    try {
      const init = await initialize(rpc)
      browserLogin = supportsBrowserLogin(init)
      return await probeSession(rpc, init)
    } catch (error) {
      return classify(error, browserLogin)
    }
  },
  async login(rpc, show) {
    let browserLogin = false
    try {
      const init = await initialize(rpc)
      browserLogin = supportsBrowserLogin(init)
      try {
        return await probeSession(rpc, init)
      } catch (error) {
        if (errorCode(error) !== -32000 || !browserLogin) return classify(error, browserLogin)
      }
      // The vendor opens the browser itself. ACP authenticate does not define a challenge URL.
      show({ state: 'pending', terminalLogin: true })
      await rpc.request('authenticate', { methodId: 'oauth-personal' }, 300_000)
      return await probeSession(rpc, init)
    } catch (error) {
      return classify(error, browserLogin)
    }
  },
  async turn(rpc, turn) {
    if (turn.permissionMode !== 'allow-all') throw new Error('Antigravity requires Execute mode')
    turn.signal.throwIfAborted()
    const init = await initialize(rpc)
    turn.signal.throwIfAborted()
    const { session, sessionId } = await openSession(rpc, init, turn)
    turn.signal.throwIfAborted()
    await selectModel(rpc, sessionId, session, turn.model, turn.requireConfirmedModel === true)
    turn.signal.throwIfAborted()
    turn.onSession(sessionId)
    await prompt(rpc, turn, sessionId)
  },
}
