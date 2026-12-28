import { expect, mock, test } from 'bun:test'
import {
  completeOpenAICoordination,
  OPENAI_COORDINATION_MODEL,
  type OpenAICoordinationRequest,
} from './openai-completion'

const endpoint = 'https://api.openai.com/v1/responses'
const headers = { 'Content-Type': 'application/json' }
const apiKey = 'synthetic-key'
const brief = 'Synthetic approved brief'
const assistant = {
  type: 'message',
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text: '{"reply":"Synthetic reply"}', annotations: [] }],
}
const completed = {
  object: 'response',
  status: 'completed',
  model: OPENAI_COORDINATION_MODEL,
  output: [assistant],
}

function input(overrides: Partial<OpenAICoordinationRequest> = {}): OpenAICoordinationRequest {
  return {
    configuredModel: OPENAI_COORDINATION_MODEL,
    apiKey, brief,
    signal: new AbortController().signal,
    deadline: Date.now() + 1000,
    beforeDispatch: () => true,
    ...overrides,
  }
}

test('sends exactly one stateless structured request after the admission check', async () => {
  const beforeDispatch = mock(() => true as const)
  const transport = mock(async (url: string, init: RequestInit) => {
    expect(beforeDispatch).toHaveBeenCalledTimes(1)
    expect(url).toBe(endpoint)
    expect(init).toMatchObject({
      method: 'POST', redirect: 'error', credentials: 'omit',
      headers: { Authorization: `Bearer ${apiKey}`, ...headers, Accept: 'application/json' },
    })
    expect(init.signal?.aborted).toBe(false)
    expect(JSON.parse(init.body as string)).toEqual({
      input: brief,
      instructions: expect.any(String),
      model: 'gpt-4.1-mini-2025-04-14',
      stream: false, background: false, store: false, tools: [], tool_choice: 'none',
      max_output_tokens: 4096,
      text: { format: {
        name: 'coordination_reply', strict: true, type: 'json_schema',
        schema: {
          type: 'object', properties: { reply: { type: 'string' } },
          required: ['reply'], additionalProperties: false,
        },
      } },
    })
    return Response.json(completed)
  })
  expect(await completeOpenAICoordination(transport, input({ beforeDispatch }))).toBe('Synthetic reply')
  expect(transport).toHaveBeenCalledTimes(1)
})

test('fails closed before egress for unqualified input or revoked admission', async () => {
  const transport = mock(async () => Response.json(completed))
  const cases: [Partial<OpenAICoordinationRequest>, string][] = [
    [{ configuredModel: undefined }, 'MANUAL_REQUIRED'],
    [{ configuredModel: 'gpt-4.1-mini' }, 'MANUAL_REQUIRED'],
    [{ configuredModel: 'gpt-6-luna' }, 'MANUAL_REQUIRED'],
    [{ apiKey: 'synthetic\r\nheader' }, 'MANUAL_REQUIRED'],
    [{ beforeDispatch: () => { throw new Error('sensitive admission detail') } }, 'MANUAL_REQUIRED'],
    [{ signal: AbortSignal.abort('sensitive cancellation detail') }, 'STOPPED'],
    [{ deadline: Date.now() - 1 }, 'DEADLINE'],
    [{ deadline: Infinity }, 'DEADLINE'],
    [{ brief: ' ' }, 'INVALID'],
    [{ brief: 'x'.repeat(16_001) }, 'INVALID'],
  ]
  const cancelledDuringAdmission = new AbortController()
  cases.push([{
    signal: cancelledDuringAdmission.signal,
    beforeDispatch: () => {
      cancelledDuringAdmission.abort()
      return true
    },
  }, 'STOPPED'])
  for (const [overrides, code] of cases) {
    await expect(completeOpenAICoordination(transport, input(overrides))).rejects.toThrow(
      new RegExp(`^COORDINATION_${code}$`),
    )
  }
  expect(transport).not.toHaveBeenCalled()
})

test('refuses unsupported output, refusal, invalid structure, and incomplete results', async () => {
  const withContent = (content: unknown) => ({ ...completed, output: [{ ...assistant, content: [content] }] })
  const withText = (text: string) => withContent({ ...assistant.content[0], text })
  for (const fixture of [
    { ...completed, model: 'gpt-4.1-mini' },
    { ...completed, status: 'incomplete' },
    { ...completed, incomplete_details: { reason: 'max_output_tokens' } },
    { ...completed, error: { message: 'sensitive provider detail' } },
    { ...completed, output: [assistant, { type: 'function_call' }] },
    { ...completed, output: [{ ...assistant, status: 'incomplete' }] },
    withContent({ type: 'refusal', refusal: 'sensitive provider detail' }),
    withContent({ ...assistant.content[0], annotations: [{ type: 'url_citation' }] }),
    withText('invalid JSON'),
    withText('{"reply":"   "}'),
    withText('{"reply":null}'),
    withText('{"reply":"ok","recipient":"other-peer"}'),
    withText(JSON.stringify({ reply: 'x'.repeat(16_001) })),
  ]) {
    const transport = mock(async () => Response.json(fixture))
    await expect(completeOpenAICoordination(transport, input())).rejects.toThrow(/^COORDINATION_PROVIDER_FAILED$/)
    expect(transport).toHaveBeenCalledTimes(1)
  }
})

test('redacts wire failures and makes no second request', async () => {
  for (const transport of [
    mock(async () => { throw new Error(`provider error with ${apiKey} and ${brief}`) }),
    mock(async () => new Response(brief, { status: 429, headers })),
    mock(async () => new Response(brief, { status: 307, headers: { Location: 'https://example.test' } })),
    mock(async () => new Response(brief, { headers: { 'Content-Type': 'text/event-stream' } })),
    mock(async () => new Response(brief, { headers })),
    mock(async () => new Response(Uint8Array.of(255), { headers })),
  ]) {
    await expect(completeOpenAICoordination(transport, input())).rejects.toThrow(/^COORDINATION_PROVIDER_FAILED$/)
    expect(transport).toHaveBeenCalledTimes(1)
  }
})

test('cancels a response stream that exceeds the byte limit without a content-length header', async () => {
  const cancel = mock(() => {})
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(70 * 1024))
      controller.enqueue(new Uint8Array(70 * 1024))
    },
    cancel,
  })
  const transport = mock(async () => new Response(body, { headers }))
  await expect(completeOpenAICoordination(transport, input())).rejects.toThrow(/^COORDINATION_PROVIDER_FAILED$/)
  expect(cancel).toHaveBeenCalledTimes(1)
})

test('applies the deadline to an outstanding fetch and cancels a late response', async () => {
  let deliver!: (response: Response) => void
  let dispatchedSignal: AbortSignal | null | undefined
  const transport = mock(async (_url: string, init: RequestInit) => {
    dispatchedSignal = init.signal
    return new Promise<Response>(resolve => { deliver = resolve })
  })
  await expect(completeOpenAICoordination(transport, input({ deadline: Date.now() + 150 })))
    .rejects.toThrow(/^COORDINATION_DEADLINE$/)
  expect(dispatchedSignal?.aborted).toBe(true)
  const cancel = mock(() => {})
  deliver(new Response(new ReadableStream({ cancel }), { headers }))
  await Promise.resolve()
  await Promise.resolve()
  expect(cancel).toHaveBeenCalledTimes(1)
})

test('caller abort cancels a stalled body without exposing the abort reason', async () => {
  const caller = new AbortController()
  const cancel = mock(() => {})
  const body = new ReadableStream({
    pull() { caller.abort('sensitive abort reason') },
    cancel,
  }, { highWaterMark: 0 })
  const transport = mock(async () => new Response(body, { headers }))
  await expect(completeOpenAICoordination(transport, input({ signal: caller.signal })))
    .rejects.toThrow(/^COORDINATION_STOPPED$/)
  expect(cancel).toHaveBeenCalledTimes(1)
})
