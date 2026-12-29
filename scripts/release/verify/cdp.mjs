#!/usr/bin/env node
// Release-path verification helper (docs/releasing.md, "Release path verification").
//
// Drives an INSTALLED, packaged Muskeg Hub through the Chrome DevTools Protocol on 127.0.0.1, the
// same way a user would through the UI: every call goes through the renderer's window.electronAPI.
// Start the app with --remote-debugging-port=<port> on a throwaway profile (CI runner, or a test
// user account). Never point it at a profile with real data: `seed` writes test data.
//
// Usage: node cdp.mjs <port> <command> [args]
//   wait-ready <seconds>              wait until the main window exposes window.electronAPI
//   version                           print the running app version
//   codex-runtime <ready|unavailable> validate the installed runtime with a signed-out profile
//   codex-mac-refusal <workspace>      verify packaged macOS refusal with synthetic turns
//   update-info                       print getUpdateInfo() as JSON
//   assert-mac-update-gate            verify platform refusal before and after an explicit check
//   wait-update-ready <ver> <seconds> wait until the update to <ver> is downloaded (state "ready")
//   install-update                    "Restart to update" (installUpdate -> quitAndInstall)
//   seed <out.json>                   create settings, a workspace, a session and markers; record them
//   assert-seed <seed.json>           verify everything `seed` recorded is still there
//   whats-new <ver> <out.png> <expect|any> [release-body.md]
//                                     What's New is keyed to <ver>, its first note is <ver>'s (and
//                                     matches the GitHub release body if given), the unseen dot is
//                                     shown (expect) and the dialog renders it; saves a screenshot
//   eval <expression>                 print the JSON value of a renderer expression (debugging)
//
// Exit codes: 0 = pass, 1 = assertion failed, 2 = usage/connection error.
// Needs Node >= 22 (global WebSocket). No dependencies; reads nothing from the network but 127.0.0.1.

import { writeFileSync, readFileSync } from 'node:fs'
import { parseCdpReply } from './cdp-reply.mjs'
import { macChatTranscript, macChatTurn } from './mac-chat-loopback.mjs'

const [, , portArg, cmd, ...args] = process.argv
const port = Number(portArg)
if (!Number.isInteger(port) || port < 1024 || port > 65535 || !cmd) {
  console.error('usage: node cdp.mjs <port> <command> [args]')
  process.exit(2)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Hard ceiling per invocation: a socket to an app that is quitting can stay half-open, and the caller
// must never hang on this helper. Long waits (wait-ready, wait-update-ready) get their own budget.
const budgetSec = Math.max(60, ['wait-ready', 'wait-update-ready'].includes(cmd) ? (Number(args.at(-1)) || 120) + 60 : 0, cmd === 'whats-new' ? 120 : 0)
setTimeout(() => {
  console.error(`error: cdp.mjs ${cmd} exceeded ${budgetSec}s; giving up`)
  process.exit(2)
}, budgetSec * 1000).unref()

const results = []
function check(id, ok, detail) {
  results.push({ id, ok: !!ok, detail })
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${id} - ${detail}`)
}

async function pageTarget() {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) })
  const targets = await res.json()
  // The main window loads the bundled renderer (file://.../renderer/index.html). Skip devtools and
  // browser-pane pages (http/https), which have no electronAPI.
  return targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl && t.url.startsWith('file:') && t.url.includes('index.html'))
    ?? targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl && !t.url.startsWith('devtools:'))
}

class Cdp {
  constructor(ws) {
    this.ws = ws
    this.id = 0
    this.pending = new Map()
    ws.addEventListener('message', (ev) => {
      const msg = parseCdpReply(ev.data)
      if (!msg) return
      const resolve = this.pending.get(msg.id)
      if (typeof resolve !== 'function') return
      this.pending.delete(msg.id)
      resolve(msg)
    })
    ws.addEventListener('close', () => {
      for (const resolve of this.pending.values()) resolve({ error: { message: 'socket closed' } })
      this.pending.clear()
    })
  }
  static async connect() {
    const t = await pageTarget()
    if (!t) throw new Error('no page target')
    const ws = new WebSocket(t.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { try { ws.close() } catch { /* ignore */ } reject(new Error('websocket open timeout')) }, 5000)
      ws.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('websocket error')) }, { once: true })
    })
    return new Cdp(ws)
  }
  send(method, params = {}, timeoutMs = 60000) {
    const id = ++this.id
    this.ws.send(JSON.stringify({ id, method, params }))
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        resolve({ error: { message: `timeout after ${timeoutMs} ms` } })
      }, timeoutMs)
      this.pending.set(id, (msg) => {
        clearTimeout(timer)
        resolve(msg)
      })
    })
  }
  /** Evaluate an async expression in the renderer; returns its JSON-serialisable value or throws. */
  async eval(expression, timeoutMs = 60000) {
    const msg = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeoutMs)
    if (msg.error) throw new Error(`CDP: ${msg.error.message}`)
    const r = msg.result
    if (r.exceptionDetails) throw new Error(`renderer: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`)
    return r.result.value
  }
  async callFunction(fn, args, timeoutMs = 60000) {
    // Runtime.evaluate uses the default renderer context, where the preload
    // exposes window.electronAPI. Bind the call to that same global object.
    const root = await this.send('Runtime.evaluate', { expression: 'globalThis' }, 5000)
    const objectId = root.result?.result?.objectId
    if (!objectId || root.error || root.result?.exceptionDetails) throw new Error("CDP: renderer global object unavailable")
    const msg = await this.send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: fn.toString(),
      arguments: args.map(value => ({ value })),
      awaitPromise: true,
      returnByValue: true,
    }, timeoutMs)
    if (msg.error) throw new Error(`CDP: ${msg.error.message}`)
    const r = msg.result
    if (r.exceptionDetails) throw new Error(`renderer: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`)
    return r.result.value
  }
  close() {
    try { this.ws.close() } catch { /* ignore */ }
  }
}

async function waitReady(seconds) {
  const deadline = Date.now() + seconds * 1000
  let last = ''
  while (Date.now() < deadline) {
    try {
      const c = await Cdp.connect()
      try {
        const ok = await c.eval(`(async () => typeof window.electronAPI?.getWorkspaces === 'function' && document.readyState === 'complete')()`, 10000)
        if (ok) return c
      } catch (e) { last = e.message }
      c.close()
    } catch (e) { last = e.message }
    await sleep(2000)
  }
  throw new Error(`app not ready after ${seconds}s (${last})`)
}

/** First run shows the connection onboarding; "Setup later" opens the main window like a user would. */
async function skipOnboarding(c) {
  const r = await c.eval(`(() => { const el = [...document.querySelectorAll('button, a')].find(e => /^setup later$/i.test(e.textContent.trim())); if (!el) return false; el.click(); return true })()`)
  if (r) { console.log('onboarding: clicked "Setup later"'); await sleep(3000) }
}

const api = (body) => `(async () => { const a = window.electronAPI; ${body} })()`

async function updateInfo(c) {
  return c.eval(api(`const i = await a.getUpdateInfo(); return { current: i.currentVersion, latest: i.latestVersion, available: i.available, state: i.downloadState, supported: i.updatesSupported, reason: i.unsupportedReason ?? null }`))
}

// ---- seed / assert -------------------------------------------------------------------------------
// Values chosen to differ from the defaults, so "survived" can't be confused with "reset to default".
const SETTINGS = [
  { get: 'getNotificationsEnabled', set: 'setNotificationsEnabled', value: false },
  { get: 'getKeepAwakeWhileRunning', set: 'setKeepAwakeWhileRunning', value: true },
  { get: 'getColorTheme', set: 'setColorTheme', value: 'dracula', optional: true },
]

async function seed(c, outFile, home) {
  await skipOnboarding(c)
  const marker = `verify-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const out = { marker, createdBy: await c.eval(api(`return (await a.getUpdateInfo()).currentVersion`)), settings: {} }

  for (const s of SETTINGS) {
    const exists = await c.eval(api(`return typeof a.${s.get} === 'function' && typeof a.${s.set} === 'function'`))
    if (!exists) { check(`seed setting ${s.set}`, s.optional, 'API not present in this version'); continue }
    try {
      await c.eval(api(`await a.${s.set}(${JSON.stringify(s.value)}); return true`))
      const now = await c.eval(api(`return await a.${s.get}()`))
      check(`seed setting ${s.set}`, now === s.value || s.optional, `now ${JSON.stringify(now)}`)
      if (now === s.value) out.settings[s.get] = s.value
    } catch (e) {
      check(`seed setting ${s.set}`, s.optional, `error: ${e.message}`)
    }
  }

  // A second workspace next to the default one, plus a named session with notes in it.
  const sep = process.platform === 'win32' ? '\\' : '/'
  const wsFolder = [home, '.craft-agent', 'workspaces', marker].join(sep)
  const ws = await c.eval(api(`const w = await a.createWorkspace(${JSON.stringify(wsFolder)}, ${JSON.stringify(`Verify ${marker}`)}); return { id: w.id, name: w.name, rootPath: w.rootPath ?? null }`))
  check('seed workspace', ws?.id, JSON.stringify(ws))
  const session = await c.eval(api(`const s = await a.createSession(${JSON.stringify(ws.id)}, { name: ${JSON.stringify(`Session ${marker}`)} }); return { id: s.id, name: s.name ?? null, workspaceId: s.workspaceId }`))
  check('seed session', session?.id, JSON.stringify(session))
  await c.eval(api(`await a.setSessionNotes(${JSON.stringify(session.id)}, ${JSON.stringify(`notes ${marker}`)}); return true`))
  const notes = await c.eval(api(`return await a.getSessionNotes(${JSON.stringify(session.id)})`))
  check('seed session notes', notes === `notes ${marker}`, JSON.stringify(notes))

  // Renderer profile (localStorage lives in the Chromium profile under userData).
  await c.eval(api(`localStorage.setItem('release-verify-marker', ${JSON.stringify(marker)}); return true`))

  const workspaces = await c.eval(api(`return (await a.getWorkspaces()).map(w => ({ id: w.id, name: w.name }))`))
  Object.assign(out, { workspace: ws, session, workspaces })
  writeFileSync(outFile, JSON.stringify(out, null, 2))
  console.log(`seed written to ${outFile}`)
}

async function assertSeed(c, seedFile) {
  const s = JSON.parse(readFileSync(seedFile, 'utf8'))
  const version = await c.eval(api(`return (await a.getUpdateInfo()).currentVersion`))
  console.log(`checking seed from ${s.createdBy} on ${version}`)
  for (const [getter, value] of Object.entries(s.settings)) {
    const now = await c.eval(api(`return await a.${getter}()`))
    check(`setting ${getter}`, now === value, `want ${JSON.stringify(value)}, have ${JSON.stringify(now)}`)
  }
  const workspaces = await c.eval(api(`return (await a.getWorkspaces()).map(w => ({ id: w.id, name: w.name }))`))
  for (const w of s.workspaces) {
    const found = workspaces.find((x) => x.id === w.id)
    check(`workspace ${w.name}`, found && found.name === w.name, found ? `id ${found.id}` : `missing; have ${JSON.stringify(workspaces)}`)
  }
  const sess = await c.eval(api(`const m = await a.getSessionMetadata(${JSON.stringify(s.session.id)}); return m ? { id: m.id, name: m.name ?? null, workspaceId: m.workspaceId } : null`))
  check('session metadata', sess && sess.name === s.session.name && sess.workspaceId === s.session.workspaceId, JSON.stringify(sess))
  const notes = await c.eval(api(`return await a.getSessionNotes(${JSON.stringify(s.session.id)})`))
  check('session notes', notes === `notes ${s.marker}`, JSON.stringify(notes))
  const ls = await c.eval(api(`return localStorage.getItem('release-verify-marker')`))
  check('renderer localStorage', ls === s.marker, JSON.stringify(ls))
}

// ---- What's New ----------------------------------------------------------------------------------
async function whatsNew(c, version, png, unseenMode, notesFile) {
  const keyed = await c.eval(api(`return await a.getLatestReleaseVersion()`))
  check("What's New keyed to running version", keyed === version, `getLatestReleaseVersion() = ${JSON.stringify(keyed)}, want ${version}`)
  const content = await c.eval(api(`return await a.getReleaseNotes()`))
  const firstHeading = (content.match(/^#{1,3}\s+.*$/m) ?? [''])[0]
  check("What's New first note is the running version's", firstHeading.includes(version), `first heading: ${JSON.stringify(firstHeading)}`)
  if (notesFile) {
    // The bundled X.Y.Z.md is also the GitHub release body (docs/releasing.md section 2): the first
    // prose line of the release body must be what the app shows first.
    const body = readFileSync(notesFile, 'utf8').replace(/\r\n/g, '\n')
    const firstLine = body.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#')) ?? ''
    const firstNote = content.split(/^#{1,3}\s+v?\d+\.\d+\.\d+.*$/m)[1] ?? ''
    check("What's New text == GitHub release body", firstLine.length > 0 && firstNote.includes(firstLine), `release body starts ${JSON.stringify(firstLine.slice(0, 100))}`)
  }
  // renderer/lib/local-storage.ts: key 'craft-' + name, JSON-encoded value
  const lastSeenRaw = await c.eval(api(`return localStorage.getItem('craft-whats-new-last-seen-version')`))
  let lastSeen = lastSeenRaw
  try { lastSeen = JSON.parse(lastSeenRaw) } catch { /* keep raw */ }
  if (unseenMode === 'expect') {
    check("What's New unseen (dot shown)", lastSeen !== version, `last seen ${JSON.stringify(lastSeen)}, running ${version}`)
  }
  // Open the dialog through the sidebar like a user, then screenshot it.
  await skipOnboarding(c)
  const clicked = await c.eval(api(`
    const items = [...document.querySelectorAll('button, a, [role="button"], [role="menuitem"]')]
    const el = items.find(e => /^what['’]s new$/i.test(e.textContent?.trim() ?? '') && e.getBoundingClientRect().width > 0)
    if (!el) return false
    el.click(); return true`))
  await sleep(2500)
  const dialog = await c.eval(api(`
    const d = document.querySelector('[role="dialog"]')
    return d ? d.innerText.slice(0, 400) : null`))
  check("What's New dialog renders the running version's note", clicked && dialog && dialog.includes(version), `clicked=${clicked} dialog=${JSON.stringify(dialog?.slice(0, 160))}`)
  const shot = await c.send('Page.captureScreenshot', { format: 'png' })
  if (shot.result?.data) {
    writeFileSync(png, Buffer.from(shot.result.data, 'base64'))
    console.log(`screenshot: ${png}`)
  }
}

// ---- main ----------------------------------------------------------------------------------------
async function main() {
  if (cmd === 'wait-ready') {
    const c = await waitReady(Number(args[0] ?? 120))
    console.log('ready')
    c.close()
    return
  }
  const c = await waitReady(30)
  try {
    switch (cmd) {
      case 'version':
        console.log(await c.eval(api(`return (await a.getUpdateInfo()).currentVersion`)))
        break
      case 'codex-runtime': {
        const expected = {
          ready: 'Not signed in to ChatGPT. Sign in again to use Codex.',
          unavailable: 'The Codex runtime is not available on this server.',
        }[args[0]]
        if (!expected) throw new Error('usage: codex-runtime <ready|unavailable>')
        const status = await c.eval(api(`
          await a.deferSetup()
          const slug = 'chatgpt-codex-native'
          const saved = await a.saveLlmConnection({
            slug, name: 'Codex runtime smoke test', providerType: 'codex', authType: 'none',
            models: ['codex/auto'], defaultModel: 'codex/auto', createdAt: Date.now(),
          })
          if (!saved.success) throw new Error(saved.error)
          return await a.testLlmConnection(slug)
        `))
        check('installed Native Codex account read', status.success === false && status.error === expected, JSON.stringify(status))
        break
      }
      case 'codex-mac-refusal': {
        if (args.length !== 1) throw new Error('usage: codex-mac-refusal <workspace>')
        const workspaceId = await c.eval(api(`
          const workspace = await a.createWorkspace(${JSON.stringify(args[0])}, 'Isolated Codex smoke')
          await a.switchWorkspace(workspace.id)
          return workspace.id
        `))
        for (const mode of ['safe', 'ask', 'guarded', 'allow-all']) {
          const refused = await c.eval(api(`
            const session = await a.createSession(${JSON.stringify(workspaceId)}, {
              name: 'Synthetic Codex refusal', workingDirectory: 'none',
              llmConnection: 'chatgpt-codex-native', model: 'codex/auto',
              permissionMode: ${JSON.stringify(mode)},
            })
            const expected = 'Native Codex execution is unavailable on macOS while Private session isolation is being verified.'
            let timer, unsubscribe
            const observed = new Promise(resolve => {
              timer = setTimeout(() => resolve(false), 8000)
              unsubscribe = a.onSessionEvent(event => {
                if (event.sessionId !== session.id) return
                if (event.type === 'error') resolve(event.error === expected)
                if (event.type === 'typed_error') resolve(event.error.message === expected)
                if (['complete', 'tool_start', 'text_delta', 'text_complete'].includes(event.type)) resolve(false)
              })
            })
            try {
              const sent = a.sendMessage(session.id, 'Synthetic refusal fixture. Reply with a greeting.')
              const rejected = new Promise(resolve => {
                sent.catch(error => resolve(error?.message === expected))
              })
              return await Promise.race([observed, rejected])
            } finally {
              clearTimeout(timer)
              unsubscribe?.()
            }
          `))
          check('installed macOS Native Codex refusal', refused === true, mode)
        }
        break
      }
      case 'assert-mac-update-gate': {
        const before = await c.eval(api('return await a.getUpdateInfo()'))
        if (before?.updatesSupported !== false || before?.unsupportedReason !== 'platform') {
          throw new Error(`Refusing update check: unexpected platform gate ${JSON.stringify(before)}`)
        }
        const after = await c.eval(api('return await a.checkForUpdates()'))
        for (const [label, info] of [['initial', before], ['explicit check', after]]) {
          check('macOS update gate ' + label, info?.updatesSupported === false && info?.unsupportedReason === 'platform' && info?.available === false && info?.downloadState === 'idle' && info?.checking === false && info?.latestVersion == null && info?.lastCheckedAt == null, JSON.stringify(info))
        }
        break
      }
      case 'update-info':
        console.log(JSON.stringify(await updateInfo(c)))
        break
      case 'wait-update-ready': {
        const [want, secs] = [args[0], Number(args[1] ?? 420)]
        const deadline = Date.now() + secs * 1000
        let info
        while (Date.now() < deadline) {
          info = await updateInfo(c)
          if (info.state === 'ready' && info.latest === want) break
          await sleep(3000)
        }
        check('update downloaded', info?.state === 'ready' && info?.latest === want && info?.supported, JSON.stringify(info))
        break
      }
      case 'install-update': {
        // installUpdate quits the app, so the reply may never arrive: a closed socket is expected.
        const r = await c.send('Runtime.evaluate', { expression: 'window.electronAPI.installUpdate().then(() => "resolved")', awaitPromise: true, returnByValue: true }, 15000)
        console.log(`installUpdate: ${JSON.stringify(r.result?.result?.value ?? r.error?.message ?? null)}`)
        break
      }
      case 'seed':
        await seed(c, args[0], args[1] ?? process.env.HOME ?? process.env.USERPROFILE)
        break
      case 'assert-seed':
        await assertSeed(c, args[0])
        break
      case 'whats-new':
        await whatsNew(c, args[0], args[1], args[2] ?? 'any', args[3])
        break
      case "mac-chat-turn":
        if (args.length !== 3) throw new Error("mac-chat-turn requires workspace, endpoint and prompt")
        console.log(JSON.stringify(await c.callFunction(macChatTurn, args)))
        break
      case "mac-chat-transcript":
        if (args.length !== 2) throw new Error("mac-chat-transcript requires workspace and session IDs")
        console.log(JSON.stringify(await c.callFunction(macChatTranscript, args)))
        break
      case 'eval':
        console.log(JSON.stringify(await c.eval(api(`return (${args[0]})`)), null, 2))
        break
      default:
        console.error(`unknown command ${cmd}`)
        process.exitCode = 2
    }
  } finally {
    c.close()
  }
  if (results.some((r) => !r.ok)) process.exitCode = 1
}

// Exit explicitly: a WebSocket whose peer is quitting (install-update) can keep the event loop alive.
main().then(
  () => process.exit(process.exitCode ?? 0),
  (e) => {
    console.error(`error: ${e.message}`)
    process.exit(2)
  },
)
