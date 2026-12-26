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
const baselineRevision = '7bbc34f80982bb229d19999e0d60781e3a39a282'
const integratedRevision = '0424f2111230a6ea6f596ed23398544ae3102269'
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
  const base = env.NATIVE_QA_PRODUCT_SHA === baselineRevision
  const integrated = env.NATIVE_QA_PRODUCT_SHA === integratedRevision
  const expression = `(async () => {
    const a = window.electronAPI; await a.deferSetup();
    const transport = await a.getTransportConnectionState(); const workspaces = await a.getWorkspaces();
    const fixture = workspaces.some(w => w.id === 'native-fixture' && !w.remoteServer);
    const capability = a.isChannelAvailable('nativeAgent:setup'); const statuses = {};
    if (transport.mode === 'local' && transport.status === 'connected' && fixture && capability && (${base} || ${integrated})) {
      for (const provider of ['muse','antigravity']) {
        const status = await a.setupNativeAgent(provider, 'status');
        const narrow = result => ({ state: result?.state ?? null, runtime: result?.runtime ? { kind: result.runtime.kind, blockedReason: result.runtime.blockedReason ?? null, canInstall: result.runtime.canInstall, canUpdate: result.runtime.canUpdate, operation: result.runtime.operation?.phase ?? null } : null });
        statuses[provider] = { status: narrow(status) };
        if (status?.state === 'unsupported') statuses[provider].login = narrow(await a.setupNativeAgent(provider, 'login'));
        if (${integrated}) {
          statuses[provider].management = narrow(await a.setupNativeAgent(provider, 'operationStatus'));
          statuses[provider].cancel = narrow(await a.setupNativeAgent(provider, 'cancelOperation'));
          try { await a.setupNativeAgent(provider, 'not-an-action'); statuses[provider].invalidRejected = false } catch { statuses[provider].invalidRejected = true }
        }
      }
    }
    return { mode: transport.mode, status: transport.status, fixture, capability, statuses };
  })()`
  const raw = execFileSync(process.execPath, [cdp, String(port), 'eval', expression], { encoding: 'utf8', timeout: 120000 })
  const data = JSON.parse(raw.trim())
  record('local-topology', data.mode === 'local' && data.status === 'connected' && data.fixture, 'Local connected transport and fixture workspace observed through preload', 'Local connected transport or fixture workspace not observed')
  record('setup-capability', data.capability === true, 'Settings setup channel is advertised through preload', 'Settings setup channel unavailable')
  for (const provider of ['muse', 'antigravity']) for (const action of ['status', 'login']) {
    const id = `${provider}-${action}-refusal`
    if (!base && !integrated) { receipt.record(id, 'not-run', 'Product revision is outside the verified probe contract'); failed = true; continue }
    if (data.statuses?.[provider]?.[action]?.state === 'unsupported') receipt.record(id, 'unsupported', 'Real local IPC returned unsupported; refusal check passed')
    else { receipt.record(id, 'fail', 'Expected isolation refusal was not observed'); failed = true }
  }
  if (integrated) for (const provider of ['muse', 'antigravity']) {
    const values = data.statuses?.[provider]
    for (const action of ['status', 'management', 'cancel']) {
      const runtime = values?.[action]?.runtime
      const blocked = runtime && runtime.canInstall === false && runtime.canUpdate === false && ['unsupported-artifact', 'unsupported-isolation'].includes(runtime.blockedReason) && !runtime.operation
      record(`${provider}-${action}-management-gate`, blocked, 'Management is blocked and no operation is active', 'Expected management gate was not observed')
    }
    record(`${provider}-invalid-action`, values?.invalidRejected === true, 'Invalid management action rejected', 'Invalid action was not rejected')
  }
  if (integrated) for (const provider of ['Meta Muse Code', 'Google Antigravity']) {
    // Navigate through the app's own deep link and open the Settings chooser. No
    // installation, sign-in or provider operation is triggered by these clicks.
    const ui = `(async () => {
      const wait = async f => { for (let i = 0; i < 60; i++) { const x = f(); if (x) return x; await new Promise(r => setTimeout(r, 250)); } return null };
      await window.electronAPI.openInternalDeepLink('muskeghub://settings/ai?window=focused');
      const add = await wait(() => [...document.querySelectorAll('button')].find(x => /^\\+?\\s*add connection$/i.test(x.textContent.trim())));
      if (!add) return { stage: 'settings-unavailable' };
      add.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }));
      const option = await wait(() => [...document.querySelectorAll('[role=menuitem]')].find(x => x.textContent.includes(${JSON.stringify(provider)})));
      if (!option) return { stage: 'chooser-unavailable' };
      option.click();
      const dialog = await wait(() => [...document.querySelectorAll('[role=dialog]')].find(x => x.textContent.includes(${JSON.stringify(provider)})));
      if (!dialog) return { stage: 'dialog-unavailable' };
      const result = { stage: 'dialog', local: dialog.textContent.includes('This computer'), unsupported: dialog.textContent.includes('Connect to a supported remote workspace'), signIn: [...dialog.querySelectorAll('button')].some(x => /sign in/i.test(x.textContent)), install: [...dialog.querySelectorAll('button')].some(x => /^install$/i.test(x.textContent.trim())) };
      [...dialog.querySelectorAll('button')].find(x => x.textContent.trim() === 'Close')?.click(); return result;
    })()`
    const result = JSON.parse(execFileSync(process.execPath, [cdp, String(port), 'eval', ui], { encoding: 'utf8', timeout: 90000 }).trim())
    record(`settings-${provider === 'Meta Muse Code' ? 'muse' : 'antigravity'}-gated-ui`, result.stage === 'dialog' && result.local && result.unsupported && !result.signIn && !result.install, 'Settings dialog names local host and presents the unsupported remote option without install or login', `Settings dialog did not show the expected gated controls (${result.stage})`)
  }
} catch {
  receipt.record('probe-completion', 'fail', 'Startup, local IPC or probe execution failed; inspect runner diagnostics locally')
  failed = true
} finally {
  for (const id of ['windows-client-remote-linux', 'install-update-rollback', 'progress-cancel', 'reopen-profile', 'models-chat', 'containment-reads-writes', 'approval-denial', 'stop-disconnect-exit', 'descendant-teardown']) {
    receipt.record(id, 'not-run', 'Integrated fixture and packaged acceptance case not implemented')
  }
  if (app.pid && app.exitCode === null) {
    if (process.platform === 'win32') { try { execFileSync('taskkill', ['/PID', String(app.pid), '/T', '/F'], { stdio: 'ignore', timeout: 15000 }) } catch {} }
    else app.kill('SIGTERM')
  }
  receipt.save(join(env.NATIVE_QA_EVIDENCE_DIR, 'native-provider-receipt.json'))
}
process.exitCode = failed ? 1 : 0
