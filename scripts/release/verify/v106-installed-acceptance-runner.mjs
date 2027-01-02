// Candidate Linux host checks and fixed-scope result. No provider turn is issued here.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import dgram from 'node:dgram'
import { lookup } from 'node:dns/promises'
import { createReadStream } from 'node:fs'
import { readFile, realpath, writeFile } from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const appImage = 'Muskeg-Hub-x86_64.AppImage'
const blockedIds = [
  ...['codex', 'muse', 'antigravity'].flatMap(provider =>
    ['execute', 'permissions', 'cancellation'].map(action => `provider.${provider}.${action}`)),
  'private.warning.pointer', 'private.warning.keyboard', 'private.warning.touch',
  'private.acknowledgement', 'private.move', 'private.mixed-policies', 'private.legacy-default',
  'private.cli-file-disclosure', 'private.unencrypted-session-disclosure', 'private.pin-restrictions',
  'private.strict-refusal-no-dispatch',
]
const sha = /^[a-f0-9]{40}$/
const hash = /^[a-f0-9]{64}$/
const id = /^[1-9][0-9]*$/

async function sha256(file) {
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(file)) digest.update(chunk)
  return digest.digest('hex')
}

export async function bindPackage(input, packagePath, harnessSha, repo) {
  assert(sha.test(harnessSha))
  assert.equal(path.basename(packagePath), appImage)
  const binding = JSON.parse(await readFile(input, 'utf8'))
  assert(sha.test(binding.releaseSourceSha ?? ''))
  assert(hash.test(binding.expectedPackageSha256 ?? ''))
  const observedPackageSha256 = await sha256(packagePath)
  assert.equal(observedPackageSha256, binding.expectedPackageSha256)
  const common = { harnessSha, sourceSha: binding.releaseSourceSha, packageName: appImage, observedPackageSha256 }
  if (binding.schema === 'v106-installed-local-build/v1') {
    assert(hash.test(binding.sourceArchiveSha256 ?? ''))
    const archive = spawn('/usr/bin/git', ['-C', repo, 'archive', binding.releaseSourceSha], { stdio: ['ignore', 'pipe', 'ignore'] })
    const closed = new Promise((resolve, reject) => {
      archive.once('error', reject)
      archive.once('close', resolve)
    })
    const digest = createHash('sha256')
    for await (const chunk of archive.stdout) digest.update(chunk)
    assert.equal(await closed, 0)
    assert.equal(digest.digest('hex'), binding.sourceArchiveSha256)
    return { ...common, kind: 'local-source-build', sourceArchiveSha256: binding.sourceArchiveSha256 }
  }

  assert.equal(binding.schema, 'v106-installed-release-metadata/v1')
  assert.equal(binding.harnessSha, harnessSha)
  assert(typeof binding.releaseRunId === 'string' && id.test(binding.releaseRunId))
  assert(typeof binding.releaseArtifactId === 'string' && id.test(binding.releaseArtifactId))
  assert(Number.isSafeInteger(binding.releaseRunLatestAttempt) && binding.releaseRunLatestAttempt >= 1)
  assert(/^sha256:[a-f0-9]{64}$/.test(binding.expectedArtifactArchiveDigest ?? ''))
  assert(hash.test(binding.sha256SumsSha256 ?? ''))
  return {
    ...common, kind: 'release-dry-run-binding',
    releaseRunId: binding.releaseRunId, releaseArtifactId: binding.releaseArtifactId,
    releaseRunLatestAttempt: binding.releaseRunLatestAttempt,
    archiveDigest: binding.expectedArtifactArchiveDigest, sumsDigest: binding.sha256SumsSha256,
  }
}

function expectNoRoute(error) {
  return ['ENETUNREACH', 'EHOSTUNREACH'].includes(error?.code)
}

async function refusal(address, family) {
  await assert.rejects(new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: address, family, port: 53 })
    socket.once('connect', () => { socket.destroy(); resolve() })
    socket.setTimeout(1000, () => socket.destroy(new Error('TCP route check timed out')))
    socket.once('error', reject)
  }), expectNoRoute)

  const socket = dgram.createSocket(family === 4 ? 'udp4' : 'udp6')
  try {
    await assert.rejects(new Promise((resolve, reject) => {
      socket.on('error', reject)
      socket.send(Buffer.from([0]), 53, address, error => error ? reject(error) : resolve())
    }), expectNoRoute)
  } finally {
    socket.close()
  }
}

async function loopback(address) {
  const server = net.createServer(socket => socket.end('ok'))
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, address, resolve)
  })
  try {
    await new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: address, port: server.address().port })
      socket.setTimeout(1000, () => socket.destroy(new Error('loopback check timed out')))
      socket.once('error', reject)
      socket.once('data', data => { socket.destroy(); assert.equal(String(data), 'ok'); resolve() })
    })
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

async function checkNetwork(descendant = false) {
  await loopback('127.0.0.1')
  await loopback('::1')
  await refusal('192.0.2.1', 4)
  await refusal('2001:db8::1', 6)
  await refusal('::ffff:192.0.2.1', 6)
  await assert.rejects(lookup('v106-acceptance-test.invalid'), { code: 'ENOTFOUND' })
  if (!descendant) {
    // Exercise a detached child. PID namespace teardown also covers children that detach.
    const child = spawnSync(process.execPath, [process.argv[1], 'network-child'], { timeout: 12000, stdio: 'inherit', detached: true })
    assert.equal(child.status, 0)
  }
}

async function probe(port, appPid, appExe, rendererPath) {
  const { connectCandidate } = await import('./v106-installed-acceptance-cdp.mjs')
  const { main } = await import('./v106-installed-acceptance.mjs')
  const { assertChildPath, assertLocalAttachment } = await import('./windows-standalone-provider-smoke.mjs')
  const rendererUrl = pathToFileURL(rendererPath).href
  const cdpIdentity = { port: Number(port), appPid: Number(appPid), appExe, rendererUrl }
  let evaluate
  let local
  for (let attempt = 0; attempt < 25 && !local; attempt++) {
    try {
      const client = await connectCandidate(cdpIdentity)
      evaluate = client.evaluate
      local = await evaluate(`(async () => {
        const api = window.electronAPI;
        if (document.readyState !== 'complete' || !api) return null;
        const before = await api.getTransportConnectionState();
        const workspaces = await api.getWorkspaces();
        const current = await api.getWindowWorkspace();
        const info = await api.getUpdateInfo();
        const after = await api.getTransportConnectionState();
        const matches = state => state?.mode === 'local' && state.status === 'connected' &&
          typeof current === 'string' && !!current && state.nativeSetupWorkspaceId === current &&
          typeof state.nativeSetupAttachment === 'string' && !!state.nativeSetupAttachment &&
          state.nativeSetupAttachment === before?.nativeSetupAttachment;
        if (!matches(before) || !matches(after) || info.currentVersion !== '1.0.6' ||
            info.updatesSupported !== false || info.unsupportedReason !== 'disabled') return null;
        return { workspaces, current };
      })()`)
    } catch (error) {
      if (attempt === 24) throw error
    }
    if (!local) await new Promise(resolve => setTimeout(resolve, 500))
  }
  assert(local, 'Expected a verified packaged renderer and active local workspace')
  assertLocalAttachment(local.workspaces, { workspaceId: local.current, remoteServer: null }, local.current)
  const workspace = local.workspaces.find(item => item.id === local.current)
  assertChildPath(await realpath(process.env.HOME), await realpath(workspace.rootPath))
  await writeFile('/results/debugger-ok', '', { flag: 'wx' })
  await writeFile('/results/phase', 'local-attachment')
  const marker = `verify-${randomUUID()}`
  const session = await evaluate(`(async () => {
    return window.electronAPI.createSession(${JSON.stringify(workspace.id)}, { name: 'Installed Acceptance' });
  })()`)
  assert.equal(session?.workspaceId, workspace.id)
  assert(typeof session.id === 'string' && session.id.length > 0)
  assert.equal(await evaluate(`(async () => {
    await window.electronAPI.setSessionNotes(${JSON.stringify(session.id)}, ${JSON.stringify(`notes ${marker}`)});
    return true;
  })()`), true)
  const seed = { workspace, session, marker }
  const seedFile = '/results/seed-private.json'
  await writeFile(seedFile, JSON.stringify(seed), { flag: 'wx' })
  await main(['--mode', 'candidate', '--cdp-port', port, '--home', process.env.HOME,
    '--seed', seedFile, '--receipt', '/results/assertions.json',
    '--app-pid', appPid, '--app-exe', appExe, '--renderer-url', rendererUrl])
  // Nonpassing rows are expected with no authorized provider dispatch. The
  // outer runner validates and projects the receipt before sharing it.

}

const requiredIds = ['workspace.local-attachment', 'session.seeded-notes', ...blockedIds]

export function projectAssertions(receipt) {
  assert.equal(receipt.schema, 'muskeg-v106-installed-assertions/v1')
  assert.equal(receipt.mode, 'candidate')
  assert(Array.isArray(receipt.results) && receipt.results.length === requiredIds.length)
  return requiredIds.map(id => {
    const matches = receipt.results.filter(row => row?.id === id)
    assert.equal(matches.length, 1)
    const [{ status, path: probePath, observation }] = matches
    assert(['pass', 'fail', 'blocked'].includes(status))
    if (id.startsWith('provider.')) assert.equal(status, 'blocked')
    if (id === 'private.strict-refusal-no-dispatch') assert.notEqual(status, 'pass')
    if (status === 'pass') {
      const approvedPaths = [
        'renderer.electronAPI.getWorkspaces/switchWorkspace',
        'renderer.electronAPI.getWorkspaces/getWindowWorkspace/getTransportConnectionState',
        'renderer.electronAPI.getSessionMetadata/getSessionNotes',
        'renderer.electronAPI; local session.jsonl',
        'renderer.electronAPI; Privacy settings DOM',
      ]
      assert(approvedPaths.includes(probePath))
      assert.equal(observation?.criterion, id)
      assert.equal(observation?.scope, 'seeded-local-workspace')
      return { id, status, path: probePath, scope: observation.scope }
    }
    return { id, status }
  })
}

function windowsBlocked(harnessSha, sourceSha, observedPackageSha256, releaseRunId, releaseArtifactId, attempt, archiveDigest, sumsDigest) {
  console.log(JSON.stringify({
    schema: 'v106-installed-candidate/v1', status: 'blocked', phase: 'offline-host-qualification',
    cleanup: 'pass', platform: 'windows', harnessSha, evidenceClass: 'artifact-verified-only',
    binding: {
      kind: 'release-dry-run-binding', harnessSha, sourceSha, packageName: 'Muskeg-Hub-x64.exe',
      observedPackageSha256, releaseRunId, releaseArtifactId, releaseRunLatestAttempt: Number(attempt), archiveDigest, sumsDigest,
    },
    launchMode: 'not-started', containment: { status: 'blocked', method: 'unqualified-windows-host' },
    debugger: 'blocked', providerExecution: 'disabled', assertions: 'unavailable',
    results: requiredIds.map(id => ({ id, status: 'blocked' })),
  }, null, 2))
}

async function receipt(bindingPath, harnessSha, mode, phase, cleanup, containment, debuggerStatus, assertionsFile) {
  const binding = await readFile(bindingPath, 'utf8').then(JSON.parse).catch(() => null)
  const phases = ['package-binding', 'host-prerequisites', 'sandbox-setup', 'containment-check', 'private-display', 'package-launch',
    'debugger-witness', 'local-attachment', 'non-send-probes-complete']
  const assertions = await readFile(assertionsFile, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  let results = requiredIds.map(id => ({ id, status: 'blocked' }))
  let invalidAssertions = false
  let providerInventory = { status: 'blocked' }
  if (assertions !== null) {
    try {
      const parsed = JSON.parse(assertions)
      results = projectAssertions(parsed)
      const inventory = parsed.providerInventory
      const providers = ['codex', 'muse', 'antigravity']
      if (inventory?.status === 'pass' && inventory.counts &&
          providers.every(provider => Number.isSafeInteger(inventory.counts[provider]) &&
            inventory.counts[provider] >= 0 && inventory.counts[provider] <= 10000)) {
        providerInventory = { status: 'pass', scope: 'read-only-attachment-inventory',
          counts: Object.fromEntries(providers.map(provider => [provider, inventory.counts[provider]])) }
      }
    } catch { invalidAssertions = true }
  }
  console.log(JSON.stringify({
    schema: 'v106-installed-candidate/v1',
    status: cleanup !== 'pass' || !binding || invalidAssertions || results.some(row => row.status === 'fail') ? 'failed' : 'blocked',
    phase: phases.includes(phase) ? phase : 'sandbox-setup', cleanup,
    platform: 'linux', harnessSha, binding,
    evidenceClass: mode === 'direct-fuse' ? 'direct-fuse-candidate-probe' : 'extracted-package-rehearsal',
    launchMode: mode,
    containment: { status: containment, method: 'linux-private-loopback-pid-mount-ipc-user-namespaces' },
    debugger: debuggerStatus, providerExecution: 'disabled', providerInventory,
    assertions: invalidAssertions ? 'invalid' : assertions !== null ? 'verified-scope' : 'unavailable',
    results,
  }, null, 2))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [action, ...args] = process.argv.slice(2)
  if (action === 'binding') console.log(JSON.stringify(await bindPackage(...args)))
  else if (action === 'network' || action === 'network-child') await checkNetwork(action === 'network-child')
  else if (action === 'probe') await probe(...args)
  else if (action === 'receipt') await receipt(...args)
  else if (action === 'windows-blocked') windowsBlocked(...args)
  else throw new Error('Unknown candidate runner operation')
}
