#!/usr/bin/env node
// Installed acceptance scaffold. Run only against a disposable local profile.
// Candidate requirements without supported observation seams remain blocked.
import { execFile } from 'node:child_process'
import { readFile, realpath, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { assertChildPath, assertLocalAttachment } from './windows-standalone-provider-smoke.mjs'
import { connectCandidate } from './v106-installed-acceptance-cdp.mjs'

const cdp = fileURLToPath(new URL('./cdp.mjs', import.meta.url))
const exec = promisify(execFile)

// These IDs are intentionally fixed: missing evidence cannot become an implicit pass.
export const candidateCriteria = Object.freeze([
  ...['codex', 'muse', 'antigravity'].flatMap(provider =>
    ['execute', 'permissions', 'cancellation'].map(action => `provider.${provider}.${action}`)),
  'private.warning.pointer', 'private.warning.keyboard', 'private.warning.touch',
  'private.acknowledgement', 'private.move', 'private.mixed-policies',
  'private.legacy-default', 'private.cli-file-disclosure',
  'private.unencrypted-session-disclosure', 'private.pin-restrictions',
  'private.strict-refusal-no-dispatch',
])
export const baselineCriteria = Object.freeze(['workspace.local-attachment', 'session.seeded-notes'])
const disclosureCriteria = new Set(['private.cli-file-disclosure', 'private.unencrypted-session-disclosure'])

export function makeResults(localError, disclosure, mode = 'baseline') {
  return [
    { id: 'workspace.local-attachment', status: localError ? 'fail' : 'pass', evidence: localError || 'Unique local workspace selected; no remote workspaces.' },
    { id: 'session.seeded-notes', status: localError ? 'blocked' : 'pass', evidence: localError ? 'Local preconditions or session check failed.' : 'Seeded session metadata and notes read through the local application API.' },
    ...candidateCriteria.map(id => {
      if (disclosureCriteria.has(id)) {
        const observed = disclosure != null && Object.hasOwn(disclosure, id) && disclosure[id] === true
        return { id, status: observed ? 'pass' : mode === 'candidate' ? 'fail' : 'blocked', evidence: observed ? 'Exact disclosure text was visible in Privacy settings.' : 'Privacy settings disclosure was not observed.' }
      }
      return { id, status: 'blocked', evidence: 'Installed candidate assertion and supported observation seam not yet implemented.' }
    }),
  ]
}

export function exitCode(mode, results) {
  if (!['baseline', 'candidate'].includes(mode)) throw new Error('invalid mode')
  const required = [...baselineCriteria, ...candidateCriteria]
  if (!Array.isArray(results) || results.length !== required.length || required.some(id => results.filter(result => result?.id === id).length !== 1) || results.some(result => !['pass', 'fail', 'blocked'].includes(result.status) || typeof result.evidence !== 'string' || !result.evidence.trim())) return 1
  if (results.some(result => result.status === 'fail')) return 1
  if (results.some(result => baselineCriteria.includes(result.id) && result.status !== 'pass')) return 1
  return mode === 'candidate' && results.some(result => result.status !== 'pass') ? 1 : 0
}

export function parseArgs(args) {
  const required = ['mode', 'cdp-port', 'home', 'seed', 'receipt']
  const keys = [...required, 'app-pid', 'app-exe', 'renderer-url']
  if (args.length % 2 || args.length < required.length * 2) throw new Error('usage: --mode baseline|candidate --cdp-port PORT --home HOME --seed SEED --receipt RECEIPT')
  const values = {}
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i].startsWith('--') ? args[i].slice(2) : ''
    if (!keys.includes(key) || Object.hasOwn(values, key) || !args[i + 1]) throw new Error('invalid arguments')
    values[key] = args[i + 1]
  }
  if (required.some(key => !values[key])) throw new Error('missing required argument')
  if (values['app-pid'] && (!/^[1-9][0-9]*$/.test(values['app-pid']) || !Number.isSafeInteger(Number(values['app-pid'])))) throw new Error('invalid app pid')
  if (!['baseline', 'candidate'].includes(values.mode) || !/^\d+$/.test(values['cdp-port']) || Number(values['cdp-port']) < 1024 || Number(values['cdp-port']) > 65535) throw new Error('invalid mode or port')
  return values
}

export async function checkLocal(port, home, seedFile, evaluate = async expression => {
  const { stdout } = await exec(process.execPath, [cdp, String(port), 'eval', expression], { timeout: 150000, maxBuffer: 1024 * 1024 })
  return JSON.parse(stdout)
}, mode = 'baseline') {
  const seed = JSON.parse(await readFile(seedFile, 'utf8'))
  if (typeof seed.workspace?.id !== 'string' || !seed.workspace.id || typeof seed.workspace.rootPath !== 'string') throw new Error('seed lacks workspace ID or root')
  if (typeof seed.marker !== 'string' || !seed.marker || typeof seed.session?.id !== 'string' || !seed.session.id || seed.session.workspaceId !== seed.workspace.id || typeof seed.session.name !== 'string') throw new Error('seed lacks session evidence')
  const [homePath, workspacePath] = await Promise.all([realpath(home), realpath(seed.workspace.rootPath)])
  if (!(await stat(homePath)).isDirectory() || !(await stat(workspacePath)).isDirectory()) throw new Error('home and workspace must be directories')
  assertChildPath(homePath, workspacePath)
  const id = JSON.stringify(seed.workspace.id)
  let attachmentRevision
  const attachment = async () => {
    const expression = mode === 'candidate'
      ? `(async () => {
        const a = window.electronAPI;
        const before = await a.getTransportConnectionState();
        const workspaces = await a.getWorkspaces();
        const current = await a.getWindowWorkspace();
        const after = await a.getTransportConnectionState();
        const matches = state => state?.mode === 'local' && state.status === 'connected' &&
          state.nativeSetupWorkspaceId === ${id} && typeof state.nativeSetupAttachment === 'string' &&
          !!state.nativeSetupAttachment && state.nativeSetupAttachment === before?.nativeSetupAttachment;
        if (current !== ${id} || !matches(before) || !matches(after)) return { workspaces };
        return { workspaces, selected: { workspaceId: current, remoteServer: null }, revision: after.nativeSetupAttachment };
      })()`
      : `(async () => { const a = window.electronAPI; const workspaces = await a.getWorkspaces(); const selected = await a.switchWorkspace(${id}); return {workspaces, selected}; })()`
    const { workspaces, selected, revision } = await evaluate(expression)
    assertLocalAttachment(workspaces, selected, seed.workspace.id)
    if (mode === 'candidate') {
      if (!revision || (attachmentRevision !== undefined && attachmentRevision !== revision)) throw new Error('Local attachment revision changed')
      attachmentRevision = revision
    }
    const root = workspaces.find(w => w.id === seed.workspace.id).rootPath
    if (typeof root !== 'string' || await realpath(root) !== workspacePath) throw new Error('application workspace root differs from seeded root')
  }
  await attachment()
  let disclosure
  try {
    const sessionId = JSON.stringify(seed.session.id)
    const { metadata, notes } = await evaluate(`(async () => { const a = window.electronAPI; return { metadata: await a.getSessionMetadata(${sessionId}), notes: await a.getSessionNotes(${sessionId}) }; })()`)
    if (metadata?.id !== seed.session.id || metadata.workspaceId !== seed.workspace.id || metadata.name !== seed.session.name || notes !== `notes ${seed.marker}`) throw new Error('seeded session metadata or notes differ')
    if (mode === 'candidate') return
    // The partial UI contract defines these exact English strings. Scroll each into view
    // before checking its rendered bounds; never infer visibility from hidden DOM text.
    try {
      disclosure = await evaluate(`(async () => {
      await window.electronAPI.openUrl('muskeghub://settings/privacy');
      const texts = {
        'private.cli-file-disclosure': 'The PIN hides Private sessions in the app. A CLI or other process running as the same user can directly access their files.',
        'private.unencrypted-session-disclosure': 'Private sessions remain on disk unencrypted. Copies of their files remain wherever they were saved.'
      };
      const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
      let found;
      for (let i = 0; i < 30; i++) {
        found = Object.fromEntries(Object.entries(texts).map(([id, text]) => [id, [...document.querySelectorAll('p, div, span')].find(el => el.textContent.trim() === text && ![...el.children].some(child => child.textContent.trim() === text))]));
        if (Object.values(found).every(Boolean)) break;
        await wait(200);
      }
      const result = {};
      for (const [id, el] of Object.entries(found)) {
        if (!el) { result[id] = false; continue; }
        el.scrollIntoView({block: 'center'}); await wait(100);
        const rect = el.getBoundingClientRect(), style = getComputedStyle(el);
        const hit = document.elementFromPoint((rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2);
        result[id] = style.display !== 'none' && style.visibility === 'visible' && rect.width > 0 && rect.height > 0 && rect.top >= 0 && rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth && !!hit && (hit === el || el.contains(hit));
      }
      return result;
    })()`)
    } catch {
      // A failed disclosure probe must not overwrite the independent baseline checks.
      disclosure = undefined
    }
  } finally {
    await attachment()
  }
  return disclosure
}

// Probe rows are scoped to their owning module and criterion. Missing or malformed
// evidence stays blocked; a refusal is a pass only when the probe proves its control.
export function applyProbeRows(results, rows, allowed) {
  if (!Array.isArray(rows)) return results
  const counts = new Map()
  for (const row of rows) counts.set(row?.id, (counts.get(row?.id) ?? 0) + 1)
  return results.map(previous => {
    if (!allowed.includes(previous.id) || counts.get(previous.id) !== 1) return previous
    const row = rows.find(item => item?.id === previous.id)
    if (!['pass', 'fail', 'blocked'].includes(row.status) || typeof row.evidence !== 'string' || !row.evidence.trim()) return previous
    if (row.status !== 'blocked' && (typeof row.path !== 'string' || !row.path.trim() || !row.observation || typeof row.observation !== 'object' || Array.isArray(row.observation) || row.observation.criterion !== row.id)) return previous
    if (row.id === 'private.strict-refusal-no-dispatch' && row.status === 'pass' && !(row.observation.control === 'working' && row.observation.refusal === 'private-policy' && row.observation.dispatchCount === 0)) return previous
    return { id: row.id, status: row.status, evidence: row.evidence, ...(row.path ? { path: row.path } : {}), ...(row.observation ? { observation: row.observation } : {}) }
  })
}

// The copy is the exact 1.0.6 English product contract. Both the label and its
// description must be visibly rendered in the same Privacy settings row.
export const disclosureExpectations = Object.freeze({
  'private.cli-file-disclosure': { label: 'Access on the workspace host', description: 'The PIN hides Private sessions in the app. A CLI or other process running as the workspace host’s user can directly access their files.' },
  'private.unencrypted-session-disclosure': { label: 'Session files', description: 'Private sessions remain on disk unencrypted. Copies of their files remain wherever they were saved.' },
})

export async function probeDisclosureRows(cdp, workspaceId) {
  const blocked = (evidence = 'Privacy settings and the visible disclosure could not be verified.') => Object.keys(disclosureExpectations).map(id => ({ id, status: 'blocked', evidence }))
  let states
  try {
    await cdp.evaluate(`(async () => { await window.electronAPI.openInternalDeepLink('muskeghub://settings/privacy'); return true; })()`)
    states = await cdp.evaluate(`(async () => {
      const expected = ${JSON.stringify(disclosureExpectations)};
      const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
      let sections = [];
      for (let i = 0; i < 40; i++) {
        const titles = [...document.querySelectorAll('h2')].filter(el => el.textContent.trim() === 'Privacy');
        sections = [...document.querySelectorAll('section')].filter(section => [...section.querySelectorAll('h3')].some(el => el.textContent.trim() === 'Private data on the workspace host'));
        if (titles.length === 1 && sections.length === 1) break;
        sections = []; await wait(200);
      }
      if (sections.length !== 1) return { failure: 'settings-page-unobserved' };
      const visible = async el => {
        el.scrollIntoView({ block: 'center', inline: 'nearest' }); await wait(100);
        const rect = el.getBoundingClientRect(), style = getComputedStyle(el);
        const x = (rect.left + rect.right) / 2, y = (rect.top + rect.bottom) / 2;
        const hit = document.elementFromPoint(x, y);
        return style.display !== 'none' && style.visibility === 'visible' && Number(style.opacity) > 0 && rect.width > 0 && rect.height > 0 && rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight && !!hit && (hit === el || el.contains(hit));
      };
      const rows = [...sections[0].querySelectorAll('[data-layout="settings-row"]')];
      const result = {};
      for (const [id, item] of Object.entries(expected)) {
        const matches = rows.filter(row => row.firstElementChild?.children?.[0]?.textContent.trim() === item.label);
        if (matches.length !== 1) { result[id] = 'row-unavailable'; continue; }
        const row = matches[0], group = row.firstElementChild, label = group.children[0], description = group.children[1];
        if (!description) { result[id] = 'description-unavailable'; continue; }
        if (!(await visible(label))) { result[id] = 'label-not-visible'; continue; }
        if (!(await visible(description))) { result[id] = 'description-not-visible'; continue; }
        result[id] = description.textContent.trim() === item.description ? 'pass' : 'fail';
      }
      return result;
    })()`)
  } catch (error) {
    const message = error?.message
    return blocked(message === 'CDP timeout' ? 'CDP timed out while observing Privacy settings.' : message === 'renderer evaluation failed' ? 'Renderer evaluation failed while observing Privacy settings.' : 'The pinned CDP observation was unavailable.')
  }
  if (!states || typeof states !== 'object' || Array.isArray(states)) return blocked()
  const reasons = { 'route-api-unavailable': 'Internal settings navigation API unavailable.', 'navigation-rejected': 'Internal settings navigation was rejected.', 'settings-page-unobserved': 'Privacy settings page or host-data section was not observed.', 'row-unavailable': 'The labeled settings row was missing or ambiguous.', 'description-unavailable': 'The labeled settings row had no description.', 'label-not-visible': 'The settings row label was not visibly hit-testable.', 'description-not-visible': 'The settings row description was not visibly hit-testable.' }
  return Object.keys(disclosureExpectations).map(id => {
    const state = Object.hasOwn(states, id) ? states[id] : states.failure
    const status = state === 'pass' || state === 'fail' ? state : 'blocked'
    return { id, status, evidence: status === 'pass' ? 'The exact labeled Privacy disclosure was visible in its settings row.' : status === 'fail' ? 'The visible labeled Privacy disclosure differed from the expected text.' : reasons[state] ?? 'Privacy settings and the visible disclosure could not be verified.', ...(status === 'blocked' ? {} : { path: 'renderer.electronAPI; Privacy settings DOM', observation: { criterion: id, scope: 'seeded-local-workspace' } }) }
  })
}

// The inventory is supplemental context, never a provider acceptance criterion.
export async function collectCandidateProbes(results, { cdp, seed, home }) {
  const context = { cdp, evaluate: cdp.evaluate, seed, home, workspaceId: seed?.workspace?.id }
  let providerInventory = { status: 'blocked', evidence: 'Provider inventory was unavailable.' }
  for (const [moduleName, exportName, prefix] of [
    ['./v106-installed-acceptance-privacy.mjs', 'probePrivacy', 'private.'],
    ['./v106-installed-acceptance-providers.mjs', 'probeProviders', 'provider.'],
  ]) {
    try {
      const probe = (await import(moduleName))[exportName]
      if (typeof probe !== 'function') continue
      const output = await probe(context)
      const rows = Array.isArray(output) ? output : output?.results
      results = applyProbeRows(results, rows, candidateCriteria.filter(id => id.startsWith(prefix)))
      if (prefix === 'provider.' && output && !Array.isArray(output)) {
        const item = output.observation
        const counts = item?.counts
        if (item?.status === 'pass' && counts && Object.keys(counts).length === 3 && ['codex', 'muse', 'antigravity'].every(key => Number.isSafeInteger(counts[key]) && counts[key] >= 0 && counts[key] <= 10000)) {
          providerInventory = { status: 'pass', evidence: 'Read-only inventory on the attached workspace; counts do not establish provider readiness.', counts: { codex: counts.codex, muse: counts.muse, antigravity: counts.antigravity } }
        }
      }
    } catch { /* unavailable fixture or probe failure is blocked, never a pass */ }
  }
  try {
    const disclosureRows = await probeDisclosureRows(cdp, seed?.workspace?.id)
    results = applyProbeRows(results, disclosureRows, Object.keys(disclosureExpectations))
  } catch { /* A missing route or visible control stays blocked. */ }
  return { results, providerInventory }
}

export async function main(args) {
  const options = parseArgs(args)
  let error
  let disclosure
  let cdpClient
  let providerInventory
  let ownershipBlocked = false
  if (options.mode === 'candidate') {
    try { cdpClient = await connectCandidate({ port: Number(options['cdp-port']), appPid: Number(options['app-pid']), appExe: options['app-exe'], rendererUrl: options['renderer-url'] }) }
    catch { ownershipBlocked = true }
  }
  if (!ownershipBlocked) {
    try { disclosure = await checkLocal(Number(options['cdp-port']), options.home, options.seed, cdpClient?.evaluate, options.mode) }
    catch { error = 'Could not verify local attachment, workspace root, or seeded session.' }
  }
  let results = makeResults(error, disclosure, options.mode)
  if (options.mode === 'candidate' && error) results = results.map(row => candidateCriteria.includes(row.id) ? { id: row.id, status: 'blocked', evidence: 'Local application setup could not be verified.' } : row)
  if (ownershipBlocked) results = results.map(row => ({ id: row.id, status: 'blocked', evidence: 'Candidate process, listener and packaged renderer ownership could not be verified.' }))
  if (options.mode === 'candidate' && !ownershipBlocked && !error) {
    results = results.map(row => baselineCriteria.includes(row.id) ? { ...row, path: row.id === 'workspace.local-attachment' ? 'renderer.electronAPI.getWorkspaces/getWindowWorkspace/getTransportConnectionState' : 'renderer.electronAPI.getSessionMetadata/getSessionNotes', observation: { criterion: row.id, scope: 'seeded-local-workspace' } } : row)
    // Old disclosure booleans do not carry per-path provenance; candidate probes replace them.
    results = results.map(row => candidateCriteria.includes(row.id) ? { id: row.id, status: 'blocked', evidence: 'Candidate observation unavailable.' } : row)
    const seed = JSON.parse(await readFile(options.seed, 'utf8'))
    const observed = await collectCandidateProbes(results, { cdp: cdpClient, seed, home: options.home })
    results = observed.results
    providerInventory = observed.providerInventory
  }
  const receipt = { schema: 'muskeg-v106-installed-assertions/v1', mode: options.mode, results, ...(options.mode === 'candidate' ? { qualification: 'not-established-by-assertion-entry', ...(providerInventory ? { providerInventory } : {}), transport: 'WebSocket receive size checked after Node assembles a message; trusted offline package and runner memory limit required.' } : {}) }
  await writeFile(options.receipt, `${JSON.stringify(receipt, null, 2)}\n`, { flag: 'wx' })
  for (const result of results) console.log(`${result.status.toUpperCase()} ${result.id}: ${result.evidence}`)
  // A caller-supplied target is insufficient to prove source provenance, offline
  // containment or the installed normal route. Only the outer runner may report
  // a qualified verdict; this entry therefore never returns a candidate pass.
  return options.mode === 'candidate' ? 1 : exitCode(options.mode, results)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code }, error => { console.error(error.message); process.exitCode = 1 })
}
