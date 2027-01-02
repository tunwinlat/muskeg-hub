#!/usr/bin/env node
// Installed acceptance scaffold. Run only against a disposable local profile.
// Candidate requirements without supported observation seams remain blocked.
import { execFile } from 'node:child_process'
import { readFile, realpath, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { assertChildPath, assertLocalAttachment } from './windows-standalone-provider-smoke.mjs'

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
  const keys = ['mode', 'cdp-port', 'home', 'seed', 'receipt']
  if (args.length !== keys.length * 2) throw new Error('usage: --mode baseline|candidate --cdp-port PORT --home HOME --seed SEED --receipt RECEIPT')
  const values = {}
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i].startsWith('--') ? args[i].slice(2) : ''
    if (!keys.includes(key) || Object.hasOwn(values, key) || !args[i + 1]) throw new Error('invalid arguments')
    values[key] = args[i + 1]
  }
  if (!['baseline', 'candidate'].includes(values.mode) || !/^\d+$/.test(values['cdp-port']) || Number(values['cdp-port']) < 1024 || Number(values['cdp-port']) > 65535) throw new Error('invalid mode or port')
  return values
}

export async function checkLocal(port, home, seedFile, evaluate = async expression => {
  const { stdout } = await exec(process.execPath, [cdp, String(port), 'eval', expression], { timeout: 150000, maxBuffer: 1024 * 1024 })
  return JSON.parse(stdout)
}) {
  const seed = JSON.parse(await readFile(seedFile, 'utf8'))
  if (typeof seed.workspace?.id !== 'string' || !seed.workspace.id || typeof seed.workspace.rootPath !== 'string') throw new Error('seed lacks workspace ID or root')
  if (typeof seed.marker !== 'string' || !seed.marker || typeof seed.session?.id !== 'string' || !seed.session.id || seed.session.workspaceId !== seed.workspace.id || typeof seed.session.name !== 'string') throw new Error('seed lacks session evidence')
  const [homePath, workspacePath] = await Promise.all([realpath(home), realpath(seed.workspace.rootPath)])
  if (!(await stat(homePath)).isDirectory() || !(await stat(workspacePath)).isDirectory()) throw new Error('home and workspace must be directories')
  assertChildPath(homePath, workspacePath)
  const id = JSON.stringify(seed.workspace.id)
  const attachment = async () => {
    const expression = `(async () => { const a = window.electronAPI; const workspaces = await a.getWorkspaces(); const selected = await a.switchWorkspace(${id}); return {workspaces, selected}; })()`
    const { workspaces, selected } = await evaluate(expression)
    assertLocalAttachment(workspaces, selected, seed.workspace.id)
    const root = workspaces.find(w => w.id === seed.workspace.id).rootPath
    if (typeof root !== 'string' || await realpath(root) !== workspacePath) throw new Error('application workspace root differs from seeded root')
  }
  await attachment()
  let disclosure
  try {
    const sessionId = JSON.stringify(seed.session.id)
    const { metadata, notes } = await evaluate(`(async () => { const a = window.electronAPI; return { metadata: await a.getSessionMetadata(${sessionId}), notes: await a.getSessionNotes(${sessionId}) }; })()`)
    if (metadata?.id !== seed.session.id || metadata.workspaceId !== seed.workspace.id || metadata.name !== seed.session.name || notes !== `notes ${seed.marker}`) throw new Error('seeded session metadata or notes differ')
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

export async function main(args) {
  const options = parseArgs(args)
  let error
  let disclosure
  try { disclosure = await checkLocal(Number(options['cdp-port']), options.home, options.seed) }
  // Do not place local paths, renderer output, or process output in a shareable receipt.
  catch { error = 'Could not verify local attachment, workspace root, or seeded session.' }
  const results = makeResults(error, disclosure, options.mode)
  // Package identity and host provenance belong to the outer installed runner.
  const receipt = { schema: 'muskeg-v106-installed-assertions/v1', mode: options.mode, results }
  await writeFile(options.receipt, `${JSON.stringify(receipt, null, 2)}\n`, { flag: 'wx' })
  for (const result of results) console.log(`${result.status.toUpperCase()} ${result.id}: ${result.evidence}`)
  return exitCode(options.mode, results)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code }, error => { console.error(error.message); process.exitCode = 1 })
}
