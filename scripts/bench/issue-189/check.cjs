// Opt-in real-renderer regression; the server and workspace are synthetic.
const playwright = require(process.env.PLAYWRIGHT_MODULE || 'playwright')
const engine = process.env.ISSUE_189_ENGINE || 'webkit'
if (!['webkit', 'chromium'].includes(engine)) throw Error('ISSUE_189_ENGINE must be webkit or chromium')
const touch = engine === 'webkit'
const { spawn, spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const net = require('node:net')

const repo = path.resolve(__dirname, '../../..')
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-189-'))
fs.mkdirSync(path.join(base, 'tmp'))
const env = {
  PATH: process.env.PATH, HOME: base, TMPDIR: path.join(base, 'tmp'),
  CRAFT_CONFIG_DIR: path.join(base, 'config'), CRAFT_SERVER_TOKEN: 'synthetic-qa-pass',
  CRAFT_WEBUI_PASSWORD: 'synthetic-qa-pass', CRAFT_RPC_HOST: '127.0.0.1',
  CRAFT_WEBUI_DIR: path.join(repo, 'apps/webui/dist'),
}
let server
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
async function freePort() {
  const probe = net.createServer()
  await new Promise((resolve, reject) => probe.once('error', reject).listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  return port
}
function startServer() {
  server = spawn('bun', ['packages/server/src/index.ts'], { cwd: repo, env, stdio: 'ignore' })
}
async function stopServer() {
  if (!server || server.exitCode !== null || server.signalCode !== null) return
  const exited = new Promise(resolve => server.once('exit', resolve))
  server.kill('SIGTERM')
  const killTimer = setTimeout(() => server.kill('SIGKILL'), 10000)
  try { await exited } finally { clearTimeout(killTimer) }
}
async function waitForServer(origin) {
  for (let i = 0; i < 90; i++) {
    if (server.exitCode !== null) throw Error('Fixture server exited before becoming ready')
    try { if ((await fetch(origin + '/login', { signal: AbortSignal.timeout(1000) })).ok) return } catch {}
    await delay(500)
  }
  throw Error('Fixture server did not become ready')
}
async function exerciseMenu(page, phase) {
  if (touch) await page.setViewportSize({ width: 1100, height: 900 })
  const menu = page.getByRole('button', { name: 'Muskeg Hub menu' })
  await activate(menu)
  await page.getByRole('menuitem').first().waitFor()
  await page.evaluate(() => { window.qaOutsideTouch = false; window.qaBackgroundPointer = false; window.qaBackgroundClick = false })
  if (await page.evaluate(() => getComputedStyle(document.body).pointerEvents) !== 'none') throw Error('Menu did not lock the background')
  if (touch) await page.touchscreen.tap(850, 450)
  else await page.mouse.click(850, 450)
  if (touch && !await page.evaluate(() => window.qaOutsideTouch)) throw Error('Outside touch was not trusted')
  if (await page.evaluate(() => window.qaBackgroundPointer)) throw Error('Outside interaction reached the background')
  await page.waitForFunction(() => document.querySelector('[aria-label="Muskeg Hub menu"]')?.getAttribute('aria-expanded') === 'false', null, { timeout: 3000 })
  await page.waitForFunction(() => getComputedStyle(document.body).pointerEvents !== 'none')
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Muskeg Hub menu')
  await delay(300)
  if (await page.evaluate(() => window.qaBackgroundClick)) throw Error('Outside interaction activated the background')
  const composer = page.locator('[data-tutorial=chat-input]')
  await activate(composer)
  const marker = ` menu recovery ${phase}`
  await page.keyboard.insertText(marker)
  await page.waitForFunction(text => document.querySelector('[data-tutorial=chat-input]')?.innerText.includes(text), marker)
  await exerciseScroll(page)
  for (let i = 0; i < 2; i++) {
    await activate(menu)
    await page.getByRole('menuitem').first().waitFor()
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => document.querySelectorAll('[role=menuitem]').length === 0)
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Muskeg Hub menu')
  }
  if (touch) await page.setViewportSize({ width: 820, height: 1180 })
}
const activate = locator => touch ? locator.tap() : locator.click()
async function exerciseScroll(page) {
  const viewport = page.locator('[data-focus-zone="chat"] [data-radix-scroll-area-viewport]').first()
  await viewport.waitFor()
  const box = await viewport.boundingBox()
  if (!box) throw Error('Transcript viewport is not visible')
  // Each check needs room to scroll, including after an earlier wheel test.
  await viewport.evaluate(el => { el.scrollTop = el.scrollHeight })
  const before = await viewport.evaluate(el => el.scrollTop)
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.wheel(0, -600)
  await page.waitForFunction(({ before }) => {
    const el = document.querySelector('[data-focus-zone="chat"] [data-radix-scroll-area-viewport]')
    return !!el && el.scrollTop < before - 20
  }, { before }, { timeout: 10000 })
}
async function main() {
  env.CRAFT_RPC_PORT = String(await freePort())
  const origin = `http://127.0.0.1:${env.CRAFT_RPC_PORT}`
  const seed = spawnSync('bun', ['scripts/bench/issue-189/seed.ts'], { cwd: repo, env, stdio: 'inherit', timeout: 30000 })
  if (seed.status !== 0) throw Error('Fixture seed failed')
  startServer()
  await waitForServer(origin)
  const browser = await playwright[engine].launch()
  try {
    const context = await browser.newContext({ viewport: touch ? { width: 820, height: 1180 } : { width: 1440, height: 900 }, hasTouch: touch })
    const page = await context.newPage()
    await page.addInitScript(() => {
      const NativeWebSocket = window.WebSocket
      window.qaHandshakes = 0
      window.qaCloses = 0
      window.qaTrustedTouch = false
      window.WebSocket = class extends NativeWebSocket {
        constructor(...args) {
          super(...args)
          this.addEventListener('close', () => window.qaCloses++)
          this.addEventListener('message', event => {
            try { if (JSON.parse(event.data).type === 'handshake_ack') window.qaHandshakes++ } catch {}
          })
        }
      }
      document.addEventListener('pointerdown', event => {
        if (event.isTrusted && event.clientX === 850 && event.clientY === 450 && event.target !== document.documentElement && !event.target.closest('[data-logo-menu-dismiss-layer]')) window.qaBackgroundPointer = true
        if (event.isTrusted && event.pointerType === 'touch') {
          window.qaTrustedTouch = true
          if (event.clientX === 850 && event.clientY === 450) window.qaOutsideTouch = true
        }
      }, true)
      document.addEventListener('click', event => {
        if (event.isTrusted && event.clientX === 850 && event.clientY === 450 && event.target !== document.documentElement && !event.target.closest('[data-logo-menu-dismiss-layer]')) window.qaBackgroundClick = true
      }, true)
      document.addEventListener('focusin', event => {
        if (event.target.closest('[data-focus-zone="chat"]')) window.qaChatActionFocus = true
      }, true)
    })
    await page.goto(origin + '/login')
    const authStatus = await page.evaluate(async () => (await fetch('/api/auth', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'synthetic-qa-pass' }),
    })).status)
    if (authStatus !== 200) throw Error(`Authentication failed: ${authStatus}`)
    await page.goto(origin + '/')
    const later = page.getByText('Setup later', { exact: true })
    await Promise.race([later.waitFor({ timeout: 30000 }), page.getByText('Atlas', { exact: true }).first().waitFor({ timeout: 30000 })])
    if (await later.isVisible()) await activate(later)
    await activate(page.getByText('Atlas', { exact: true }).first())
    await page.getByText('Synthetic response 239').first().waitFor({ timeout: 30000 })
    if (touch) await page.getByRole('button', { name: '3 need attention' }).waitFor({ timeout: 30000 })
    else await page.waitForFunction(() => document.querySelectorAll('button[aria-label*="Failed"]').length >= 3, null, { timeout: 30000 })
    await page.waitForFunction(() => window.qaHandshakes >= 1)
    const composer = page.locator('[data-tutorial=chat-input]')
    await exerciseScroll(page)
    await activate(composer)
    await page.keyboard.insertText('webkit before restart')
    await page.waitForFunction(() => document.querySelector('[data-tutorial=chat-input]')?.innerText.toLowerCase().includes('webkit before restart'))
    await exerciseMenu(page, 'before')
    if (!touch) await page.setViewportSize({ width: 820, height: 1180 })
    const details = page.getByRole('button', { name: 'Project details' })
    await activate(details)
    await page.getByRole('dialog').waitFor()
    if (touch && !await page.evaluate(() => window.qaTrustedTouch)) throw Error('No trusted touch pointer event')
    const previous = await page.evaluate(() => { window.qaMarker = 12345; return { handshakes: window.qaHandshakes, closes: window.qaCloses } })
    await stopServer()
    await page.waitForFunction(count => window.qaCloses > count, previous.closes, { timeout: 30000 })
    startServer()
    await waitForServer(origin)
    await page.waitForFunction(count => window.qaHandshakes > count, previous.handshakes, { timeout: 30000 })
    if (await page.evaluate(() => window.qaMarker) !== 12345) throw Error('Document was replaced')
    await page.getByRole('dialog').waitFor()
    await activate(page.getByRole('dialog').getByRole('button', { name: 'Close' }))
    await page.waitForFunction(() => document.querySelectorAll('[role=dialog]').length === 0)
    await activate(details)
    await page.getByRole('dialog').waitFor()
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => document.querySelectorAll('[role=dialog]').length === 0)
    if (!touch) await page.setViewportSize({ width: 1440, height: 900 })
    await exerciseMenu(page, 'after')
    await exerciseScroll(page)
    await activate(composer)
    await page.waitForFunction(() => document.querySelector('[data-tutorial=chat-input]')?.innerText.toLowerCase().includes('webkit before restart'))
    await page.keyboard.insertText(' after restart')
    await page.waitForFunction(() => document.querySelector('[data-tutorial=chat-input]')?.innerText.toLowerCase().includes('after restart'), null, { timeout: 5000 })
    if (touch) await page.setViewportSize({ width: 1100, height: 900 })
    const trigger = page.getByRole('button', { name: 'Muskeg Hub menu' })
    await trigger.focus()
    await page.keyboard.press('Enter')
    const edit = page.getByRole('menuitem', { name: 'Edit', exact: true })
    await edit.focus()
    await page.keyboard.press('ArrowRight')
    await page.getByRole('menuitem', { name: /Undo/ }).waitFor()
    await page.keyboard.press('Escape')
    await delay(200)
    if (await trigger.getAttribute('aria-expanded') === 'false') await activate(trigger)
    const newChat = page.getByRole('menuitem', { name: /New Chat/ })
    await newChat.waitFor()
    await page.evaluate(() => { window.qaChatActionFocus = false })
    await activate(newChat)
    await page.waitForFunction(() => document.querySelector('[aria-label="Muskeg Hub menu"]')?.getAttribute('aria-expanded') === 'false')
    // In an orchestration project New Chat focuses the existing chat.
    await page.waitForFunction(() => window.qaChatActionFocus, null, { timeout: 10000 })
    console.log(`PASS ${engine}: ${touch ? 'trusted touch taps, ' : ''}wheel scroll, same-document handshake recovery, dialog/menu lifecycle, draft editing`)
  } finally {
    await browser.close()
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 }).finally(stopServer)
