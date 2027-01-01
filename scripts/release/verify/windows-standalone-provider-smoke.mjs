#!/usr/bin/env node
// Narrow installed Pi acceptance: synthetic loopback provider, never a vendor account.
// The caller must launch the NSIS-installed app in a fresh isolated local profile.
import { execFile } from 'node:child_process'
import { readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { main as chat } from './mac-chat-loopback.mjs'

const run = promisify(execFile)
const cdp = fileURLToPath(new URL('./cdp.mjs', import.meta.url))

export function assertLocalAttachment(workspaces, selected, id) {
  if (!Array.isArray(workspaces) || workspaces.length === 0 ||
      workspaces.some(w => !w || w.remoteServer != null) ||
      workspaces.filter(w => w.id === id).length !== 1 ||
      selected?.workspaceId !== id || selected?.remoteServer !== null) {
    throw new Error('Expected a unique attached local workspace and no remote workspaces')
  }
}

export function assertChildPath(root, candidate, pathImpl = path) {
  const relative = pathImpl.relative(root, candidate)
  if (!relative || relative === '..' || relative.startsWith('..' + pathImpl.sep) || pathImpl.isAbsolute(relative)) {
    throw new Error('Workspace must be inside the isolated home')
  }
}

async function call(port, ...args) {
  const { stdout } = await run(process.execPath, [cdp, String(port), ...args], { timeout: 150000, maxBuffer: 1024 * 1024 })
  return stdout
}

async function assertWorkspace(port, seed, home) {
  if (!seed.workspace?.id || !seed.workspace?.rootPath) throw new Error('Seed lacks a workspace ID or root')
  const homePath = await realpath(home)
  const workspacePath = await realpath(seed.workspace.rootPath)
  if (!(await stat(workspacePath)).isDirectory()) throw new Error('Workspace root is not a directory')
  assertChildPath(homePath, workspacePath)
  const id = JSON.stringify(seed.workspace.id)
  const expression = `(async () => { const a = window.electronAPI; const workspaces = await a.getWorkspaces(); const selected = await a.switchWorkspace(${id}); return {workspaces, selected}; })()`
  const result = JSON.parse(await call(port, 'eval', expression))
  assertLocalAttachment(result.workspaces, result.selected, seed.workspace.id)
}

export async function main([portArg, phase, home, seedFile, receiptFile]) {
  const port = Number(portArg)
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || !['turn', 'verify'].includes(phase) || !home || !seedFile || !receiptFile) {
    throw new Error('usage: windows-standalone-provider-smoke.mjs PORT turn|verify HOME SEED RECEIPT')
  }
  if (phase === 'turn') await call(port, 'seed', seedFile, home)
  const seed = JSON.parse(await readFile(seedFile, 'utf8'))
  await assertWorkspace(port, seed, home)
  await chat([String(port), phase, seedFile, receiptFile])
  await assertWorkspace(port, seed, home)
  console.log(`PASS local attached workspace and synthetic Pi ${phase}`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1 })
}
