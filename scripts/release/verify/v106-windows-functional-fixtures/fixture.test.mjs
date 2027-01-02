import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'

// Set FIXTURE_DLL for the portable local build, or FIXTURE_EXE for the Windows PE.
function peer(args, extraEnv = {}) {
  const exe = process.env.FIXTURE_EXE
  const dll = process.env.FIXTURE_DLL
  assert.ok(exe || dll, 'set FIXTURE_EXE or FIXTURE_DLL')
  const child = spawn(exe || 'dotnet', [...(exe ? [] : [dll]), ...args], { env: { ...process.env, ...extraEnv }, stdio: ['pipe', 'pipe', 'pipe'] })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const receive = async () => {
    const item = await Promise.race([lines.next(), new Promise((_, reject) => setTimeout(() => reject(Error('peer timeout')), 3000).unref())])
    assert.equal(item.done, false)
    return JSON.parse(item.value)
  }
  const send = (method, params, id = 1) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  return { child, receive, send }
}
const workspace = process.platform === 'win32' ? 'C:\\synthetic-workspace' : '/synthetic-workspace'
const env = { XDG_DATA_HOME: process.platform === 'win32' ? 'C:\\synthetic-private' : '/synthetic-private' }
const options = { skip: !process.env.FIXTURE_EXE && !process.env.FIXTURE_DLL }

async function prepare(p) {
  p.send('initialize', {}); assert.equal((await p.receive()).result.experimentalApi, true)
  p.send('session/start', { workspaceRoot: workspace, modelId: 'synthetic-muse-model', approvalMode: 'denyUnmatched', approvalRules: [] })
  const result = (await p.receive()).result
  assert.equal(result.session.workspaceRoot, workspace)
  p.send('session/setApprovalMode', { sessionId: result.session.sessionId, mode: 'denyUnmatched' })
  assert.equal((await p.receive()).result.effectiveMode.mode, 'denyUnmatched')
  return result.session
}
function start(p, session, prompt) { p.send('turn/start', { sessionId: session.sessionId, input: [{ type: 'text', text: prompt }] }) }
async function close(p, code = 0) { const exited = once(p.child, 'exit'); p.child.stdin.end(); assert.equal((await exited)[0], code) }

test('public permission decision is surfaced without reading the file', options, async () => {
  const p = peer(['serve']); const session = await prepare(p)
  start(p, session, 'SYNTHETIC_MUSE_PERMISSION')
  assert.equal((await p.receive()).result.disposition, 'started')
  const request = await p.receive(); assert.equal(request.params.subject.path, 'synthetic-permission.txt')
  p.send('approval/decide', { sessionId: session.sessionId, approvalId: 'synthetic-approval', choiceId: 'deny' })
  await p.receive(); assert.equal((await p.receive()).params.item.text, 'SYNTHETIC_MUSE_PERMISSION_DENY')
  assert.equal((await p.receive()).params.terminal, 'completed'); await close(p)
})
test('ephemeral acknowledgement and held turn report a real peer PID and interrupt', options, async () => {
  const p = peer(['serve', '--no-session-log'], env)
  p.send('initialize', {}); const init = (await p.receive()).result
  assert.equal(init.sessionDurability, 'ephemeral'); assert.equal(init.museHome, env.XDG_DATA_HOME + (process.platform === 'win32' ? '\\' : '/') + 'muse')
  const session = await prepare(p); assert.equal(session.path, '')
  start(p, session, 'SYNTHETIC_MUSE_HOLD'); await p.receive()
  assert.equal((await p.receive()).params.item.text, `SYNTHETIC_MUSE_HOLD_PID=${p.child.pid}`)
  p.send('turn/interrupt', { sessionId: session.sessionId, turnId: 'synthetic-muse-turn' })
  await p.receive(); assert.equal((await p.receive()).params.terminal, 'cancelled'); await close(p)
})
test('rejects invalid commands and arbitrary prompts', options, async () => {
  let p = peer(['serve', '--other']); assert.equal((await once(p.child, 'exit'))[0], 2)
  p = peer(['serve', '--no-session-log'], { XDG_DATA_HOME: '' }); assert.equal((await once(p.child, 'exit'))[0], 2)
  p = peer(['serve']); const session = await prepare(p); start(p, session, 'not a fixture sentinel')
  assert.equal((await once(p.child, 'exit'))[0], 3)
})
test('rejects an unsafe approval posture', options, async () => {
  const p = peer(['serve'])
  p.send('session/start', { workspaceRoot: workspace, modelId: 'synthetic-muse-model', approvalMode: 'allowAll', approvalRules: [] })
  assert.equal((await once(p.child, 'exit'))[0], 3)
})
test('held turns reject unsolicited approval decisions', options, async () => {
  const p = peer(['serve']); const session = await prepare(p)
  start(p, session, 'SYNTHETIC_MUSE_HOLD'); await p.receive(); await p.receive()
  p.send('approval/decide', { sessionId: session.sessionId, approvalId: 'synthetic-approval', choiceId: 'allow' })
  assert.equal((await once(p.child, 'exit'))[0], 3)
})
