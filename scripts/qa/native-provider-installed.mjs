#!/usr/bin/env node
// Run only on a disposable OS account/runner. Never point this at a real profile.
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { createReceipt } from './native-receipt.mjs'

const env = process.env
const names = ['NATIVE_QA_APP_EXE', 'NATIVE_QA_PRODUCT_DIR', 'NATIVE_QA_EVIDENCE_DIR', 'NATIVE_QA_TOPOLOGY', 'NATIVE_QA_PRODUCT_SHA', 'NATIVE_QA_ARTIFACT_SHA256']
for (const name of names) if (!env[name]) throw new Error(`Missing ${name}`)
const expectedTopology = process.platform === 'win32' ? 'embedded-local-windows' : process.platform === 'darwin' ? 'embedded-local-macos' : null
if (!expectedTopology || env.NATIVE_QA_TOPOLOGY !== expectedTopology) throw new Error('Native Windows or macOS host and matching topology required')
for (const name of ['NATIVE_QA_APP_EXE', 'NATIVE_QA_PRODUCT_DIR', 'NATIVE_QA_EVIDENCE_DIR']) {
  if (!isAbsolute(env[name]) || !existsSync(env[name])) throw new Error(`${name} must be an existing absolute path`)
}
const receipt = createReceipt({ revision: env.NATIVE_QA_PRODUCT_SHA, artifactSha256: env.NATIVE_QA_ARTIFACT_SHA256, transport: 'local-workspace', environment: 'installed' })
const root = mkdtempSync(join(tmpdir(), 'native-provider-qa-'))
const configDir = join(root, 'config')
const workspaceDir = join(configDir, 'workspaces', 'native-fixture')
const profile = join(root, 'electron-profile')
const project = join(root, 'project')
for (const dir of [workspaceDir, profile, project]) mkdirSync(dir, { recursive: true })
const workspace = { id: 'native-fixture', slug: 'native-fixture', name: 'Native Fixture', rootPath: workspaceDir, createdAt: Date.now(), updatedAt: Date.now() }
writeFileSync(join(workspaceDir, 'config.json'), JSON.stringify(workspace))
writeFileSync(join(configDir, 'config.json'), JSON.stringify({ workspaces: [workspace], activeWorkspaceId: workspace.id, activeSessionId: null, llmConnections: [] }))

const listener = createServer()
listener.listen(0, '127.0.0.1')
await once(listener, 'listening')
const port = listener.address().port
await new Promise(resolve => listener.close(resolve))
const cleanEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !/^(CRAFT_|MUSKEG_|CODEX_|OPENAI_|ANTHROPIC_|GOOGLE_|META_|NODE_OPTIONS$|NODE_PATH$|ELECTRON_RUN_AS_NODE$)/i.test(key)))
Object.assign(cleanEnv, { HOME: root, CRAFT_CONFIG_DIR: configDir, MUSKEG_DISABLE_UPDATES: '1', TMPDIR: root, TEMP: root, TMP: root })
const app = spawn(env.NATIVE_QA_APP_EXE, [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`], { env: cleanEnv, cwd: env.NATIVE_QA_PRODUCT_DIR, stdio: 'ignore', windowsHide: true })
let spawnFailed = false
app.on('error', () => { spawnFailed = true })
const cdp = join(env.NATIVE_QA_PRODUCT_DIR, 'scripts', 'release', 'verify', 'cdp.mjs')
let failed = false
const record = (id, ok, good, bad) => { receipt.record(id, ok ? 'pass' : 'fail', ok ? good : bad); if (!ok) failed = true }
try {
  if (!existsSync(cdp)) throw new Error('CDP helper missing from product checkout')
  execFileSync(process.execPath, [cdp, String(port), 'wait-ready', '120'], { stdio: 'ignore', timeout: 150000 })
  if (spawnFailed || app.exitCode !== null) throw new Error('App exited during startup')
  // Status is read first; login is never called unless the same provider reported
  // unsupported. This prevents starting vendor authorization on a newer artifact.
  const base = env.NATIVE_QA_PRODUCT_SHA === '7bbc34f80982bb229d19999e0d60781e3a39a282'
  const expression = `(async () => { const a = window.electronAPI; await a.deferSetup(); const transport = await a.getTransportConnectionState(); const workspaces = await a.getWorkspaces(); const statuses = {}; if (${base}) for (const provider of ['muse','antigravity']) { const status = await a.setupNativeAgent(provider, 'status'); statuses[provider] = { status: status?.state ?? null }; if (status?.state === 'unsupported') { const login = await a.setupNativeAgent(provider, 'login'); statuses[provider].login = login?.state ?? null; } } return { mode: transport.mode, status: transport.status, fixture: workspaces.some(w => w.id === 'native-fixture' && !w.remoteServer), statuses }; })()`
  const raw = execFileSync(process.execPath, [cdp, String(port), 'eval', expression], { encoding: 'utf8', timeout: 120000 })
  const data = JSON.parse(raw.trim())
  record('local-topology', data.mode === 'local' && data.status === 'connected' && data.fixture, 'Local connected transport and fixture workspace observed through preload', 'Local connected transport or fixture workspace not observed')
  for (const provider of ['muse', 'antigravity']) for (const action of ['status', 'login']) {
    const id = `${provider}-${action}-base-refusal`
    if (!base) { receipt.record(id, 'not-run', 'Base-only expectation; integrated contract requires its own cases'); failed = true; continue }
    if (data.statuses?.[provider]?.[action] === 'unsupported') receipt.record(id, 'unsupported', 'Real local IPC returned unsupported on base revision; refusal check passed')
    else { receipt.record(id, 'fail', 'Base refusal was not observed'); failed = true }
  }
} catch {
  receipt.record('probe-completion', 'fail', 'Startup, local IPC or probe execution failed; inspect runner diagnostics locally')
  failed = true
} finally {
  for (const id of ['install-update-rollback', 'progress-cancel', 'reopen-profile', 'models-chat', 'containment-reads-writes', 'approval-denial', 'stop-disconnect-exit', 'descendant-teardown']) {
    receipt.record(id, 'not-run', 'Integrated fixture and packaged acceptance case not implemented')
  }
  if (app.pid && app.exitCode === null) {
    if (process.platform === 'win32') { try { execFileSync('taskkill', ['/PID', String(app.pid), '/T', '/F'], { stdio: 'ignore', timeout: 15000 }) } catch {} }
    else app.kill('SIGTERM')
  }
  receipt.save(join(env.NATIVE_QA_EVIDENCE_DIR, 'native-provider-receipt.json'))
}
process.exitCode = failed ? 1 : 0
