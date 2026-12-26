#!/usr/bin/env node
// Installed-app remote workspace acceptance, adapted from Windows Add Server acceptance 2fb09ef29.
// Requires a disposable macOS GUI account, a dependency-installed product checkout and Node 22+.
// Usage: node mac-remote-smoke.mjs APP_BUNDLE PRODUCT_ROOT NEW_PRIVATE_SCRATCH RESULT_JSON
// Scratch contains synthetic credentials and certificates. Upload only RESULT_JSON.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseCdpReply } from './cdp-reply.mjs'
import { createLoopbackTls } from './mac-remote-fixture.mjs'

const [, , appArg, productArg, scratchArg, resultArg] = process.argv
if (process.platform !== 'darwin' || !appArg || !productArg || !scratchArg || !resultArg || +process.versions.node.split('.')[0] < 22) {
  throw new Error('usage: node mac-remote-smoke.mjs APP_BUNDLE PRODUCT_ROOT NEW_PRIVATE_SCRATCH RESULT_JSON (macOS, Node 22+)')
}
const app = resolve(appArg), product = resolve(productArg), root = resolve(scratchArg), resultPath = resolve(resultArg)
mkdirSync(root, { mode: 0o700 }) // refuses an existing profile or scratch directory
const dir = (...parts) => { const path = join(root, ...parts); mkdirSync(path, { recursive: true, mode: 0o700 }); return path }
const token = randomBytes(12).toString('hex'), wrong = randomBytes(12).toString('hex')
const workspaceId = 'remote-fixture', sessionId = '261221-remote-fixture'
const firstText = 'Synthetic transcript from standalone server', nextText = 'Synthetic transcript refreshed after reconnect'
const result = { platform: process.platform, arch: process.arch, checks: [] }
let stage = 'setup', server, desktop, cdp
function check(label, pass) {
  result.checks.push({ label, pass: !!pass })
  console.log(`${pass ? 'PASS' : 'FAIL'} ${label}`)
  if (!pass) throw new Error(label)
}
function seed(restarted = false) {
  const workspace = dir('server', 'config', 'workspaces', workspaceId)
  const session = dir('server', 'config', 'workspaces', workspaceId, 'sessions', sessionId)
  const now = Date.now()
  if (!restarted) {
    const config = { id: workspaceId, slug: workspaceId, name: 'Remote Fixture', rootPath: workspace, createdAt: now, updatedAt: now }
    writeFileSync(join(workspace, 'config.json'), JSON.stringify(config))
    writeFileSync(join(root, 'server', 'config', 'config.json'), JSON.stringify({ workspaces: [config], activeWorkspaceId: workspaceId, activeSessionId: null, llmConnections: [] }))
  }
  const header = { id: sessionId, name: restarted ? 'Remote Route Witness After Outage' : 'Remote Route Witness', workspaceRootPath: workspace,
    createdAt: now, lastUsedAt: now, messageCount: 1, tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 } }
  const message = { id: restarted ? 'fixture-message-after' : 'fixture-message', type: 'user', content: restarted ? nextText : firstText, timestamp: now }
  writeFileSync(join(session, 'session.jsonl'), `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`)
}
async function freePort() {
  const listener = createServer(); listener.listen(0, '127.0.0.1'); await once(listener, 'listening')
  const port = listener.address().port; await new Promise(r => listener.close(r)); return port
}
async function waitFor(probe, timeout = 30000) {
  const end = Date.now() + timeout
  do { try { if (await probe()) return true } catch {} await delay(250) } while (Date.now() < end)
  return false
}
function reachable(port) {
  return new Promise(resolveResult => {
    const sock = createConnection({ host: '127.0.0.1', port })
    const finish = value => { sock.destroy(); resolveResult(value) }
    sock.once('connect', () => finish(true)); sock.once('error', () => finish(false)); sock.setTimeout(1000, () => finish(false))
  })
}
async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  const exited = once(child, 'exit').then(() => true)
  child.kill('SIGTERM')
  if (!await Promise.race([exited, delay(10000, false)])) { child.kill('SIGKILL'); if (!await Promise.race([exited, delay(5000, false)])) throw new Error('child did not exit') }
}
function environment(role, extras = {}) {
  const home = dir(role, 'home'), temp = dir(role, 'tmp')
  return { HOME: home, TMPDIR: temp, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', CRAFT_CONFIG_DIR: dir(role, 'config'), MUSKEG_DISABLE_UPDATES: '1', ...extras }
}
function launch(program, args, options) {
  const child = spawn(program, args, { ...options, stdio: 'ignore' })
  child.on('error', () => { child.failedToStart = true })
  return child
}
async function startServer(port, tls) {
  const web = dir('server', 'web'); writeFileSync(join(web, 'index.html'), '<title>Fixture</title>')
  const bun = join(app, 'Contents', 'Resources', 'app', 'vendor', 'bun', 'bun')
  server = launch(bun, ['run', 'packages/server/src/index.ts'], { cwd: product, env: environment('server', {
    CRAFT_RPC_HOST: '127.0.0.1', CRAFT_RPC_PORT: String(port), CRAFT_PRINT_SERVER_TOKEN: '0', CRAFT_SERVER_TOKEN: token,
    CRAFT_WEBUI_PASSWORD: randomBytes(12).toString('hex'), CRAFT_WEBUI_DIR: web,
    CRAFT_RPC_TLS_CERT: tls.cert, CRAFT_RPC_TLS_KEY: tls.key, CRAFT_WEBUI_PUBLIC_URL: `https://127.0.0.1:${port}`,
  }) })
  check('standalone server listens on loopback', await waitFor(() => server.failedToStart ? false : reachable(port), 90000))
}
async function connectCdp(port) {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })).json()
  const target = targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl && t.url.startsWith('file:') && t.url.includes('index.html'))
  if (!target) throw new Error('renderer target missing')
  const url = new URL(target.webSocketDebuggerUrl)
  if (!['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) || Number(url.port) !== port) throw new Error('unexpected debugger endpoint')
  url.hostname = '127.0.0.1'
  const socket = new WebSocket(url); await Promise.race([once(socket, 'open'), delay(3000).then(() => { throw new Error('CDP timeout') })])
  let seq = 0; const pending = new Map()
  socket.addEventListener('message', event => {
    const message = parseCdpReply(event.data)
    if (!message) return
    const request = pending.get(message.id)
    if (!request) return
    pending.delete(message.id)
    clearTimeout(request.timer)
    if (message.error || message.result?.exceptionDetails) request.reject(new Error('CDP command failed'))
    else request.resolve(message.result)
  })
  socket.addEventListener('close', () => {
    for (const request of pending.values()) {
      clearTimeout(request.timer)
      request.reject(new Error('CDP command failed'))
    }
    pending.clear()
  })
  return { close: () => socket.close(), call(method, params = {}) {
    return new Promise((resolveCall, reject) => {
      const id = ++seq
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP timeout')) }, 10000)
      pending.set(id, { timer, resolve: resolveCall, reject })
      try {
        socket.send(JSON.stringify({ id, method, params }))
      } catch (error) {
        pending.delete(id)
        clearTimeout(timer)
        reject(error)
      }
    })
  } }
}
async function page(fn, ...args) {
  return (await cdp.call('Runtime.evaluate', { expression: `(${fn.toString()})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true })).result.value
}
async function button(name) {
  return page(label => { const item = [...document.querySelectorAll('button')].find(e => e.textContent.trim() === label && !e.disabled); if (!item) return false; item.click(); return true }, name)
}
async function fill(selector, value) {
  return page((query, text) => { const input = document.querySelector(query); if (!input) return false; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, text); input.dispatchEvent(new Event('input', { bubbles: true })); return true }, selector, value)
}
async function route(label, marker, open = true) {
  check(`${label}: connected remote transport`, await waitFor(() => page(async () => { const s = await window.electronAPI.getTransportConnectionState(); return s.mode === 'remote' && s.status === 'connected' })))
  check(`${label}: remote session listed`, await waitFor(() => page(() => document.body.innerText.includes('Remote Route Witness'))))
  if (open) {
    check(`${label}: session opened`, await waitFor(() => page(id => {
      const row = document.getElementById('item-' + id)
      const title = row?.querySelector('[data-slot="entity-row-title"]')
      if (!title) return false
      // SessionItem activates on mousedown, not click. This is synthetic DOM input.
      title.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, buttons: 1 }))
      return true
    }, sessionId)))
  }
  check(`${label}: remote transcript through renderer IPC`, await waitFor(() => page(async (id, text) => (await window.electronAPI.getSessionMessages(id))?.messages?.some(m => m.content === text), sessionId, marker)))
  check(`${label}: transcript visible`, await waitFor(() => page(text => document.body.innerText.includes(text), marker)))
}

try {
  stage = 'TLS and server'; const tls = createLoopbackTls(root), rpcPort = await freePort(); let cdpPort = await freePort()
  while (cdpPort === rpcPort) cdpPort = await freePort()
  seed(); await startServer(rpcPort, tls)
  stage = 'installed app'; const exe = join(app, 'Contents', 'MacOS', 'Muskeg Hub')
  desktop = launch(exe, [`--user-data-dir=${dir('app', 'profile')}`, `--remote-debugging-port=${cdpPort}`], { cwd: root, env: environment('app', { NODE_EXTRA_CA_CERTS: tls.ca }) })
  check('installed renderer connected', await waitFor(async () => {
    if (desktop.failedToStart || desktop.exitCode !== null) return false
    cdp?.close(); cdp = await connectCdp(cdpPort)
    return page(() => typeof window.electronAPI?.getWorkspaces === 'function')
  }, 120000))
  check('workspace switcher or onboarding visible', await waitFor(() => page(() =>
    !!document.querySelector('[aria-label="Select Workspace"]') || document.body?.innerText.includes('Setup later')), 90000))
  if (await page(() => document.body.innerText.includes('Setup later'))) {
    check('defer onboarding', await button('Setup later'))
  }
  check('workspace switcher opened', await waitFor(() => page(() => { const el = document.querySelector('[aria-label="Select Workspace"]'); if (!el) return false; el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return true })))
  check('Add Workspace selected', await waitFor(() => page(() => { const el = [...document.querySelectorAll('[role=menuitem]')].find(e => e.innerText.includes('Add Workspace')); if (!el) return false; el.click(); return true })))
  check('remote connection selected', await waitFor(() => page(() => { const el = [...document.querySelectorAll('button')].find(e => e.innerText.startsWith('Connect to remote server')); if (!el) return false; el.click(); return true })))
  const url = 'input[placeholder="ws://192.168.1.100:9100"]', secret = 'input[type=password]'
  check('Add Server form mounted', await waitFor(() => page(() => !!document.querySelector('input[type=password]'))))
  check('loopback WSS address set', await fill(url, `wss://127.0.0.1:${rpcPort}/`))
  check('wrong synthetic token set', await fill(secret, wrong)); check('test wrong token', await button('Test Connection'))
  check('wrong token refused and Connect disabled', await waitFor(() => page(() => { const d = document.querySelector('[role=dialog]'); const error = d?.querySelector('span.text-destructive')?.innerText; return error?.startsWith('Invalid token') && ![...(d?.querySelectorAll('button') ?? [])].some(b => b.textContent.trim() === 'Connect' && !b.disabled) })))
  check('correct synthetic token set', await fill(secret, token)); check('test correct token', await button('Test Connection'))
  check('trusted WSS discovery succeeds', await waitFor(() => page(() => /^Connected — v[0-9]+[.][0-9]+[.][0-9]+/m.test(document.body.innerText))))
  check('remote workspace discovered', await page(() => document.querySelector('[role=combobox]')?.innerText.includes('Remote Fixture')))
  check('Connect selected', await button('Connect'))
  check('remote workspace selected', await waitFor(() => page(() => document.querySelector('[aria-label="Select Workspace"]')?.innerText.includes('Remote Fixture'))))
  await route('initial', firstText)
  stage = 'outage and reconnect'; await stop(server); server = null
  check('remote outage detected', await waitFor(() => page(async () => (await window.electronAPI.getTransportConnectionState()).status !== 'connected')))
  seed(true); await startServer(rpcPort, tls)
  if (!await waitFor(() => page(async () => (await window.electronAPI.getTransportConnectionState()).status === 'connected'), 4000)) {
    check('visible Retry selected', await waitFor(() => button('Retry')))
  }
  check('refreshed session title after reconnect', await waitFor(() => page(() => document.body.innerText.includes('Remote Route Witness After Outage'))))
  await route('reconnect', nextText, false)
} catch {
  result.failedStage = stage
  process.exitCode = 1
} finally {
  cdp?.close()
  for (const child of [desktop, server]) try { await stop(child) } catch { result.cleanupFailed = true; process.exitCode = 1 }
  result.passed = result.checks.filter(c => c.pass).length; result.failed = result.checks.length - result.passed
  writeFileSync(resultPath, JSON.stringify(result, null, 2) + '\n', { mode: 0o600 })
}
