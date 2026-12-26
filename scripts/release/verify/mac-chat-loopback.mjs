#!/usr/bin/env node
// Installed-app acceptance: run `turn` before app restart and `verify` after it.
// Uses only the disposable app profile, synthetic credentials and an IPv4 loopback provider.
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const helper = fileURLToPath(new URL('./cdp.mjs', import.meta.url))
export const prompt = 'synthetic installed chat prompt'
export const first = 'synthetic-stream-'
export const second = 'completed-marker'
export const answer = first + second

export function makeProvider() {
  const state = { requests: 0, unexpected: 0, matchedPrompt: 0 }
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      state.unexpected++; res.writeHead(404).end(); return
    }
    let size = 0; const chunks = []
    req.on('data', chunk => { size += chunk.length; if (size > 1024 * 1024) req.destroy(); else chunks.push(chunk) })
    req.on('end', () => {
      state.requests++
      let body
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { state.unexpected++; res.writeHead(400).end(); return }
      // The app prepends session context to the actual prompt before dispatch.
      const hasPrompt = value => typeof value === 'string' && (value === prompt || value.endsWith(`\n\n${prompt}`))
      if (!Array.isArray(body.messages) || !body.messages.some(message => message.role === 'user' &&
        (hasPrompt(message.content) || (Array.isArray(message.content) && message.content.some(part => part.type === 'text' && hasPrompt(part.text)))))) {
        state.unexpected++; res.writeHead(400).end(); return
      }
      state.matchedPrompt++
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const base = { id: 'fixture', object: 'chat.completion.chunk', created: 0, model: 'smoke-model' }
      const send = (delta, finish_reason) => res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
      send({ role: 'assistant', content: first }, null)
      // Separate writes make the partial message observable before completion.
      setTimeout(() => { if (!res.destroyed) { send({ content: second }, null); send({}, 'stop'); res.end('data: [DONE]\n\n') } }, 1000)
    })
  })
  return { server, state }
}

// These fixed functions run in the packaged renderer. Fixture data is passed
// separately as CDP CallArguments.
export async function macChatTranscript(workspaceId, sessionId) {
  const a = window.electronAPI
  await a.switchWorkspace(workspaceId)
  return (await a.getSessionMessages(sessionId))?.messages ?? []
}

export async function macChatTurn(workspaceId, baseUrl, message) {
  const a = window.electronAPI
  // Session events are routed to the client's current workspace, not merely the
  // workspace passed to createSession. Switch before subscribing or sending.
  await a.switchWorkspace(workspaceId)
  const slug = 'anthropic-api-990001'
  const setup = await a.setupLlmConnection({ slug, credential: 'synthetic-key', baseUrl, defaultModel: 'smoke-model', models: ['smoke-model'], customEndpoint: { api: 'openai-completions' } })
  if (!setup.success) throw new Error('connection setup: ' + setup.error)
  const session = await a.createSession(workspaceId, { name: 'Synthetic chat smoke', llmConnection: slug, model: 'smoke-model', workingDirectory: 'none' })
  const events = []
  let unsubscribe, timer
  const done = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error('timed out waiting for chat completion')), 55000)
    unsubscribe = a.onSessionEvent(event => {
      if (event.sessionId !== session.id) return
      if (['text_delta', 'text_complete', 'complete', 'error', 'typed_error'].includes(event.type)) events.push(event)
      if (event.type === 'error' || event.type === 'typed_error') { clearTimeout(timer); reject(new Error('chat error: ' + JSON.stringify(event))); }
      if (event.type === 'complete') { clearTimeout(timer); resolve(); }
    })
  })
  try { await Promise.all([a.sendMessage(session.id, message), done]); }
  finally { clearTimeout(timer); unsubscribe?.(); }
  const transcript = await a.getSessionMessages(session.id)
  return { sessionId: session.id, events, messages: transcript?.messages ?? [] }
}

async function callRenderer(port, command, args) {
  const { stdout } = await run(process.execPath, [helper, String(port), command, ...args], { timeout: 85000, maxBuffer: 1024 * 1024 })
  return JSON.parse(stdout)
}

export async function main([portArg, mode, seedFile, receiptFile]) {
  const port = Number(portArg)
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || !['turn', 'verify'].includes(mode) || !seedFile || !receiptFile) {
    throw new Error('usage: mac-chat-loopback.mjs CDP_PORT turn|verify SEED_JSON RECEIPT_JSON')
  }
  if (mode === 'verify') {
    const receipt = JSON.parse(await readFile(receiptFile, 'utf8'))
    const seed = JSON.parse(await readFile(seedFile, 'utf8'))
    if (typeof seed.workspace?.id !== 'string' || !seed.workspace.id) throw new Error('seed has no workspace ID')
    if (typeof receipt.sessionId !== 'string' || !receipt.sessionId) throw new Error('receipt has no session ID')
    const messages = await callRenderer(port, 'mac-chat-transcript', [seed.workspace.id, receipt.sessionId])
    if (!messages.some(m => m.role === 'user' && m.content === prompt) || !messages.some(m => m.role === 'assistant' && m.content === answer)) throw new Error('persisted transcript is missing the synthetic turn')
    console.log('PASS installed chat transcript survives restart')
    return
  }
  const seed = JSON.parse(await readFile(seedFile, 'utf8'))
  if (typeof seed.workspace?.id !== 'string' || !seed.workspace.id) throw new Error('seed has no workspace ID')
  const { server, state } = makeProvider()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  try {
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`
    const result = await callRenderer(port, 'mac-chat-turn', [seed.workspace.id, baseUrl, prompt])
    let partial = ''
    let observedPartial = false
    for (const event of result.events) {
      if (event.type === 'text_complete') break
      if (event.type === 'text_delta') partial += event.delta
      if (partial.includes(first) && !partial.includes(second)) observedPartial = true
    }
    if (!state.requests || !state.matchedPrompt || state.unexpected || !observedPartial || !result.events.some(e => e.type === 'text_complete' && e.text === answer) || !result.events.some(e => e.type === 'complete')) throw new Error(`stream mismatch: ${JSON.stringify({ state, events: result.events })}`)
    if (!result.messages.some(m => m.role === 'user' && m.content === prompt) || !result.messages.some(m => m.role === 'assistant' && m.content === answer)) throw new Error('completed transcript missing synthetic messages')
    await writeFile(receiptFile, JSON.stringify({ sessionId: result.sessionId }, null, 2), { flag: 'wx' })
    console.log(`PASS installed session streaming: ${state.requests} loopback request(s)`)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).catch(error => { console.error(error); process.exitCode = 1 })
}
