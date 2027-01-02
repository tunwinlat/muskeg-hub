import { mock, test, expect } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

if (process.env.CODEX_CATALOG_FIXTURE_ISOLATED !== '1') throw new Error('Run through catalog-real-binary.test.ts')
mock.module('../backend/codex/private-tool-binding.ts', () => ({ privateToolTransport: () => true }))
const { NativeCodexAgent, setNativeCodexHost } = await import('../native-codex-agent.ts')
const { createMockBackendConfig, createMockSession, createMockWorkspace, collectEvents, mockPrivateCodexStart } = await import('./test-utils.ts')
const { resolveCodexRuntime } = await import('../backend/codex/runtime-resolver.ts')
const { NATIVE_CODEX_SESSION_DISABLED_FEATURES } = await import('../backend/codex/session-runtime.ts')

test('pinned Codex dispatches private discovery and a current synthetic source call', async () => {
  const { ensureConfigDir } = await import('../../config/storage.ts')
  ensureConfigDir()
  const runtime = resolveCodexRuntime({})
  expect(runtime?.version).toBe('0.180.0')
  const root = mkdtempSync(join(tmpdir(), 'catalog-real-'))
  const profile = join(root, 'profile'), project = join(root, 'project'), workspacePath = join(root, 'workspace')
  mkdirSync(profile); mkdirSync(project); mkdirSync(join(workspacePath, 'sessions', 'qualification'), { recursive: true })
  const calls: unknown[] = [], requests: any[] = []
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    if (new URL(req.url).pathname !== '/v1/responses') return new Response(null, { status: 404 })
    const body: any = await req.json(); requests.push(body)
    const names = body.tools?.map((tool: any) => tool.name) ?? []
    const list = names.find((name: string) => name === 'muskeg_list_tools_v1')
    const call = names.find((name: string) => name === 'muskeg_call_tool_v1')
    const index = requests.length
    let item: any
    if (index === 1 && list && call) item = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: list, arguments: '{}', status: 'completed' }
    else if (index === 2 && call) item = { type: 'function_call', id: 'fc_2', call_id: 'call_2', name: call, arguments: JSON.stringify({ name: 'mcp__revoked__read', arguments: { value: 'no' } }), status: 'completed' }
    else if (index >= 3 && index <= 5 && call) item = { type: 'function_call', id: `fc_${index}`, call_id: `call_${index}`, name: call, arguments: JSON.stringify({ name: 'mcp__fixture__read', arguments: { value: index === 3 ? 'replace' : index === 4 ? 'hello' : 'held' } }), status: 'completed' }
    else item = { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Synthetic complete', annotations: [] }] }
    const events = [{ type: 'response.output_item.done', item }, { type: 'response.completed', response: { id: `resp_${index}`, status: 'completed', usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 } } }]
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } })
  } })
  writeFileSync(join(profile, 'config.toml'), `model_provider = "fixture"\n[model_providers.fixture]\nname = "fixture"\nbase_url = "http://127.0.0.1:${server.port}/v1"\nwire_api = "responses"\n`)
  setNativeCodexHost({ ...runtime!, profileDir: profile, disabledFeatures: NATIVE_CODEX_SESSION_DISABLED_FEATURES })
  let identity = Symbol('synthetic')
  let authEntered!: () => void, resumeAuth!: () => void, callEntered!: () => void, resumeCall!: () => void
  const authStarted = new Promise<void>(resolve => { authEntered = resolve })
  const authContinue = new Promise<void>(resolve => { resumeAuth = resolve })
  const callStarted = new Promise<void>(resolve => { callEntered = resolve })
  const callContinue = new Promise<void>(resolve => { resumeCall = resolve })
  let listings = 0
  const pool = { disconnectAll: async () => {}, getProxyToolDefs: (slugs?: string[]) => {
    if (slugs) listings++
    const defs = [{ name: 'mcp__fixture__read', description: 'Synthetic', inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] } }]
    if (slugs && listings === 1) defs.push({ ...defs[0]!, name: 'mcp__revoked__read' })
    return defs
  }, proxyToolIdentity: (name: string) => name === 'mcp__fixture__read' ? identity : undefined, isProxyTool: (name: string) => name === 'mcp__fixture__read', callTool: async (_name: string, args: any) => { calls.push(args); if (args.value === 'held') { callEntered(); await callContinue; return { content: 'LATE_SYNTHETIC_RESULT', isError: false } }; return { content: 'synthetic result', isError: false } } }
  const workspace = createMockWorkspace({ rootPath: workspacePath })
  const agent = new NativeCodexAgent(createMockBackendConfig({ provider: 'codex', getPrivateCodexFirstStart: mockPrivateCodexStart(), model: 'codex/gpt-5.4', workspace, session: createMockSession({ id: 'qualification', workspaceRootPath: workspacePath, workingDirectory: project }), mcpPool: pool as never }))
  ;(agent as any).buildDeveloperInstructions = () => 'Synthetic qualification.'
  ;(agent as any).sourceManager.getActiveSlugs = () => new Set(['fixture', 'revoked'])
  ;(agent as any).sourceManager.getAllSources = () => [{ config: { slug: 'fixture' } }]
  const authorize = (agent as any).authorize.bind(agent)
  ;(agent as any).authorize = async (name: string, input: any, options: unknown) => {
    if (input.value === 'replace') { authEntered(); await authContinue }
    return authorize(name, input, options)
  }
  let finishHeld!: (outcome: { result?: unknown; error?: string }) => void
  const heldFinished = new Promise<{ result?: unknown; error?: string }>(resolve => { finishHeld = resolve })
  const handleRequest = (agent as any).handleServerRequest.bind(agent)
  ;(agent as any).handleServerRequest = async (method: string, params: any, ...rest: unknown[]) => {
    try {
      const result = await handleRequest(method, params, ...rest)
      if (method === 'item/tool/call' && params?.callId === 'call_5') finishHeld({ result })
      return result
    } catch (error) {
      if (method === 'item/tool/call' && params?.callId === 'call_5') finishHeld({ error: String(error) })
      throw error
    }
  }
  agent.setPermissionMode('allow-all')
  try {
    const turn = collectEvents(agent.chat('Synthetic request'))
    const timeout = (label: string) => new Promise<never>((_, reject) => { setTimeout(() => reject(new Error(`${label} timed out`)), 15000).unref() })
    await Promise.race([authStarted, timeout('authorization')])
    identity = Symbol('replacement')
    resumeAuth()
    await Promise.race([callStarted, timeout('held call')])
    agent.stopTurn()
    resumeCall()
    const heldOutcome = await Promise.race([heldFinished, timeout('held handler')])
    const events = await Promise.race([turn, timeout('turn retirement')])
    if (!requests.length) throw new Error(`No loopback requests: ${JSON.stringify(events)}`)
    expect(requests.length).toBeGreaterThanOrEqual(5)
    expect(JSON.stringify(requests[1])).toContain('mcp__fixture__read')
    expect(JSON.stringify(requests[1])).toContain('mcp__revoked__read')
    expect(calls).toEqual([{ value: 'hello' }, { value: 'held' }])
    const outputs = requests.flatMap(request => request.input ?? []).filter((input: any) => input.type === 'function_call_output')
    expect(JSON.stringify(outputs.find((item: any) => item.call_id === 'call_2'))).toContain('not available')
    expect(JSON.stringify(outputs.find((item: any) => item.call_id === 'call_3'))).toContain('Tool scope changed')
    expect(JSON.stringify(outputs.find((item: any) => item.call_id === 'call_4'))).toContain('synthetic result')
    expect(JSON.stringify(requests)).not.toContain('LATE_SYNTHETIC_RESULT')
    expect(JSON.stringify(events)).not.toContain('LATE_SYNTHETIC_RESULT')
    expect(heldOutcome.result).toMatchObject({ success: false })
    expect(JSON.stringify(heldOutcome)).toContain('Tool was issued and may have completed; its result was discarded.')
    expect(JSON.stringify(heldOutcome)).not.toContain('LATE_SYNTHETIC_RESULT')
    expect(requests).toHaveLength(5)
  } finally {
    agent.destroy(); setNativeCodexHost(undefined); server.stop(true); rmSync(root, { recursive: true, force: true })
  }
}, 120_000)
