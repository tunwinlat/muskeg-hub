const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { createServer } = require('node:http')
const { writeFileSync } = require('node:fs')
const { join } = require('node:path')

const root = process.env.ELECTRON_CONTROL_ROOT
const mark = name => writeFileSync(join(root, name), '1', { mode: 0o600, flag: 'wx' })
function bindLoopback(port) {
  const server = createServer()
  server.on('upgrade', (request, socket) => {
    socket.on('error', () => socket.destroy())
    if (request.url !== '/control' || typeof request.headers['sec-websocket-key'] !== 'string') {
      socket.destroy()
      return
    }
    const accept = createHash('sha1').update(
      request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11',
    ).digest('base64')
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
      + 'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n')
    socket.once('data', () => socket.destroy())
  })
  return new Promise(resolve => {
    server.once('error', () => resolve(false))
    server.listen(port, '127.0.0.1', () => resolve(true))
  })
}

mark('main_entered')
app.once('render-process-gone', (_event, _contents, details) => {
  const reasons = ['clean-exit', 'abnormal-exit', 'killed', 'crashed',
    'oom', 'launch-failed', 'integrity-failure', 'memory-eviction']
  mark('render_gone_' + (reasons.includes(details.reason) ? details.reason : 'other'))
})
const wsPort = Number(process.env.ELECTRON_CONTROL_WS_PORT)
const unrelatedPort = Number(process.env.ELECTRON_CONTROL_UNRELATED_PORT)
const listener = bindLoopback(wsPort)
const unrelatedListener = bindLoopback(unrelatedPort)
app.whenReady().then(async () => {
  mark('app_ready')
  const window = new BrowserWindow({
    show: false,
    webPreferences: { preload: join(__dirname, 'preload.cjs') },
  })
  mark('window_created')
  const preferences = window.webContents.getLastWebPreferences()
  assert(!preferences.nodeIntegration && preferences.sandbox !== false && preferences.contextIsolation)
  mark('renderer_preferences_verified')
  const wsBound = await listener
  mark(wsBound ? 'ws_listener_bound' : 'ws_listener_refused')
  mark(await unrelatedListener ? 'unrelated_listener_bound' : 'unrelated_listener_refused')
  const endpoint = 'ws://127.0.0.1:' + wsPort
  try {
    await window.loadURL('data:text/html,' + encodeURIComponent(
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; connect-src ${endpoint}"><p id="probe">synthetic renderer</p>`,
    ))
    mark('load_url_completed')
  } catch (error) {
    mark('load_url_failed')
    throw error
  }
  const expression = "window.fixtureSandbox === true && typeof require === 'undefined' && document.querySelector('#probe').textContent === 'synthetic renderer'"
  try {
    const healthy = await window.webContents.executeJavaScript(expression)
    mark(healthy === true ? 'renderer_preload_verified' : 'renderer_preload_check_false')
    assert.equal(healthy, true)
  } catch (error) {
    mark('renderer_health_check_failed')
    throw error
  }
  mark('renderer_healthy')
  if (wsBound) {
    const opened = await window.webContents.executeJavaScript(`new Promise(resolve => {
      const ws = new WebSocket('${endpoint}/control');
      const timer = setTimeout(() => { ws.close(); resolve(false) }, 3000);
      ws.onopen = () => { clearTimeout(timer); ws.close(); resolve(true) };
      ws.onerror = () => { clearTimeout(timer); resolve(false) };
    })`)
    if (opened) mark('renderer_ws_connected')
  }
  if (process.env.ELECTRON_CONTROL_DEBUGGER === '1') {
    const debuggerClient = window.webContents.debugger
    debuggerClient.attach('1.3')
    try {
      const result = await debuggerClient.sendCommand('Runtime.evaluate', { expression, returnByValue: true })
      assert.equal(result.result.value, true)
      mark('in_process_debugger')
    } finally {
      debuggerClient.detach()
    }
  }
  mark('completed')
}).catch(() => app.exit(2))
