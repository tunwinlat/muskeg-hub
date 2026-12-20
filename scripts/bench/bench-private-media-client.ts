#!/usr/bin/env bun
/** Drive a built Web UI or desktop renderer via loopback CDP. Synthetic fixtures only. */
import { appendFileSync } from 'node:fs'

const [base, mode, output] = Bun.argv.slice(2)
if (!base?.startsWith('http://127.0.0.1:') || !mode || !output) {
  throw new Error('Usage: bun scripts/bench/bench-private-media-client.ts http://127.0.0.1:CDP_PORT inspect|measure OUTPUT')
}
const targets = mode === 'close' ? [await fetch(base + '/json/version').then(r => r.json())]
  : await fetch(base + '/json/list').then(r => r.json())
const page = targets.find((target: { type: string }) => mode === 'close' || target.type === 'page')
if (!page?.webSocketDebuggerUrl.startsWith('ws://127.0.0.1:')) throw new Error('No loopback CDP page')
const socket = new WebSocket(page.webSocketDebuggerUrl)
await new Promise<void>((resolve, reject) => {
  socket.onopen = () => resolve()
  socket.onerror = reject
})
let nextId = 0
function record(value: unknown) {
  appendFileSync(output, JSON.stringify(value) + '\n')
}
async function send(method: string, params = {}) {
  const id = ++nextId
  return await new Promise<any>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.removeEventListener('message', receive)
      reject(new Error('CDP timeout: ' + method))
    }, 20_000)
    function receive(event: MessageEvent) {
      const reply = JSON.parse(String(event.data))
      if (reply.id !== id) return
      clearTimeout(timer)
      socket.removeEventListener('message', receive)
      if (reply.error) reject(new Error(JSON.stringify(reply.error)))
      else resolve(reply.result)
    }
    socket.addEventListener('message', receive)
    socket.send(JSON.stringify({ id, method, params }))
  })
}
async function evaluate(expression: string) {
  const response = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (response.exceptionDetails) throw new Error(JSON.stringify(response.exceptionDetails))
  return response.result.value
}
const attachedAt = Date.now()
socket.addEventListener('message', event => {
  const message = JSON.parse(String(event.data))
  const value = message.method === 'Runtime.consoleAPICalled' && message.params.args[0]?.value
  if (typeof value !== 'string' || message.params.timestamp < attachedAt) return
  if (value.startsWith('BENCH ')) record(JSON.parse(value.slice(6)))
  if (/^\[(StaleRecovery|App)\].*(stuck in processing|Stale reconnect)/.test(value)) {
    record({ stage: 'renderer-recovery', at: message.params.timestamp, message: value })
  }
})
const source = `(() => {
  if (window.bench) return
  const now = () => performance.timeOrigin + performance.now()
  const rows = []
  window.bench = { rows, mark: (stage) => rows.push({ stage, at: now() }) }
  const parse = JSON.parse
  JSON.parse = function (raw, ...rest) {
    const at = now()
    const value = parse.call(this, raw, ...rest)
    if (value?.type === 'response' && /^(sessions:getMessages|file:read)/.test(value.channel))
      rows.push({ stage: 'json-parse', at, parseMs: now() - at, id: value.id, channel: value.channel, bytes: typeof raw === 'string' ? raw.length : undefined })
    return value
  }
  const originalSend = WebSocket.prototype.send
  WebSocket.prototype.send = function (raw) {
    if (typeof raw === 'string' && raw.length < 4096) {
      try {
        const value = parse(raw)
        if (value.type === 'request' && /^(sessions:getMessages|file:read)/.test(value.channel))
          rows.push({ stage: 'socket-request', at: now(), id: value.id, channel: value.channel })
      } catch {}
    }
    return originalSend.call(this, raw)
  }
  let observed = new WeakMap()
  function scan() {
    if (!window.bench.active) return
    if (!window.bench.content && document.body.innerText.includes('Here is the render.')) {
      window.bench.content = true
      window.bench.mark('transcript-dom')
      requestAnimationFrame(() => requestAnimationFrame(() => window.bench.mark('transcript-frame-proxy')))
    }
    for (const img of document.images) {
      if (!/^(image-.*fixture-big\\.png|pasted-image-\\d+\\.png)$/.test(img.alt) || !img.src.startsWith('data:')) continue
      if (observed.get(img) === img.src) continue
      observed.set(img, img.src)
      const rect = img.getBoundingClientRect()
      const viewport = rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight
        && rect.right > 0 && rect.left < innerWidth
      const at = now()
      const sample = { alt: img.alt, viewport, at }
      rows.push({ stage: 'image-dom', ...sample })
      img.decode().then(() => {
        rows.push({ stage: 'image-decode', ...sample, at: now(), decodeMs: now() - at,
          width: img.naturalWidth, height: img.naturalHeight })
        requestAnimationFrame(() => requestAnimationFrame(() => {
          rows.push({ stage: 'image-frame-proxy', ...sample, at: now() })
        }))
      }, () => rows.push({ stage: 'image-decode-rejected', ...sample, at: now() }))
    }
  }
  new MutationObserver(scan).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] })
  window.bench.reset = () => { observed = new WeakMap(); window.bench.content = false; rows.length = 0; window.bench.active = true }
})()`
try {
  if (mode === 'close') {
    await send('Browser.close').catch(() => {})
    process.exit(0)
  }
  await send('Page.enable')
  await send('Runtime.enable')
  if (mode === 'arm') await send('Page.addScriptToEvaluateOnNewDocument', { source })
  await evaluate(source)
  if (mode === 'inspect' || mode === 'arm') {
    console.log(await evaluate(`({ url: location.href, text: document.body.innerText.slice(0, 1800),
      controls: [...document.querySelectorAll('button, input, a')].slice(0, 110).map(e => [e.tagName, e.getAttribute('aria-label'), e.title, e.textContent.trim().slice(0,100), e.getAttribute('type')]), images: [...document.images].map(e => [e.alt, e.naturalWidth]) })`))
  } else if (mode === 'login') {
    const url = await evaluate('location.origin')
    if (!url.startsWith('http://127.0.0.1:')) throw new Error('Expected a synthetic loopback origin')
    const login = await fetch(url + '/api/auth', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'synthetic-private-media-benchmark-token' }),
    })
    const cookie = login.headers.get('set-cookie')?.split(';')[0]
    if (!login.ok || !cookie) throw new Error('Fixture login failed')
    const [name, ...value] = cookie.split('=')
    await send('Network.setCookie', { url, name, value: value.join('='), httpOnly: true })
    await send('Page.addScriptToEvaluateOnNewDocument', { source })
    await send('Page.navigate', { url: url + '/?workspace=bench-ws-0001' })
  } else if (mode === 'capture') {
    for (const row of await evaluate('window.bench.rows')) record(row)
  } else if (mode === 'eval') {
    console.log(await evaluate(Bun.argv[5]!))
  } else if (mode === 'watch') {
    await Bun.sleep(Number(Bun.argv[5] ?? 30) * 1000)
  } else if (mode === 'reconnect') {
    record({ stage: 'reconnect-requested', at: Date.now() })
    await evaluate('window.electronAPI.reconnectTransport()')
    await Bun.sleep(6000)
  } else if (mode === 'unlock') {
    await evaluate(`(() => {
      window.bench.reset()
      const pin = document.querySelector('input[aria-label*="PIN"]')
      if (!pin) throw Error('Open the Private PIN dialog first')
      window.bench.mark('pin-input')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(pin, '123456')
      pin.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await Bun.sleep(4500)
    const rows = await evaluate('window.bench.rows')
    for (const row of rows) record(row)
    if (!rows.some((row: { stage: string; alt?: string }) => row.stage === 'image-frame-proxy' && row.alt?.endsWith('fixture-big.png'))) {
      throw new Error('Generated image did not present')
    }
  } else if (mode === 'measure') {
    const title = Bun.argv[5] ?? 'Bench images'
    await evaluate(`(() => {
      const row = [...document.querySelectorAll('span, div, button, a')].find(e => e.children.length === 0 && e.textContent.trim() === ${JSON.stringify(title)})
      if (!row) throw Error('Session row unavailable')
      window.bench.reset()
      window.bench.mark('session-open-click')
      row.click()
    })()`)
    await Bun.sleep(3000)
    const rows = await evaluate('window.bench.rows')
    for (const row of rows) record(row)
    if (!rows.some((row: { stage: string }) => row.stage === 'transcript-frame-proxy')) throw new Error('Transcript did not present')
    if (!rows.some((row: { stage: string; alt?: string }) => row.stage === 'image-frame-proxy' && row.alt?.endsWith('fixture-big.png'))) throw new Error('Generated image did not present')
  } else throw new Error('Unknown mode: ' + mode)
} finally {
  socket.close()
}
