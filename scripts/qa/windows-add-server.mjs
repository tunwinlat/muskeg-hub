import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { createConnection, createServer } from 'node:net'
import { dirname, join, parse } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const kind = process.env.CASE_KIND
if (process.platform !== 'win32' || process.arch !== 'x64' || !['baseline', 'candidate'].includes(kind)) {
  throw new Error('This harness requires Windows x64 and a selected installer')
}
const root = mkdtempSync(join(process.env.RUNNER_TEMP, 'remote-qa-'))
const evidence = join(process.env.RUNNER_TEMP, 'qa-evidence', 'results.json')
const exe = join(process.env.LOCALAPPDATA, 'Programs', 'muskeg-hub', 'Muskeg Hub.exe')
const product = join(process.env.GITHUB_WORKSPACE, 'product')
const token = randomBytes(12).toString('hex')
const wrong = randomBytes(12).toString('hex')
const password = randomBytes(12).toString('hex')
const body = 'Synthetic transcript from standalone server'
const after = 'Synthetic transcript refreshed after reconnect'
const sessionId = '261221-remote-fixture'
const workspaceId = 'remote-fixture'
const result = { kind, platform: process.platform, arch: process.arch, checks: [] }
let stage = 'initialize'
let app
let server
let compatibility
let cdp
let tls
let rpcPort
let cdpPort
let appPid
let foundCredential = false
const startupSignals = new Set()
const logTail = new Map()

function publish() {
  writeFileSync(evidence, JSON.stringify(result, null, 2) + '\n')
}
function check(label, ok) {
  result.checks.push({ label, pass: Boolean(ok) })
  console.log((ok ? 'PASS ' : 'FAIL ') + label)
  publish()
  if (!ok) throw new Error('check failed')
}
function dir(...parts) {
  const p = join(root, ...parts)
  mkdirSync(p, { recursive: true })
  return p
}
function environment(role, extra = {}) {
  const env = {}
  for (const name of ['PATH', 'SystemRoot', 'SystemDrive', 'COMSPEC', 'PATHEXT', 'WINDIR',
    'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData', 'PROCESSOR_ARCHITECTURE', 'USERNAME',
    'SESSIONNAME', 'USERDOMAIN', 'ALLUSERSPROFILE', 'PUBLIC', 'COMMONPROGRAMFILES', 'NUMBER_OF_PROCESSORS']) {
    if (process.env[name]) env[name] = process.env[name]
  }
  const temporary = dir(role, 'tmp')
  const home = dir(role, 'home')
  return {
    ...env, HOME: home, USERPROFILE: home, HOMEDRIVE: parse(home).root.slice(0, 2),
    HOMEPATH: home.slice(2), APPDATA: dir(role, 'roaming'),
    LOCALAPPDATA: dir(role, 'local'), TMP: temporary, TEMP: temporary, TMPDIR: temporary,
    CRAFT_CONFIG_DIR: dir(role, 'config'), MUSKEG_DISABLE_UPDATES: '1', ...extra,
  }
}
function hasCredential(text) {
  return [token, wrong, password].some(value => text.includes(value))
}
function start(name, command, args, options) {
  const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] })
  child.on('error', () => { child.qaSpawnError = true })
  for (const [index, stream] of [child.stdout, child.stderr].entries()) {
    const key = name + index
    stream.setEncoding('utf8')
    stream.on('data', chunk => {
      const text = (logTail.get(key) ?? '') + chunk
      foundCredential ||= hasCredential(text)
      if (/^initial launch|^relaunch/.test(name)) {
        const signals = [
          ['devtools-listener', /DevTools listening on/],
          ['uncaught-js', /Uncaught Exception|JavaScript error occurred|UnhandledPromiseRejection/i],
          ['module-resolution', /Cannot find module|Cannot find package|MODULE_NOT_FOUND|ERR_INVALID_ARG_VALUE/i],
          ['sandbox-runtime', /sandbox.{0,60}(fatal|error)|sandbox_win.{0,60}denied/i],
          ['address-in-use', /address already in use|ERR_ADDRESS_IN_USE/i],
          ['permission', /access is denied|access denied|EACCES|EPERM/i],
          ['window-created', /Created window for first workspace|did-finish-load/i],
        ]
        for (const [label, pattern] of signals) if (pattern.test(text)) startupSignals.add(label)
      }
      logTail.set(key, text.slice(-256))
    })
  }
  return child
}
async function exited(child, ms) {
  if (!child || child.exitCode !== null || child.signalCode !== null || child.qaSpawnError) return true
  return Promise.race([once(child, 'exit').then(() => true), sleep(ms, false, { ref: false })])
}
async function stop(child) {
  if (await exited(child, 50)) return
  const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
  await Promise.race([once(killer, 'exit'), sleep(10000, undefined, { ref: false })])
  if (!await exited(child, 10000)) throw new Error('child did not exit')
}
async function waitFor(probe, ms = 30000) {
  const deadline = Date.now() + ms
  do {
    try { if (await probe()) return true } catch {}
    await sleep(250)
  } while (Date.now() < deadline)
  return false
}
async function freePort() {
  const socket = createServer()
  socket.listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const { port } = socket.address()
  await new Promise(resolve => socket.close(resolve))
  return port
}
function reachable(port) {
  return new Promise(resolve => {
    const sock = createConnection({ host: '127.0.0.1', port })
    const finish = value => { sock.destroy(); resolve(value) }
    sock.once('connect', () => finish(true))
    sock.once('error', () => finish(false))
    sock.setTimeout(1000, () => finish(false))
  })
}
function seed(restarted = false) {
  const workspace = dir('server', 'config', 'workspaces', workspaceId)
  const session = dir('server', 'config', 'workspaces', workspaceId, 'sessions', sessionId)
  const now = Date.now()
  if (!restarted) {
    const config = { id: workspaceId, slug: workspaceId, name: 'Remote Fixture', rootPath: workspace, createdAt: now, updatedAt: now }
    writeFileSync(join(workspace, 'config.json'), JSON.stringify(config))
    writeFileSync(join(root, 'server', 'config', 'config.json'), JSON.stringify({
      workspaces: [config], activeWorkspaceId: workspaceId, activeSessionId: null, llmConnections: [],
    }))
  }
  const title = restarted ? 'Remote Route Witness After Outage' : 'Remote Route Witness'
  const header = { id: sessionId, name: title, workspaceRootPath: workspace, createdAt: now,
    lastUsedAt: now, messageCount: 1, tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 } }
  const message = { id: restarted ? 'fixture-message-after' : 'fixture-message', type: 'user', content: restarted ? after : body, timestamp: now }
  writeFileSync(join(session, 'session.jsonl'), JSON.stringify(header) + '\n' + JSON.stringify(message) + '\n')
}
async function startServer(label) {
  const web = dir('server', 'web')
  writeFileSync(join(web, 'index.html'), '<title>Fixture</title>')
  server = start(label, 'bun.exe', ['run', 'packages/server/src/index.ts'], {
    cwd: product,
    env: environment('server', {
      CRAFT_RPC_HOST: '127.0.0.1', CRAFT_RPC_PORT: String(rpcPort), CRAFT_PRINT_SERVER_TOKEN: '0',
      CRAFT_SERVER_TOKEN: token, CRAFT_WEBUI_PASSWORD: password, CRAFT_WEBUI_DIR: web,
      CRAFT_RPC_TLS_CERT: tls.cert, CRAFT_RPC_TLS_KEY: tls.key,
      CRAFT_WEBUI_PUBLIC_URL: 'https://127.0.0.1:' + rpcPort,
    }),
  })
  check(label + ' listening on loopback', await waitFor(() => reachable(rpcPort), 90000))
}
function usePage(ws) {
  const pending = new Map()
  let seq = 0
  ws.addEventListener('message', event => {
    const message = JSON.parse(event.data)
    pending.get(message.id)?.(message)
  })
  ws.addEventListener('close', () => {
    for (const callback of pending.values()) callback({ error: true })
  })
  return {
    close: () => ws.close(),
    call(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = ++seq
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error('CDP command timeout'))
        }, 5000)
        pending.set(id, message => {
          clearTimeout(timer)
          pending.delete(id)
          if (message.error || message.result?.exceptionDetails) reject(new Error('CDP command failed'))
          else resolve(message.result)
        })
        ws.send(JSON.stringify({ id, method, params }))
      })
    },
  }
}
async function attach(probe) {
  let response
  try {
    response = await fetch('http://127.0.0.1:' + cdpPort + '/json/list', { signal: AbortSignal.timeout(2000) })
  } catch {
    probe.last = 'CDP HTTP unavailable'
    return false
  }
  probe.http = response.ok
  const targets = await response.json()
  const target = targets.find(entry => entry.type === 'page' && entry.webSocketDebuggerUrl && entry.url.startsWith('file:') && entry.url.includes('index.html'))
    ?? targets.find(entry => entry.type === 'page' && entry.webSocketDebuggerUrl && !entry.url.startsWith('devtools:'))
  if (!target) {
    probe.last = 'no debuggable page'
    return false
  }
  const url = new URL(target.webSocketDebuggerUrl)
  if (!['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) || Number(url.port) !== cdpPort) {
    probe.last = 'advertised debugger endpoint unexpected'
    return false
  }
  url.hostname = '127.0.0.1'
  const socket = new WebSocket(url)
  try {
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true })
      socket.addEventListener('error', reject, { once: true })
      setTimeout(() => { if (socket.readyState !== WebSocket.OPEN) { socket.close(); reject(new Error('CDP open timeout')) } }, 2500).unref()
    })
  } catch {
    probe.last = 'debugger websocket unavailable'
    return false
  }
  cdp = usePage(socket)
  if (!await page(() => typeof window.electronAPI?.getWorkspaces === 'function').catch(() => false)) {
    probe.last = 'page missing app preload'
    cdp.close()
    cdp = null
    return false
  }
  probe.last = 'attached'
  return true
}
async function page(fn, ...args) {
  const reply = await cdp.call('Runtime.evaluate', {
    expression: '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')',
    awaitPromise: true, returnByValue: true,
  })
  return reply.result.value
}
async function launch(label) {
  startupSignals.clear()
  cdpPort = await freePort()
  appPid = null
  // Match the installed-app launch path used by the release verifier. Keep the native process
  // attached to a PowerShell supervisor so it can report the PID and actual exit status.
  const launcher = [
    '$ErrorActionPreference = "Stop"',
    '$proc = Start-Process -FilePath $env:QA_EXE -WorkingDirectory $env:QA_EXE_DIR -ArgumentList $env:QA_APP_ARGS -PassThru -RedirectStandardOutput $env:QA_STDOUT -RedirectStandardError $env:QA_STDERR',
    'Write-Output ("QA_APP_PID=" + $proc.Id)',
    '$proc.WaitForExit()',
    'exit $proc.ExitCode',
  ].join('; ')
  app = start(label, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', launcher], {
    cwd: dirname(exe),
    env: environment('app', {
      CRAFT_IS_PACKAGED: 'false', ELECTRON_ENABLE_LOGGING: '1', NODE_EXTRA_CA_CERTS: tls.ca,
      QA_EXE: exe, QA_EXE_DIR: dirname(exe),
      // The VM user itself is disposable. Match the official installed verifier's default
      // Electron profile resolution while keeping product configuration, HOME and TMP separate.
      APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA,
      QA_APP_ARGS: '--remote-debugging-port=' + cdpPort,
      QA_STDOUT: join(root, label + '.stdout.log'), QA_STDERR: join(root, label + '.stderr.log'),
    }),
    windowsHide: true,
  })
  let launcherText = ''
  app.stdout.setEncoding('utf8')
  app.stdout.on('data', chunk => {
    launcherText = (launcherText + chunk).slice(-512)
    const match = launcherText.match(/QA_APP_PID=(\d+)/)
    if (match) appPid = Number(match[1])
  })
  const diagnostics = { http: false, last: 'not probed' }
  let attached = false
  await waitFor(async () => {
    if (app.exitCode !== null || app.qaSpawnError) return true
    attached = await attach(diagnostics)
    return attached
  }, 120000)
  result.launch = { ...result.launch, [label]: {
    ...diagnostics, exitCode: app.exitCode, spawnError: !!app.qaSpawnError, nativePidSeen: appPid !== null,
    signals: [...startupSignals],
    nativeLogFiles: [label + '.stdout.log', label + '.stderr.log'].map(log => {
      const path = join(root, log)
      const content = existsSync(path) ? readFileSync(path, 'utf8') : ''
      return { present: existsSync(path), bytes: Buffer.byteLength(content),
        debuggerListener: /DevTools listening on/.test(content),
        javascriptError: /Uncaught Exception|JavaScript error occurred|MODULE_NOT_FOUND|ERR_INVALID_ARG_VALUE/.test(content) }
    }),
  } }
  check(label + ' installed renderer connected', attached)
  check(label + ' workspace switcher or first-run page visible', await waitFor(() => page(() => (
    !!document.querySelector('[aria-label="Select Workspace"]') || document.body?.innerText.includes('Setup later')
  )), 90000))
  if (await page(() => document.body.innerText.includes('Setup later'))) await button('Setup later')
  await cdp.call('Page.bringToFront')
}
async function button(label) {
  if (!await page(name => {
    const item = [...document.querySelectorAll('button')].find(e => e.textContent.trim() === name && !e.disabled)
    if (!item) return false
    item.click()
    return true
  }, label)) throw new Error('button unavailable')
}
async function menu(label) {
  return page(name => {
    const node = document.querySelector('[aria-label="' + name + '"]')
    if (!node) return false
    node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    return true
  }, label)
}
async function menuItem(label, delay = false) {
  return page((name, defer) => {
    const node = [...document.querySelectorAll('[role=menuitem]')].find(e => e.innerText.includes(name))
    if (!node) return false
    if (defer) setTimeout(() => node.click(), 100)
    else node.click()
    return true
  }, label, delay)
}
async function openForm() {
  check('workspace switcher opened', await waitFor(() => menu('Select Workspace')))
  check('visible Add Workspace item opened', await waitFor(() => menuItem('Add Workspace')))
  check('visible Connect to remote server mode selected', await waitFor(() => page(() => {
    const item = [...document.querySelectorAll('button')].find(e => e.innerText.startsWith('Connect to remote server'))
    if (!item) return false
    item.click()
    return true
  })))
  check('actual Add Server form mounted', await waitFor(() => page(() => !!document.querySelector('input[type=password]'))))
}
async function fill(selector, value) {
  if (!await page((query, text) => {
    const input = document.querySelector(query)
    if (!input) return false
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  }, selector, value)) throw new Error('form input missing')
}
const tokenInput = 'input[type=password]'
const tokenGuidance = 'Add Server requires the server token. The Web UI password may differ. Verify the server address.'
const urlInput = 'input[placeholder="ws://192.168.1.100:9100"]'
async function typeInto(selector, value, label) {
  const focused = await page(query => {
    const input = document.querySelector(query)
    if (!input) return false
    input.focus()
    input.select()
    window.__typedInput = 0
    window.__typedInputController?.abort()
    window.__typedInputController = new AbortController()
    input.addEventListener('input', event => {
      if (event.isTrusted && event.inputType === 'insertText') window.__typedInput++
    }, { signal: window.__typedInputController.signal })
    return document.activeElement === input
  }, selector)
  if (!focused) throw new Error('could not focus typed input')
  const backspace = { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 }
  await cdp.call('Input.dispatchKeyEvent', { ...backspace, type: 'rawKeyDown' })
  await cdp.call('Input.dispatchKeyEvent', { ...backspace, type: 'keyUp' })
  for (const character of value) {
    const code = /^[0-9]$/.test(character) ? 'Digit' + character : 'Key' + character.toUpperCase()
    const keyCode = character.toUpperCase().charCodeAt(0)
    const key = { key: character, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode }
    await cdp.call('Input.dispatchKeyEvent', { ...key, type: 'keyDown', text: character, unmodifiedText: character })
    await cdp.call('Input.dispatchKeyEvent', { ...key, type: 'keyUp' })
  }
  check(label + ': trusted text input matches typed bytes', await page((query, expected) =>
    document.querySelector(query).value === expected && window.__typedInput === expected.length, selector, value))
}

async function discovery(label, success) {
  await button('Test Connection')
  check(label, await waitFor(() => page(expected => {
    if (expected) return /^Connected — v[0-9]+[.][0-9]+[.][0-9]+/m.test(document.body.innerText)
    const dialog = document.querySelector('[role=dialog]')
    const error = dialog?.querySelector('span.text-destructive')?.innerText.trim()
    const canConnect = [...(dialog?.querySelectorAll('button') ?? [])].some(b => b.textContent.trim() === 'Connect' && !b.disabled)
    return error?.startsWith('Invalid token') && !canConnect
  }, success)))
  if (!success) {
    const expected = kind === 'candidate' ? 'Invalid token — ' + tokenGuidance : 'Invalid token'
    check(label + ': exact version-specific refusal displayed', await page(message =>
      document.querySelector('[role=dialog] span.text-destructive')?.innerText.trim() === message, expected))
  }
}
async function nonAuthDiscovery(label, expected) {
  await button('Test Connection')
  const guidanceClauses = tokenGuidance.split('. ').map(part => part.replace(/[.]$/, ''))
  check(label, await waitFor(() => page((source, flags, clauses) => {
    const error = document.querySelector('[role=dialog] span.text-destructive')?.innerText.trim()
    return !!error && new RegExp(source, flags).test(error) &&
      !error.includes('Invalid token') && clauses.every(clause => !error.includes(clause))
  }, expected.source, expected.flags, guidanceClauses)))
}
async function nativePaste() {
  await fill(tokenInput, '')
  await cdp.call('Page.bringToFront')
  check('password field focused for native clipboard', await page(secret => {
    const input = document.querySelector('input[type=password]')
    window.__acceptancePaste = null
    input.addEventListener('paste', event => {
      const value = event.clipboardData.getData('text/plain')
      window.__acceptancePaste = {
        trusted: event.isTrusted,
        newline: /[\r\n]/.test(value), tab: value.includes('\t'),
        edges: value.startsWith(' ') && value.endsWith(' '), trimmedMatches: value.trim() === secret,
      }
    }, { once: true })
    input.focus()
    return document.activeElement === input
  }, token))
  const script = '$ErrorActionPreference="Stop"; Add-Type -AssemblyName System.Windows.Forms; ' +
    '[Windows.Forms.Clipboard]::SetText([Console]::In.ReadToEnd());'
  const ps = spawn('powershell.exe', ['-NoProfile', '-STA', '-NonInteractive', '-Command', script],
    { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
  ps.stdin.end(' \r\n' + token + '\t ')
  const status = await Promise.race([once(ps, 'exit'), sleep(20000, [null], { ref: false })])
  if (status[0] !== 0) await stop(ps)
  check('native Windows clipboard receives CRLF, tab and spaces', status[0] === 0)
  // Ctrl+V is dispatched through Chromium and consumes the native Windows clipboard.
  // Neither ClipboardEvent nor password DOM content is manufactured by the harness.
  for (const type of ['rawKeyDown', 'keyUp']) {
    await cdp.call('Input.dispatchKeyEvent', { type, key: 'v', code: 'KeyV', modifiers: 2,
      windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86 })
  }
  const paste = await waitFor(() => page(() => !!window.__acceptancePaste), 3000)
  if (!paste) {
    const activate = '$w=New-Object -ComObject WScript.Shell; if (!$w.AppActivate(' + String(appPid ?? app.pid) + ')) { exit 2 }; $w.SendKeys("^v")'
    const input = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', activate], { stdio: 'ignore', windowsHide: true })
    await Promise.race([once(input, 'exit'), sleep(10000, undefined, { ref: false })])
  }
  check('trusted paste event reached visible password field', await waitFor(() => page(() => window.__acceptancePaste?.trusted), 6000))
  result.paste = await page(secret => {
    const value = document.querySelector('input[type=password]').value
    return { clipboard: window.__acceptancePaste, dom: {
      newline: /[\r\n]/.test(value), tab: value.includes('\t'), padded: value !== value.trim(), trimmedMatches: value.trim() === secret,
    } }
  }, token)
  check('native paste carries newline, tab and edges; DOM retains padding', result.paste.clipboard.newline &&
    result.paste.clipboard.tab && result.paste.clipboard.edges && result.paste.clipboard.trimmedMatches &&
    result.paste.dom.padded && result.paste.dom.trimmedMatches)
}
async function route(label, marker, open = true) {
  check(label + ': saved remote selected', await waitFor(() => page(() => document.querySelector('[aria-label="Select Workspace"]')?.innerText.includes('Remote Fixture'))))
  check(label + ': connected remote transport', await waitFor(() => page(async () => {
    const { mode, status } = await window.electronAPI.getTransportConnectionState()
    return mode === 'remote' && status === 'connected'
  })))
  check(label + ': actual remote-only session listed', await waitFor(() => page(() => document.body.innerText.includes('Remote Route Witness'))))
  if (open && !await page(text => document.body.innerText.includes(text), marker)) {
    await cdp.call('Page.bringToFront')
    const point = await page(id => {
      const row = document.getElementById('item-' + id)
      row.scrollIntoView({ block: 'nearest' })
      const target = [...row.querySelectorAll('span')].find(el => el.textContent.trim().startsWith('Remote Route Witness'))
      const bounds = (target ?? row).getBoundingClientRect()
      return { x: Math.round(bounds.left + bounds.width / 2), y: Math.round(bounds.top + bounds.height / 2) }
    }, sessionId)
    await cdp.call('Input.dispatchMouseEvent', { ...point, type: 'mouseMoved' })
    for (const clickCount of [1, 2]) {
      await cdp.call('Input.dispatchMouseEvent', { ...point, type: 'mousePressed', button: 'left', clickCount })
      await cdp.call('Input.dispatchMouseEvent', { ...point, type: 'mouseReleased', button: 'left', clickCount })
    }
    if (!await waitFor(() => page(text => document.body.innerText.includes(text), marker), 2500)) {
      await page(id => document.getElementById('item-' + id).click(), sessionId)
    }
  }
  check(label + ': authenticated remote transcript returned through renderer IPC', await waitFor(() => page(async (id, text) => {
    const session = await window.electronAPI.getSessionMessages(id)
    return session?.messages?.some(message => message.content === text)
  }, sessionId, marker)))
  check(label + ': actual remote transcript visible', await waitFor(() => page(text => document.body.innerText.includes(text), marker)))
}
function savedToken(label) {
  const config = JSON.parse(readFileSync(join(root, 'app', 'config', 'config.json'), 'utf8'))
  const saved = config.workspaces.find(item => item.remoteServer?.remoteWorkspaceId === workspaceId)?.remoteServer
  check(label + ': saved credential exactly equals server credential', saved?.token === token)
}
async function quit(label) {
  check(label + ': app menu opened', await waitFor(() => menu('Muskeg Hub menu')))
  check(label + ': visible Quit selected', await waitFor(() => menuItem('Quit Muskeg Hub', true)))
  check(label + ': process exited normally', await exited(app, 15000) && app.exitCode === 0)
  cdp.close()
  cdp = null
  app = null
  appPid = null
}
function collectLogs(path) {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name)
    if (entry.isDirectory()) collectLogs(child)
    else if (entry.isFile() && /\.log$/i.test(entry.name)) foundCredential ||= hasCredential(readFileSync(child, 'utf8'))
  }
}
async function generateTlsFixture() {
  const folder = dir('tls')
  const file = name => join(folder, name)
  const knownOpenSsl = [
    join(process.env.ProgramFiles ?? 'C:/Program Files', 'OpenSSL-Win64', 'bin', 'openssl.exe'),
    join(process.env.ProgramFiles ?? 'C:/Program Files', 'Git', 'usr', 'bin', 'openssl.exe'),
  ].find(existsSync)
  const openssl = knownOpenSsl ?? 'openssl.exe'
  const command = async args => {
    const child = spawn(openssl, args, { cwd: folder, stdio: 'ignore', windowsHide: true })
    const [code] = await once(child, 'exit')
    if (code !== 0) throw new Error('OpenSSL fixture command failed')
  }
  writeFileSync(file('extensions.cnf'), [
    'basicConstraints=critical,CA:FALSE', 'keyUsage=critical,digitalSignature,keyEncipherment',
    'extendedKeyUsage=serverAuth', 'subjectAltName=IP:127.0.0.1,DNS:localhost', '',
  ].join('\n'))
  await command(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '2', '-subj', '/CN=Muskeg Hub QA ephemeral root',
    '-keyout', 'ca.key', '-out', 'ca.pem', '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign'])
  await command(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-subj', '/CN=localhost',
    '-keyout', 'server.key', '-out', 'server.csr'])
  await command(['x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial',
    '-out', 'server.pem', '-days', '2', '-sha256', '-extfile', 'extensions.cnf'])
  await command(['verify', '-CAfile', 'ca.pem', '-verify_ip', '127.0.0.1', 'server.pem'])
  return { ca: file('ca.pem'), cert: file('server.pem'), key: file('server.key') }
}
function webAuth(value) {
  return new Promise((resolve, reject) => {
    const request = httpsRequest({
      hostname: '127.0.0.1', port: rpcPort, path: '/api/auth', method: 'POST',
      ca: readFileSync(tls.ca), headers: { 'content-type': 'application/json' },
    }, response => {
      const evidence = { status: response.statusCode, cookie: Boolean(response.headers['set-cookie']?.length),
        verifiedTls: response.socket.authorized === true }
      response.resume()
      resolve(evidence)
    })
    request.once('error', reject)
    request.setTimeout(10000, () => request.destroy(new Error('HTTPS timeout')))
    request.end(JSON.stringify({ password: value }))
  })
}

try {
  stage = 'trusted TLS fixture'
  tls = await generateTlsFixture()
  check('synthetic CA signs and verifies the loopback IP certificate', !!tls.ca)
  stage = 'initial source fixture'
  rpcPort = await freePort()
  seed()
  await startServer('standalone server')
  stage = 'browser HTTPS authentication'
  const browserOk = await webAuth(password)
  const browserWrong = await webAuth(token)
  check('HTTPS browser auth accepts separate password and issues a cookie', browserOk.status === 200 && browserOk.cookie && browserOk.verifiedTls)
  check('HTTPS browser auth rejects the desktop RPC token', browserWrong.status === 401 && !browserWrong.cookie && browserWrong.verifiedTls)
  stage = 'installed app launch and typed authentication'
  await launch('initial launch')
  await openForm()
  check('RPC token and browser password are distinct and each is 24 ASCII alphanumerics',
    /^[0-9A-Za-z]{24}$/.test(token) && /^[0-9A-Za-z]{24}$/.test(password) && token !== password)
  await fill(urlInput, 'wss://127.0.0.1:' + rpcPort + '/')
  await typeInto(tokenInput, token, 'typed exact 24-character RPC token')
  await discovery('typed exact RPC token discovers workspace from explicit verified WSS with port and root path', true)
  await fill(urlInput, 'https://127.0.0.1:' + rpcPort)
  await discovery('matching browser HTTPS URL normalizes to verified WSS', true)
  await typeInto(tokenInput, wrong, 'typed wrong token')
  await discovery('typed wrong credential rejected', false)
  await typeInto(tokenInput, password, 'typed browser password')
  await discovery('separate browser password rejected by desktop discovery', false)
  await fill(urlInput, 'invalid-url')
  await nonAuthDiscovery('malformed address reports URL error without token guidance', /^url is not a valid URL$/)
  await fill(urlInput, 'ftp://127.0.0.1:' + rpcPort)
  await nonAuthDiscovery('unsupported scheme reports protocol requirement without token guidance', /^url must use ws:.. or wss:..$/)
  const unusedPort = await freePort()
  await fill(urlInput, 'wss://127.0.0.1:' + unusedPort)
  await nonAuthDiscovery('unused loopback port reports connection refusal without token guidance', /ECONNREFUSED|could not connect|connection refused/i)
  await fill(urlInput, 'wss://127.0.0.1:' + rpcPort + '/#ignored')
  await nonAuthDiscovery('fragment in address receives a path validation error without token guidance', /^url must not contain a fragment$/)
  await fill(urlInput, 'wss://127.0.0.1:' + rpcPort + '/' + 'x'.repeat(2048))
  await nonAuthDiscovery('oversized address reports input limit without token guidance', /^url is too long$/)
  await fill(urlInput, 'wss://127.0.0.1:' + rpcPort + '/')
  await fill(tokenInput, 'x'.repeat(4097))
  await nonAuthDiscovery('oversized credential reports input limit without token guidance', /^token is too long$/)
  stage = 'authenticated compatibility fixture'
  const otherPort = await freePort()
  compatibility = start('compatibility', 'bun.exe', [join(process.env.GITHUB_WORKSPACE, 'harness', 'scripts', 'qa', 'windows-add-server-compat.mjs')], {
    cwd: product,
    env: environment('compatibility', { QA_PORT: String(otherPort), QA_TOKEN: token, QA_PRODUCT: product,
      QA_CERT: tls.cert, QA_KEY: tls.key }),
  })
  check('compatibility fixture listens on loopback', await waitFor(() => reachable(otherPort)))
  await fill(urlInput, 'wss://127.0.0.1:' + otherPort + '/')
  await typeInto(tokenInput, token, 'typed compatibility fixture RPC token')
  await nonAuthDiscovery('authenticated peer without discovery reports its own error without token guidance',
    /^No handler for: server:getWorkspaces$/)
  await fill(urlInput, 'wss://127.0.0.1:' + rpcPort + '/')
  stage = 'native Windows clipboard'
  await nativePaste()
  await discovery(kind === 'candidate' ? 'candidate discovers workspace from the native clipboard paste'
    : 'released baseline rejects native clipboard padding', kind === 'candidate')
  if (kind === 'baseline') {
    await typeInto(tokenInput, token, 'retyped exact token')
    await discovery('baseline exact token still works after padded refusal', true)
  }
  stage = 'visible save and routed transcript'
  check('discovered fixture selected in visible workspace picker', await page(() =>
    document.querySelector('[role=combobox]')?.innerText.includes('Remote Fixture')))
  await button('Connect')
  check('visible Connect saved the discovered workspace', await waitFor(() => page(() => document.querySelector('[aria-label="Select Workspace"]')?.innerText.includes('Remote Fixture'))))
  savedToken('after visible Connect')
  await route('after visible Connect', body)
  stage = 'clean quit and relaunch'
  await quit('first quit')
  await launch('relaunch')
  await route('relaunch', body)
  savedToken('relaunch')
  stage = 'server outage and reconnect'
  await stop(server)
  server = null
  check('desktop reports transport disconnected during outage', await waitFor(() => page(async () =>
    (await window.electronAPI.getTransportConnectionState()).status !== 'connected')))
  seed(true)
  await startServer('restored standalone server')
  const back = await waitFor(() => page(async () => (await window.electronAPI.getTransportConnectionState()).status === 'connected'), 4000)
  result.reconnect = back ? 'automatic' : 'visible Retry'
  if (!back) await button('Retry')
  check('updated remote session title after reconnect', await waitFor(() => page(() =>
    document.body.innerText.includes('Remote Route Witness After Outage'))))
  await route('reconnect', after, false)
  savedToken('reconnect')
  await quit('final quit')
} catch {
  result.failedStage = stage
  console.error('Acceptance stopped at ' + stage)
  process.exitCode = 1
} finally {
  cdp?.close()
  for (const child of [app, server, compatibility]) {
    try { await stop(child) } catch { result.cleanupFailed = true; process.exitCode = 1 }
  }
  // Raw streams, profile, clipboard and workspace data never leave the disposable runner.
  if (existsSync(root)) collectLogs(root)
  result.checks.push({ label: 'Raw app and server diagnostics omit synthetic credentials', pass: !foundCredential })
  result.passed = result.checks.filter(item => item.pass).length
  result.failed = result.checks.length - result.passed
  if (foundCredential) process.exitCode = 1
  publish()
}
