// Opt-in real-renderer regression; the server and workspace are synthetic.
const { webkit } = require(process.env.PLAYWRIGHT_MODULE || 'playwright')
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
  await exited
}
async function waitForServer(origin) {
  for (let i = 0; i < 90; i++) {
    if (server.exitCode !== null) throw Error('Fixture server exited before becoming ready')
    try { if ((await fetch(origin + '/login')).ok) return } catch {}
    await delay(500)
  }
  throw Error('Fixture server did not become ready')
}
async function exerciseMenu(page) {
  await page.setViewportSize({ width: 1100, height: 900 })
  const menu = page.getByRole('button', { name: 'Muskeg Hub menu' })
  for (let i = 0; i < 2; i++) {
    await menu.tap()
    await page.getByRole('menuitem').first().waitFor()
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => document.querySelectorAll('[role=menuitem]').length === 0)
  }
  await page.setViewportSize({ width: 820, height: 1180 })
}
async function main() {
  env.CRAFT_RPC_PORT = String(await freePort())
  const origin = `http://127.0.0.1:${env.CRAFT_RPC_PORT}`
  const seed = spawnSync('bun', ['scripts/bench/issue-189/seed.ts'], { cwd: repo, env, stdio: 'inherit' })
  if (seed.status !== 0) throw Error('Fixture seed failed')
  startServer()
  await waitForServer(origin)
  const browser = await webkit.launch()
  try {
    const context = await browser.newContext({ viewport: { width: 820, height: 1180 }, hasTouch: true })
    const page = await context.newPage()
    await page.addInitScript(() => {
      const NativeWebSocket = window.WebSocket
      window.qaHandshakes = 0
      window.qaTrustedTouch = false
      window.WebSocket = class extends NativeWebSocket {
        constructor(...args) {
          super(...args)
          this.addEventListener('message', event => {
            try { if (JSON.parse(event.data).type === 'handshake_ack') window.qaHandshakes++ } catch {}
          })
        }
      }
      document.addEventListener('pointerdown', event => {
        if (event.isTrusted && event.pointerType === 'touch') window.qaTrustedTouch = true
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
    if (await later.isVisible()) await later.tap()
    try { await page.getByText('Atlas', { exact: true }).first().tap({ timeout: 30000 }) } catch (error) { console.error('Page text:', (await page.locator('body').innerText()).slice(0, 3000)); throw error }
    await page.getByText('Synthetic response 79').first().waitFor({ timeout: 30000 })
    await page.waitForFunction(() => window.qaHandshakes >= 1)
    const composer = page.locator('[aria-label=Message]')
    await composer.tap()
    await page.keyboard.insertText('webkit before restart')
    await page.waitForFunction(() => document.querySelector('[aria-label=Message]')?.innerText.toLowerCase().includes('webkit before restart'))
    await page.keyboard.press('Control+A')
    await page.keyboard.press('Backspace')
    await exerciseMenu(page)
    const details = page.getByRole('button', { name: 'Project details' })
    await details.tap()
    await page.getByRole('dialog').waitFor()
    if (!await page.evaluate(() => window.qaTrustedTouch)) throw Error('No trusted touch pointer event')
    const priorHandshakes = await page.evaluate(() => { window.qaMarker = 12345; return window.qaHandshakes })
    await stopServer()
    startServer()
    await waitForServer(origin)
    await page.waitForFunction(previous => window.qaHandshakes > previous, priorHandshakes, { timeout: 30000 })
    if (await page.evaluate(() => window.qaMarker) !== 12345) throw Error('Document was replaced')
    await page.getByRole('dialog').waitFor()
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => document.querySelectorAll('[role=dialog]').length === 0)
    await details.tap()
    await page.getByRole('dialog').waitFor()
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => document.querySelectorAll('[role=dialog]').length === 0)
    await exerciseMenu(page)
    await composer.tap()
    await page.keyboard.insertText('webkit after restart')
    try { await page.waitForFunction(() => document.querySelector('[aria-label=Message]')?.innerText.toLowerCase().includes('webkit after restart'), null, { timeout: 5000 }) } catch (error) { console.error(await page.evaluate(() => ({ composer: document.querySelector('[aria-label=Message]')?.outerHTML, active: document.activeElement?.outerHTML.slice(0, 1000) }))); throw error }
    console.log('PASS: trusted touch, handshake recovery in same document, dialog/menu lifecycle, composer input')
    console.log(`Fixture retained at ${base}`)
  } finally {
    await browser.close()
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 }).finally(stopServer)
