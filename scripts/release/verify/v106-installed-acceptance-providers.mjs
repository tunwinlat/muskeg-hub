// Installed provider acceptance support. This module never starts a provider or
// changes the application's trust and readiness checks.
import { createServer } from 'node:http'
import { mkdir, realpath, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { assertChildPath } from './windows-standalone-provider-smoke.mjs'

const providers = ['codex', 'muse', 'antigravity']
const actions = ['execute', 'permissions', 'cancellation']

// Until installed attachment, launch and retirement can be observed, none of
// the protocol-only observations below is an installed acceptance result.
export function blockedProviderResults() {
  const reasons = {
    codex: {
      execute: 'No contained installed Codex turn and correlated loopback request have been observed.',
      permissions: 'No installed Codex permission prompt and decision have been observed in a contained turn.',
      cancellation: 'No installed in-flight Codex request and completed cancellation have been observed.',
    },
    muse: {
      execute: 'No approved trusted synthetic Muse executable and installed turn have been observed.',
      permissions: 'No approved trusted synthetic Muse executable and installed permission decision have been observed.',
      cancellation: 'No approved trusted synthetic Muse executable and installed in-flight cancellation have been observed.',
    },
    antigravity: {
      execute: 'No approved trusted synthetic Antigravity executable and installed turn have been observed.',
      permissions: 'No approved trusted synthetic Antigravity executable and installed permission decision have been observed.',
      cancellation: 'No approved trusted synthetic Antigravity executable and installed in-flight cancellation have been observed.',
    },
  }
  return providers.flatMap(provider => actions.map(action => ({
    id: `provider.${provider}.${action}`, status: 'blocked', evidence: reasons[provider][action],
  })))
}

// A read-only inventory is evidence of the attached application's configuration,
// never evidence of execution or provider readiness. The witness and raw
// connection records stay inside the renderer; the result contains only counts.
export async function probeProviders({ cdp, workspaceId } = {}) {
  if (!cdp || typeof cdp.evaluate !== 'function' || typeof workspaceId !== 'string' || !workspaceId || workspaceId.length > 256) throw new Error('invalid provider probe contract')
  const workspace = JSON.stringify(workspaceId)
  const observation = await cdp.evaluate(`(async () => {
    const a = window.electronAPI, workspace = ${workspace};
    if (typeof a?.getTransportConnectionState !== 'function' || typeof a?.listLlmConnections !== 'function') return null;
    const before = await a.getTransportConnectionState();
    const token = before?.nativeSetupAttachment;
    if (before?.status !== 'connected' || before.nativeSetupWorkspaceId !== workspace || typeof token !== 'string' || !token || token.length > 4096) return null;
    const list = await a.listLlmConnections();
    // A future policy may advertise direct routes. It is advisory only, and
    // missing support on an older installed package is an expected result.
    let policy = null;
    if (typeof a.getWorkspacePrivacyPolicy === 'function') {
      try { policy = await a.getWorkspacePrivacyPolicy(token, workspace) } catch {}
    }
    const after = await a.getTransportConnectionState();
    if (after?.status !== 'connected' || after.nativeSetupWorkspaceId !== workspace || after.nativeSetupAttachment !== token || !Array.isArray(list) || list.length > 10000) return null;
    const counts = { codex: 0, muse: 0, antigravity: 0 };
    for (const item of list) {
      if (!item || typeof item !== 'object' || typeof item.providerType !== 'string') return null;
      if (Object.hasOwn(counts, item.providerType)) counts[item.providerType]++;
    }
    let direct = null;
    if (Array.isArray(policy?.windowsDirect) && policy.windowsDirect.length <= 10000) {
      const rows = policy.windowsDirect, seen = new Set();
      const valid = rows.every(r => {
        if (!r || typeof r !== 'object' || typeof r.connectionSlug !== 'string' || !r.connectionSlug ||
            typeof r.model !== 'string' || !r.model || !Object.hasOwn(counts, r.provider) ||
            !['unsupported', 'limited'].includes(r.availability) || r.providerHistory !== true ||
            r.outsideWorkspace !== true || typeof r.canCreatePublic !== 'boolean' ||
            r.canCreateStandard !== false || (r.reason !== undefined && typeof r.reason !== 'string')) return false;
        const key = JSON.stringify([r.connectionSlug, r.provider, r.model]);
        if (seen.has(key)) return false;
        seen.add(key); return true;
      });
      if (valid) direct = { total: rows.length, publicEligible: rows.filter(r => r.canCreatePublic).length };
    }
    return { counts, direct };
  })()`).catch(() => null)
  const counts = observation?.counts
  const valid = counts && typeof counts === 'object' && !Array.isArray(counts) &&
    Object.keys(counts).length === providers.length && providers.every(p => Number.isSafeInteger(counts[p]) && counts[p] >= 0 && counts[p] <= 10000)
  const direct = observation?.direct
  const directValid = direct && Number.isSafeInteger(direct.total) && direct.total >= 0 && direct.total <= 10000 && Number.isSafeInteger(direct.publicEligible) && direct.publicEligible >= 0 && direct.publicEligible <= direct.total
  return {
    observation: valid
      ? { status: 'pass', evidence: 'Read-only connection inventory observed on the same workspace attachment before and after the RPC; counts do not establish readiness.', counts }
      : { status: 'blocked', evidence: 'Read-only connection inventory or stable workspace attachment was unavailable.' },
    directPreflight: directValid
      ? { status: 'blocked', evidence: 'Advisory direct-route policy observed; fixture trust, exact route and foreground grant have not been verified.', counts: direct }
      : { status: 'blocked', evidence: 'Direct-route policy is missing or invalid; no direct session or turn was requested.' },
    results: blockedProviderResults(),
  }
}

// This writes only a new disposable profile under the runner-owned home. The
// caller must stage it before entering a verified OS-contained provider run.
// It does not select an executable, approve trust, or start the application.
export async function stageCodexProfile(home, profile, port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid loopback port')
  const root = await realpath(home)
  if (!(await stat(root)).isDirectory() || !path.isAbsolute(profile)) throw new Error('Invalid profile location')
  const parent = await realpath(path.dirname(profile))
  assertChildPath(root, parent)
  const destination = path.join(parent, path.basename(profile))
  assertChildPath(root, destination)
  await mkdir(destination, { mode: 0o700 }) // exclusive; never overwrite a profile
  const config = `model_provider = "fixture"\napproval_policy = "on-request"\nsandbox_mode = "workspace-write"\n[model_providers.fixture]\nname = "fixture"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\n`
  await writeFile(path.join(destination, 'config.toml'), config, { flag: 'wx', mode: 0o600 })
  return destination
}

// Synthetic Responses API modeled on windows-direct-turn.test.ts. A request
// never executes a command. Fixture events record only counters and phase,
// never the model input, headers or credentials. The caller must close it.
export async function startCodexModelFixture() {
  let phase = 'execute', requests = 0, held
  const sockets = new Set()
  const server = createServer((req, res) => {
    requests++ // Count even malformed and unexpected requests for zero-dispatch checks.
    if (req.method !== 'POST' || req.url !== '/v1/responses') { res.writeHead(404).end(); return }
    if (held) { res.writeHead(409).end(); return }
    const requestPhase = phase
    // Reserve before consuming any body bytes. Only this request's callbacks
    // may clear its slot; a late close cannot release a successor's hold.
    const slot = requestPhase === 'hold' ? { res, req, ready: false } : null
    if (slot) {
      held = slot
      const clear = () => { if (held === slot) held = undefined }
      req.on('aborted', clear)
      res.on('close', clear)
    }
    let size = 0, body = '', rejected = false
    req.on('data', chunk => {
      if (rejected) return
      size += chunk.length
      if (size > 1024 * 1024) { rejected = true; res.writeHead(413).end(); req.destroy(); return }
      body += chunk
    })
    req.on('end', () => {
      if (rejected || (slot && held !== slot)) return
      let parsed
      try { parsed = JSON.parse(body) } catch { res.writeHead(400).end(); return }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { res.writeHead(400).end(); return }
      if (slot) { slot.ready = true; return }
      let item = { type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Synthetic fixture complete.', annotations: [] }] }
      if (requestPhase === 'permission') {
        const name = Array.isArray(parsed.tools) && parsed.tools.find(tool => tool?.name === 'shell_command' || tool?.name === 'exec_command')?.name
        if (!name) { res.writeHead(422).end(); return }
        item = { type: 'function_call', name, id: 'fc_fixture', call_id: 'call_fixture', status: 'completed', arguments: JSON.stringify({ command: 'echo synthetic approval', cmd: 'echo synthetic approval', sandbox_permissions: 'require_escalated', justification: 'Synthetic approval test.' }) }
      }
      const events = [{ type: 'response.output_item.done', item }, { type: 'response.completed', response: { id: 'reply_fixture', status: 'completed', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }]
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''))
    })
  })
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  return {
    port: server.address().port,
    setPhase(value) { if (!['execute', 'permission', 'hold'].includes(value) || held) throw new Error('Invalid or held phase'); phase = value },
    count() { return requests },
    isHeld() { return Boolean(held?.ready) },
    release() { const slot = held; if (slot) { if (held === slot) held = undefined; slot.res.writeHead(503).end(); slot.req.resume() } },
    async close() { const slot = held; if (slot) { if (held === slot) held = undefined; slot.res.destroy() };  for (const socket of sockets) socket.destroy(); await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())) },
  }
}
