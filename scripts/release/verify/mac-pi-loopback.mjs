#!/usr/bin/env node
// Drives the shipped Pi subprocess directly, with a synthetic OpenAI-compatible loopback endpoint.
// This checks packaged runtime streaming; it does not exercise the desktop session bridge or sandbox.
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

const [, , app, scratch] = process.argv
if (!app || !scratch) throw new Error('usage: mac-pi-loopback.mjs APP_BUNDLE SCRATCH_DIR')
const root = resolve(scratch)
mkdirSync(join(root, 'plans'), { recursive: true })
const resources = join(resolve(app), 'Contents', 'Resources', 'app')
const bun = join(resources, 'vendor', 'bun', 'bun')
const entry = join(resources, 'resources', 'pi-agent-server', 'index.js')
let requests = 0
const marker = 'synthetic-stream-ok'
const server = createServer((req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return }
  let size = 0
  req.on('data', chunk => { size += chunk.length; if (size > 1024 * 1024) req.destroy() })
  req.on('end', () => {
    requests++
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    const base = { id: 'fixture', object: 'chat.completion.chunk', created: 0, model: 'smoke-model' }
    for (const [delta, finish_reason] of [[{ role: 'assistant', content: marker }, null], [{}, 'stop']]) {
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
    }
    res.end('data: [DONE]\n\n')
  })
})
await new Promise((resolveListen, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolveListen) })
let child
try {
  child = spawn(bun, [entry], {
    cwd: root,
    env: { HOME: root, TMPDIR: root, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', CRAFT_CONFIG_DIR: join(root, 'config') },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const init = { type: 'init', apiKey: 'synthetic-key', model: 'smoke-model', cwd: root,
    thinkingLevel: 'off', workspaceRootPath: root, sessionId: 'mac-pi-smoke', sessionPath: root,
    workingDirectory: root, plansFolderPath: join(root, 'plans'), providerType: 'pi', authType: 'api_key',
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, customEndpoint: { api: 'openai-completions' } }
  await new Promise((resolveResult, reject) => {
    let buffer = '', output = '', sent = false
    const timer = setTimeout(() => reject(new Error(`Pi timeout; output: ${output.slice(-4000)}`)), 60000)
    const finish = (error) => { clearTimeout(timer); error ? reject(error) : resolveResult(output) }
    child.once('error', finish)
    child.once('exit', (code) => finish(new Error(`Pi exited early (${code}): ${output.slice(-4000)}`)))
    child.stderr.on('data', chunk => { output += chunk.toString() })
    child.stdout.on('data', chunk => {
      buffer += chunk.toString()
      let pos
      while ((pos = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, pos); buffer = buffer.slice(pos + 1)
        output += `${line}\n`
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        if (msg.type === 'error') return finish(new Error(`Pi error: ${msg.message}`))
        if (msg.type === 'ready' && !sent) {
          sent = true
          child.stdin.write(`${JSON.stringify({ type: 'prompt', id: 'p1', message: 'hello', systemPrompt: 'Synthetic test.' })}\n`)
        }
        if (msg.type === 'event' && msg.event?.type === 'agent_end') {
          if (!requests || !output.includes(marker) || !output.includes('message_update')) return finish(new Error(`Pi did not stream the synthetic response: ${output.slice(-4000)}`))
          return finish()
        }
      }
    })
    child.stdin.write(`${JSON.stringify(init)}\n`)
  })
  console.log(`PASS bundled Pi loopback: ${requests} request(s), streamed marker and agent_end`)
} finally {
  child?.kill()
  server.close()
}
