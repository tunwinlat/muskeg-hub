// Disposable Windows runner only. The caller owns the synthetic Linux server and CA.
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { isAbsolute, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const env = process.env
const required = ['QA_APP_EXE', 'QA_CA_FILE', 'QA_TOKEN_FILE', 'QA_WSS_URL', 'QA_EVIDENCE_FILE', 'QA_PRODUCT_SHA', 'QA_ARTIFACT_SHA256', 'RUNNER_TEMP']
for (const key of required) if (!env[key]) throw new Error(`Missing ${key}`)
if (process.platform !== 'win32' || process.arch !== 'x64' || env.QA_SYNTHETIC_SERVER !== 'yes') throw new Error('Disposable Windows x64 and synthetic server required')
for (const key of ['QA_APP_EXE', 'QA_CA_FILE', 'QA_TOKEN_FILE', 'QA_EVIDENCE_FILE', 'RUNNER_TEMP']) if (!isAbsolute(env[key])) throw new Error(`${key} must be absolute`)
const url = new URL(env.QA_WSS_URL)
if (url.protocol !== 'wss:' || url.username || url.password || url.hash || url.search) throw new Error('A credential-free WSS URL is required')
if (!/^[a-f0-9]{40}$/i.test(env.QA_PRODUCT_SHA) || !/^[a-f0-9]{64}$/i.test(env.QA_ARTIFACT_SHA256)) throw new Error('Product and artifact digests required')
const token = readFileSync(env.QA_TOKEN_FILE, 'utf8').trim()
if (!token || token.length > 4096) throw new Error('Invalid fixture token')
const root = mkdtempSync(join(env.RUNNER_TEMP, 'handoff-client-'))
const dir = (...parts) => { const path = join(root, ...parts); mkdirSync(path, { recursive: true }); return path }
const home = dir('home'), temp = dir('temp')
const localRoot = dir('config', 'workspaces', 'local-fixture')
const local = { id: 'local-fixture', slug: 'local-fixture', name: 'Local Fixture', rootPath: localRoot, createdAt: Date.now(), updatedAt: Date.now() }
writeFileSync(join(localRoot, 'config.json'), JSON.stringify(local))
writeFileSync(join(root, 'config', 'config.json'), JSON.stringify({ workspaces: [local], activeWorkspaceId: local.id, activeSessionId: null, llmConnections: [] }))
// Match the qualified installed IPC harness with an explicit Electron profile.
const profile = dir("electron-profile")
const cleanEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !/^(CRAFT_|MUSKEG_|CODEX_|OPENAI_|ANTHROPIC_|GOOGLE_|META_|GH_|GITHUB_|QA_|NODE_OPTIONS$|NODE_PATH$|ELECTRON_RUN_AS_NODE$)/i.test(key)))
const childEnv = { ...cleanEnv, HOME: home, TMP: temp, TEMP: temp, TMPDIR: temp, CRAFT_CONFIG_DIR: dir("config"), MUSKEG_DISABLE_UPDATES: "1", NODE_EXTRA_CA_CERTS: env.QA_CA_FILE }
const listener = createServer().listen(0, '127.0.0.1')
await once(listener, 'listening')
const port = listener.address().port
await new Promise(resolve => listener.close(resolve))
const result = { productSha: env.QA_PRODUCT_SHA, artifactSha256: env.QA_ARTIFACT_SHA256, platform: 'windows-x64', checks: [] }
let stage = 'launch', app, socket, seq = 0
const pending = new Map()
function check(name, value) { result.checks.push({ name, pass: !!value }); if (!value) throw new Error('check failed') }
async function wait(fn, ms = 30000) { const until = Date.now() + ms; do { try { const x = await fn(); if (x) return x } catch {} await sleep(250) } while (Date.now() < until); return false }
function call(method, params = {}) { return new Promise((resolve, reject) => { const id = ++seq; const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP timeout')) }, 10000); pending.set(id, x => { clearTimeout(timer); x.error || x.result?.exceptionDetails ? reject(new Error('CDP failure')) : resolve(x.result) }); socket.send(JSON.stringify({ id, method, params })) }) }
async function page(fn, ...args) { const response = await call('Runtime.evaluate', { expression: '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')', awaitPromise: true, returnByValue: true }); return response.result.value }
async function click(label) { return page(name => { const el = [...document.querySelectorAll('button')].find(x => x.getClientRects().length && x.textContent.trim() === name && !x.disabled); if (!el) return false; el.click(); return true }, label) }
async function fill(selector, value) { return page((s, v) => { const el = document.querySelector(s); if (!el) return false; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); return true }, selector, value) }
const launch = { cdpResponded: false, pageTargetSeen: false, bridgeReady: false, spawnError: false }
result.launch = launch
try {
  if (!existsSync(env.QA_APP_EXE) || !existsSync(env.QA_CA_FILE)) throw new Error('Missing installed app or CA')
  app = spawn(env.QA_APP_EXE, [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`], { cwd: env.QA_WINDOWS_PRODUCT_DIR, env: childEnv, stdio: 'ignore', windowsHide: true })
  app.on('error', () => { launch.spawnError = true })
  const attached = await wait(async () => {
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })).json()
    launch.cdpResponded = true
    const target = targets.find(x => x.type === 'page' && x.webSocketDebuggerUrl && x.url.startsWith('file:') && x.url.includes('index.html'))
      ?? targets.find(x => x.type === 'page' && x.webSocketDebuggerUrl && !x.url.startsWith('devtools:'))
    if (!target) return false
    launch.pageTargetSeen = true
    const address = new URL(target.webSocketDebuggerUrl)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(address.hostname) || Number(address.port) !== port) throw new Error('Unexpected CDP address')
    address.hostname = '127.0.0.1'; socket = new WebSocket(address)
    await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }) })
    socket.addEventListener('message', event => { const message = JSON.parse(event.data); const cb = pending.get(message.id); if (cb) { pending.delete(message.id); cb(message) } })
    launch.bridgeReady = await page(() => typeof window.electronAPI?.getTransportConnectionState === 'function')
    if (!launch.bridgeReady) socket.close()
    return launch.bridgeReady
  }, 120000)
  check('installed renderer attached', attached)
  stage = 'onboarding'
  check('local shell ready', await wait(async () => { await click('Get Started'); await click('Setup later'); return page(() => !!document.querySelector('[aria-label="Select Workspace"]')) }, 90000))
  stage = 'add remote server'
  check('workspace menu', await page(() => { const el = document.querySelector('[aria-label="Select Workspace"]'); if (!el) return false; el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return true }))
  check('add workspace', await wait(() => page(() => { const el = [...document.querySelectorAll('[role=menuitem]')].find(x => x.textContent.includes('Add Workspace')); if (!el) return false; el.click(); return true })))
  check('remote server form', await wait(() => page(() => { const el = [...document.querySelectorAll('button')].find(x => x.innerText.startsWith('Connect to remote server')); if (!el) return false; el.click(); return true })))
  check('address and token accepted', await wait(() => fill('input[placeholder="ws://192.168.1.100:9100"]', env.QA_WSS_URL)) && await fill('input[type=password]', token))
  check('discovery started', await click('Test Connection'))
  check('trusted WSS discovery', await wait(() => page(() => /^Connected — v[0-9]+[.][0-9]+[.][0-9]+/m.test(document.body.innerText))))
  const fixtureSelected = () => page(() => [...document.querySelectorAll('[role=combobox]')].some(x => x.getClientRects().length && x.textContent.trim() === 'Remote Fixture'))
  if (!await fixtureSelected()) {
    check('workspace picker opened', await wait(() => page(() => {
      const trigger = [...document.querySelectorAll('[role=combobox]')].find(x => x.getClientRects().length)
      if (!trigger) return false
      trigger.focus()
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      return true
    })))
    check('matching fixture option selected', await wait(() => page(() => {
      const item = [...document.querySelectorAll('[role=option]')].find(x => x.getClientRects().length && x.textContent.trim() === 'Remote Fixture')
      if (!item) return false
      item.click()
      return true
    })))
  }
  check('fixture workspace selected', await wait(fixtureSelected))
  check('connect clicked', await wait(() => click('Connect')))
  check('remote workspace displayed', await wait(() => page(() => [...document.querySelectorAll('[data-workspace-switcher="topbar"], [aria-label="Select Workspace"]')].some(x => x.getClientRects().length && x.textContent.includes('Remote Fixture')))))
  check('remote attachment active', await wait(() => page(async () => { const s = await window.electronAPI.getTransportConnectionState(); return s.mode === 'remote' && s.status === 'connected' && !!s.nativeSetupAttachment && !!s.nativeSetupWorkspaceId })))
  stage = 'settings'
  check('settings opened', await wait(() => page(() => { const el = [...document.querySelectorAll('nav[aria-label="Main navigation"] button')].find(x => x.querySelector('span[title="Settings"]')); if (!el) return false; el.click(); return true })))
  check('AI opened', await wait(() => page(() => { const el = [...document.querySelectorAll('.settings-item [data-slot="entity-row-title"]')].find(x => x.textContent.trim() === 'AI'); if (!el) return false; el.closest('button')?.click(); return true })))
  check('provider chooser opened', await wait(() => page(() => { const el = [...document.querySelectorAll('button')].find(x => /^\+?\s*add connection$/i.test(x.textContent.trim())); if (!el) return false; el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' })); return true })))
  check('antigravity chosen', await wait(() => page(() => { const el = [...document.querySelectorAll('[role=menuitem]')].find(x => x.textContent.includes('Google Antigravity')); if (!el) return false; el.click(); return true })))
  check('remote host and sign-in displayed', await wait(() => page(host => { const d = [...document.querySelectorAll('[role=dialog]')].find(x => x.textContent.includes('Google Antigravity')); return !!d && d.textContent.includes(host) && !d.textContent.includes('This computer') && [...d.querySelectorAll('button')].some(x => x.textContent.trim() === 'Continue with Google' && !x.disabled) }, url.host)))
  stage = 'synthetic handoff'
  check('login started', await click('Continue with Google'))
  check('code input visible', await wait(() => page(() => !!document.querySelector('[role=dialog] input[type=password]'))))
  check('synthetic code entered', await fill('[role=dialog] input[type=password]', 'synthetic-handoff-code'))
  check('code submitted and input cleared immediately', await wait(() => page(() => { const d = document.querySelector('[role=dialog]'); const input = d?.querySelector('input[type=password]'); const button = [...(d?.querySelectorAll('button') ?? [])].find(x => x.textContent.trim() === 'Submit code' && !x.disabled); if (!input || !button) return false; button.click(); return input.value === '' })))
  check('fixture model discovered', await wait(() => page(() => { const d = document.querySelector('[role=dialog]'); return !!d && [...d.querySelectorAll('option')].some(o => o.value === 'fixture-model') })))
  stage = 'stale attachment'
  const stale = await page(async () => {
    const a = window.electronAPI, initial = await a.getTransportConnectionState()
    const close = [...document.querySelectorAll('[role=dialog] button')].find(x => x.textContent.trim() === 'Close'); close?.click()
    for (let i = 0; i < 40 && document.querySelector('[role=dialog]'); i++) await new Promise(r => setTimeout(r, 100))
    const switcher = document.querySelector('[aria-label="Select Workspace"]')
    switcher?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    for (let i = 0; i < 120; i++) { const item = [...document.querySelectorAll('[role=menuitem]')].find(x => x.textContent.includes('Local Fixture')); if (item) { item.click(); break } await new Promise(r => setTimeout(r, 250)) }
    for (let i = 0; i < 120; i++) { const s = await a.getTransportConnectionState(); if (s.status === 'connected' && s.nativeSetupAttachment && s.nativeSetupAttachment !== initial.nativeSetupAttachment) { try { await a.setupNativeAgent('antigravity', 'submitLoginCode', initial.nativeSetupAttachment, 'synthetic-handoff-code'); return false } catch (e) { return e?.code === 'STALE_WORKSPACE_ATTACHMENT' } } await new Promise(r => setTimeout(r, 250)) } return false
  })
  check('stale submission rejected with code', stale)
} catch { result.failedStage = stage; process.exitCode = 1 }
finally {
  launch.exitCode = app?.exitCode ?? null
  socket?.close()
  if (app?.pid && app.exitCode === null) { try { execFileSync('taskkill.exe', ['/PID', String(app.pid), '/T', '/F'], { stdio: 'ignore', timeout: 15000 }) } catch { result.cleanupFailed = true; process.exitCode = 1 } }
  writeFileSync(env.QA_EVIDENCE_FILE, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' })
}
