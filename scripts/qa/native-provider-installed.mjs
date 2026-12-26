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
const attachmentRevision = 'a364e6264eeef63d2260a0b92b1fdbb3518bda39'
const latestAttachmentRevision = 'a8086c37db0038f14ae87e53e4aed5ed20ca64a9'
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
const workspaces = [workspace]
if ([attachmentRevision, latestAttachmentRevision].includes(env.NATIVE_QA_PRODUCT_SHA)) {
  const otherDir = join(configDir, 'workspaces', 'native-fixture-second')
  mkdirSync(otherDir, { recursive: true })
  const other = { id: 'native-fixture-second', slug: 'native-fixture-second', name: 'Native Fixture Second', rootPath: otherDir, createdAt: Date.now(), updatedAt: Date.now() }
  writeFileSync(join(otherDir, 'config.json'), JSON.stringify(other))
  workspaces.push(other)
}
writeFileSync(join(configDir, 'config.json'), JSON.stringify({ workspaces, activeWorkspaceId: workspace.id, activeSessionId: null, llmConnections: [] }))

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
const diagnostics = []
const record = (id, ok, good, bad) => { receipt.record(id, ok ? 'pass' : 'fail', ok ? good : bad); if (!ok) failed = true }
try {
  if (!existsSync(cdp)) throw new Error('CDP helper missing from product checkout')
  execFileSync(process.execPath, [cdp, String(port), 'wait-ready', '120'], { stdio: 'ignore', timeout: 150000 })
  if (spawnFailed || app.exitCode !== null) throw new Error('App exited during startup')
  // Status is read first; login is never called unless the same provider reported
  // unsupported. This prevents starting vendor authorization on a newer artifact.
  const base = env.NATIVE_QA_PRODUCT_SHA === baselineRevision
  const attachedContract = [attachmentRevision, latestAttachmentRevision].includes(env.NATIVE_QA_PRODUCT_SHA)
  const integrated = env.NATIVE_QA_PRODUCT_SHA === integratedRevision || attachedContract
  const onboarding = `(async () => {
    const visible = e => !!e && e.getClientRects().length > 0;
    const button = label => [...document.querySelectorAll('button')].find(e => visible(e) && e.textContent.trim() === label);
    let skipped = false, started = false;
    for (let i = 0; i < 240; i++) {
      const start = button('Get Started'); if (start && !started && !start.disabled) { start.click(); started = true; }
      const skip = button('Setup later'); if (skip && !skipped) { skip.click(); skipped = true; }
      const switcher = [...document.querySelectorAll('[data-workspace-switcher="topbar"], [aria-label="Select Workspace"]')].find(visible);
      const transport = await window.electronAPI.getTransportConnectionState();
      const shell = visible(switcher) && switcher.textContent.includes('Native Fixture');
      const attached = transport.status === 'connected' && transport.mode === 'local' && transport.nativeSetupWorkspaceId === 'native-fixture' && !!transport.nativeSetupAttachment;
      if (shell && (!${attachedContract} || attached)) return { ready: true, started, skipped, shell, attached };
      await new Promise(r => setTimeout(r, 250));
    }
    const switcher = [...document.querySelectorAll('[data-workspace-switcher="topbar"], [aria-label="Select Workspace"]')].find(visible);
    const transport = await window.electronAPI.getTransportConnectionState();
    return { ready: false, started, skipped, welcomeVisible: !!button('Get Started'), onboardingVisible: !!button('Setup later'), shell: visible(switcher), fixture: !!switcher?.textContent.includes('Native Fixture'), connected: transport.status === 'connected', local: transport.mode === 'local', attached: transport.nativeSetupWorkspaceId === 'native-fixture' && !!transport.nativeSetupAttachment };
  })()`
  const onboardingState = JSON.parse(execFileSync(process.execPath, [cdp, String(port), 'eval', onboarding], { encoding: 'utf8', timeout: 90000 }).trim())
  diagnostics.push({ phase: 'onboarding', ...onboardingState })
  record('onboarding-and-workspace-ready', onboardingState.ready === true && onboardingState.skipped === true, 'Setup later advanced to the fixture workspace', 'Onboarding or workspace attachment did not become ready')
  if (!onboardingState.ready || !onboardingState.skipped) throw new Error('Fixture workspace did not become ready')
  const expression = `(async () => {
    const a = window.electronAPI;
    const transport = await a.getTransportConnectionState(); const workspaces = await a.getWorkspaces();
    const fixture = workspaces.some(w => w.id === 'native-fixture' && !w.remoteServer);
    const capability = a.isChannelAvailable('nativeAgent:setup'); const statuses = {};
    const attached = transport.nativeSetupWorkspaceId === 'native-fixture' && !!transport.nativeSetupAttachment;
    if (transport.mode === 'local' && transport.status === 'connected' && fixture && capability && (!${attachedContract} || attached) && (${base} || ${integrated})) {
      for (const provider of ['muse','antigravity']) {
        const setup = (action) => ${attachedContract} ? a.setupNativeAgent(provider, action, transport.nativeSetupAttachment) : a.setupNativeAgent(provider, action);
        const status = await setup('status');
        const narrow = result => ({ state: result?.state ?? null, runtime: result?.runtime ? { kind: result.runtime.kind, blockedReason: result.runtime.blockedReason ?? null, canInstall: result.runtime.canInstall, canUpdate: result.runtime.canUpdate, operation: result.runtime.operation?.phase ?? null } : null });
        statuses[provider] = { status: narrow(status) };
        if (status?.state === 'unsupported') statuses[provider].login = narrow(await setup('login'));
        if (${integrated}) {
          statuses[provider].management = narrow(await setup('operationStatus'));
          statuses[provider].cancel = narrow(await setup('cancelOperation'));
          try { await setup('not-an-action'); statuses[provider].invalidRejected = false } catch { statuses[provider].invalidRejected = true }
        }
      }
    }
    return { mode: transport.mode, status: transport.status, fixture, capability, attached, statuses };
  })()`
  const raw = execFileSync(process.execPath, [cdp, String(port), 'eval', expression], { encoding: 'utf8', timeout: 120000 })
  const data = JSON.parse(raw.trim())
  record('local-topology', data.mode === 'local' && data.status === 'connected' && data.fixture, 'Local connected transport and fixture workspace observed through preload', 'Local connected transport or fixture workspace not observed')
  record('setup-capability', data.capability === true, 'Settings setup channel is advertised through preload', 'Settings setup channel unavailable')
  if (attachedContract) record('setup-workspace-attachment', data.attached === true, 'Local setup attachment names the fixture workspace', 'Fixture workspace setup attachment unavailable')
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
    // Navigate through the visible Settings sidebar and open its AI page. No
    // installation, sign-in or provider operation is triggered by these clicks.
    const ui = `(async () => {
      const wait = async f => { for (let i = 0; i < 60; i++) { const x = f(); if (x) return x; await new Promise(r => setTimeout(r, 250)); } return null };
      const visible = e => !!e && e.getClientRects().length > 0;
      // Only fixed labels, booleans and counts leave the renderer; never capture
      // arbitrary DOM text, account details, URLs, challenge codes or screenshots.
      const snapshot = () => ({
        onboardingVisible: [...document.querySelectorAll('button')].some(e => visible(e) && e.textContent.trim() === 'Setup later'),
        fixtureWorkspaceVisible: [...document.querySelectorAll('[data-workspace-switcher="topbar"], [aria-label="Select Workspace"]')].some(e => visible(e) && e.textContent.includes('Native Fixture')),
        settingsNavigationVisible: [...document.querySelectorAll('nav[aria-label="Main navigation"] button')].some(e => visible(e) && e.querySelector('span[title="Settings"]')),
        settingsAiRowVisible: [...document.querySelectorAll('.settings-item [data-slot="entity-row-title"]')].some(e => visible(e) && e.textContent.trim() === 'AI'),
        addConnectionVisible: [...document.querySelectorAll('button')].some(e => visible(e) && /^\\+?\\s*add connection$/i.test(e.textContent.trim())),
        museOptionVisible: [...document.querySelectorAll('[role=menuitem]')].some(e => visible(e) && e.textContent.trim() === 'Meta Muse Code'),
        antigravityOptionVisible: [...document.querySelectorAll('[role=menuitem]')].some(e => visible(e) && e.textContent.trim() === 'Google Antigravity'),
        dialogCount: [...document.querySelectorAll('[role=dialog]')].filter(visible).length,
        menuCount: [...document.querySelectorAll('[role=menu]')].filter(visible).length,
      });
      const addButton = () => [...document.querySelectorAll('button')].find(x => visible(x) && /^\\+?\\s*add connection$/i.test(x.textContent.trim()));
      if (!addButton()) {
        const settings = await wait(() => [...document.querySelectorAll('nav[aria-label="Main navigation"] button')].find(e => visible(e) && e.querySelector('span[title="Settings"]')));
        if (!settings) return { stage: 'settings-navigation-unavailable', screen: snapshot() };
        settings.click();
        const ai = await wait(() => [...document.querySelectorAll('.settings-item [data-slot="entity-row-title"]')].find(e => visible(e) && e.textContent.trim() === 'AI'));
        if (!ai) return { stage: 'ai-row-unavailable', screen: snapshot() };
        ai.closest('button')?.click();
      }
      const add = await wait(addButton);
      if (!add) return { stage: 'settings-unavailable', screen: snapshot() };
      add.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }));
      const option = await wait(() => [...document.querySelectorAll('[role=menuitem]')].find(x => x.textContent.includes(${JSON.stringify(provider)})));
      if (!option) return { stage: 'chooser-unavailable', screen: snapshot() };
      option.click();
      const dialog = await wait(() => [...document.querySelectorAll('[role=dialog]')].find(x => x.textContent.includes(${JSON.stringify(provider)})));
      if (!dialog) return { stage: 'dialog-unavailable', screen: snapshot() };
      await wait(() => dialog.textContent.includes('Connect to a supported remote workspace'));
      const result = { stage: 'dialog', screen: snapshot(), local: dialog.textContent.includes('This computer'), unsupported: dialog.textContent.includes('Connect to a supported remote workspace'), signIn: [...dialog.querySelectorAll('button')].some(x => /sign in/i.test(x.textContent)), install: [...dialog.querySelectorAll('button')].some(x => /^install$/i.test(x.textContent.trim())) };
      [...dialog.querySelectorAll('button')].find(x => x.textContent.trim() === 'Close')?.click(); return result;
    })()`
    const result = JSON.parse(execFileSync(process.execPath, [cdp, String(port), 'eval', ui], { encoding: 'utf8', timeout: 90000 }).trim())
    diagnostics.push({ phase: provider === 'Meta Muse Code' ? 'settings-muse' : 'settings-antigravity', ...result })
    record(`settings-${provider === 'Meta Muse Code' ? 'muse' : 'antigravity'}-gated-ui`, result.stage === 'dialog' && result.local && result.unsupported && !result.signIn && !result.install, 'Settings dialog names local host and presents the unsupported remote option without install or login', `Settings dialog did not show the expected gated controls (${result.stage})`)
  }
  if (attachedContract) {
    const switching = `(async () => {
      const a = window.electronAPI;
      const initial = await a.getTransportConnectionState();
      const wait = async f => { for (let i = 0; i < 120; i++) { const value = await f(); if (value) return value; await new Promise(r => setTimeout(r, 250)); } return null };
      const switcher = [...document.querySelectorAll('[data-workspace-switcher="topbar"], [aria-label="Select Workspace"]')].find(e => e.getClientRects().length > 0);
      if (!switcher || !initial.nativeSetupAttachment || initial.nativeSetupWorkspaceId !== 'native-fixture') return { stage: 'initial-attachment-missing' };
      switcher.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }));
      const item = await wait(() => [...document.querySelectorAll('[role=menuitem]')].find(e => e.textContent.includes('Native Fixture Second')));
      if (!item) return { stage: 'workspace-menu-missing' };
      item.click();
      const second = await wait(async () => { const state = await a.getTransportConnectionState(); return state.status === 'connected' && state.nativeSetupWorkspaceId === 'native-fixture-second' && state.nativeSetupAttachment && state.nativeSetupAttachment !== initial.nativeSetupAttachment ? state : null });
      if (!second) return { stage: 'second-attachment-missing' };
      const stale = async fn => { try { await fn(); return 'resolved' } catch (e) { if (e?.code === 'STALE_WORKSPACE_ATTACHMENT') return 'rejected-expected-code'; if (e?.message === 'Workspace connection changed. Reopen provider setup.') return 'rejected-stale-message-only'; return 'rejected-other' } };
      const staleStatus = await stale(() => a.setupNativeAgent('muse', 'status', initial.nativeSetupAttachment));
      const staleCancel = await stale(() => a.setupNativeAgent('muse', 'cancel', initial.nativeSetupAttachment));
      const staleSave = await stale(() => a.saveNativeAgentConnection({ slug: 'fixture', name: 'Fixture', providerType: 'muse', authType: 'none', models: [], createdAt: 1 }, initial.nativeSetupAttachment));
      // The stale four-argument code submission must be refused by the desktop
      // route guard. This is a synthetic value on a gated local host, not an
      // authorization flow or evidence of a remote Linux handoff.
      const staleCode = ${env.NATIVE_QA_PRODUCT_SHA === latestAttachmentRevision} ? await stale(() => a.setupNativeAgent('antigravity', 'submitLoginCode', initial.nativeSetupAttachment, 'synthetic-code')) : 'not-run';
      const current = await a.setupNativeAgent('muse', 'status', second.nativeSetupAttachment);
      return { stage: 'switched', staleStatus, staleCancel, staleSave, staleCode, currentUnsupported: current?.state === 'unsupported' };
    })()`
    const result = JSON.parse(execFileSync(process.execPath, [cdp, String(port), 'eval', switching], { encoding: 'utf8', timeout: 90000 }).trim())
    diagnostics.push({ phase: 'workspace-switch', ...result })
    record('workspace-switch-attachment', result.stage === 'switched' && [result.staleStatus, result.staleCancel, result.staleSave].every(value => value === 'rejected-expected-code') && result.currentUnsupported, 'Workspace switch rotates the attachment; stale status, cancel and save are refused with the expected code and current status reaches the new local workspace', `Workspace attachment check failed (${result.stage})`)
    if (env.NATIVE_QA_PRODUCT_SHA === latestAttachmentRevision) record('stale-code-submission', result.stage === 'switched' && result.staleCode === 'rejected-expected-code', 'Synthetic stale code submission rejected with the expected attachment code on the local host', `Synthetic stale code rejection not confirmed (${result.stage})`)
  }
} catch {
  receipt.record('probe-completion', 'fail', 'Startup, local IPC or probe execution failed; inspect runner diagnostics locally')
  failed = true
  try {
    const safeSnapshot = `(() => { const visible = e => !!e && e.getClientRects().length > 0; return { onboardingVisible: [...document.querySelectorAll('button')].some(e => visible(e) && e.textContent.trim() === 'Setup later'), workspaceSwitcherVisible: [...document.querySelectorAll('[data-workspace-switcher="topbar"], [aria-label="Select Workspace"]')].some(visible), addConnectionVisible: [...document.querySelectorAll('button')].some(e => visible(e) && /^\\+?\\s*add connection$/i.test(e.textContent.trim())), dialogCount: [...document.querySelectorAll('[role=dialog]')].filter(visible).length }; })()`
    diagnostics.push({ phase: 'exception', screen: JSON.parse(execFileSync(process.execPath, [cdp, String(port), 'eval', safeSnapshot], { encoding: 'utf8', timeout: 40000 }).trim()) })
  } catch { diagnostics.push({ phase: 'exception', screen: 'unavailable' }) }
} finally {
  for (const id of ['windows-client-remote-linux', 'install-update-rollback', 'progress-cancel', 'reopen-profile', 'models-chat', 'containment-reads-writes', 'approval-denial', 'stop-disconnect-exit', 'descendant-teardown']) {
    receipt.record(id, 'not-run', 'Integrated fixture and packaged acceptance case not implemented')
  }
  if (app.pid && app.exitCode === null) {
    if (process.platform === 'win32') { try { execFileSync('taskkill', ['/PID', String(app.pid), '/T', '/F'], { stdio: 'ignore', timeout: 15000 }) } catch {} }
    else app.kill('SIGTERM')
  }
  receipt.save(join(env.NATIVE_QA_EVIDENCE_DIR, 'native-provider-receipt.json'))
  writeFileSync(join(env.NATIVE_QA_EVIDENCE_DIR, 'native-provider-ui-diagnostics.json'), JSON.stringify(diagnostics, null, 2) + '\n', { flag: 'wx' })
}
process.exitCode = failed ? 1 : 0
