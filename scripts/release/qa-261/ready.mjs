// Connect only to the disposable app's loopback renderer.
import { setTimeout as delay } from 'node:timers/promises'

const [port, check] = process.argv.slice(2)
const origin = `http://127.0.0.1:${port}`
const ready = 'document.readyState === "complete" && typeof window.electronAPI?.getWorkspaces === "function"'
const signedOut = `(async () => {
  const api = window.electronAPI
  if ((await api.getUpdateInfo())?.updatesSupported !== false) return false
  await api.deferSetup()
  const slug = 'chatgpt-codex-native'
  const saved = await api.saveLlmConnection({
    slug, name: 'Synthetic Codex QA', providerType: 'codex', authType: 'none',
    models: ['codex/auto'], defaultModel: 'codex/auto', createdAt: Date.now(),
  })
  if (!saved.success) return false
  const status = await api.testLlmConnection(slug)
  return status.success === false && status.error === 'Not signed in to ChatGPT. Sign in again to use Codex.'
})()`

async function evaluate(expression) {
  const response = await fetch(`${origin}/json/list`, { signal: AbortSignal.timeout(3000) })
  const targets = await response.json()
  const page = targets.find(target => target.type === 'page' && target.url?.startsWith('file:') &&
    new URL(target.url).pathname.endsWith('/renderer/index.html'))
  if (!page) return false
  const socketUrl = new URL(page.webSocketDebuggerUrl)
  if (socketUrl.origin !== `ws://127.0.0.1:${port}`) return false
  const socket = new WebSocket(socketUrl)
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Renderer response timed out')), 15000)
      socket.addEventListener('open', () => {
        socket.send(JSON.stringify({
          id: 1, method: 'Runtime.evaluate',
          params: { expression, awaitPromise: true, returnByValue: true },
        }))
      }, { once: true })
      socket.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new Error('Renderer connection failed'))
      }, { once: true })
      socket.addEventListener('message', event => {
        const reply = JSON.parse(event.data)
        if (reply.id !== 1) return
        clearTimeout(timer)
        resolve(reply.result?.result?.value === true && !reply.result?.exceptionDetails)
      })
    })
  } finally {
    socket.close()
  }
}

if (check === 'account') {
  process.exitCode = (await evaluate(signedOut)) ? 0 : 1
} else {
  const deadline = Date.now() + 90_000
  let available = false
  while (!available && Date.now() < deadline) {
    available = await evaluate(ready).catch(() => false)
    if (!available) await delay(500)
  }
  process.exitCode = available ? 0 : 1
}
