import { closeSync, constants, fsyncSync, lstatSync, openSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { isSessionRecoverySidecar, readSessionHeader } from '@craft-agent/shared/sessions'

const FLOOR = '.private-policy-used'
const DERIVED = '.private-policy-derived'

/** Permanent conservative floor: never remove it as part of PIN disable or session deletion. */
export function markPrivatePolicyUsed(root: string): void {
  markDurable(root, FLOOR)
}

/** A source with a published copy cannot later be moved into the new policy lane. */
export function markSourceDerived(root: string): void { markDurable(root, DERIVED) }
export function hasSourceDerived(root: string): boolean {
  try { lstatSync(join(root, DERIVED)); return true }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
}

function markDurable(root: string, name: string): void {
  const file = join(root, name)
  let fd: number | undefined
  try {
    fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
    fsyncSync(fd)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    if (!lstatSync(file).isFile()) throw new Error('Private policy floor is unavailable')
  } finally { if (fd !== undefined) closeSync(fd) }
  // If the platform cannot durably synchronize the directory, refuse activation.
  const dir = openSync(root, constants.O_RDONLY)
  try { fsyncSync(dir) } finally { closeSync(dir) }
}

/** Include unloaded and recovery headers when deciding whether a PIN can be removed. */
export function workspaceHasPrivatePolicyEvidence(root: string, strictUnknown: boolean): boolean {
  try { lstatSync(join(root, FLOOR)); return true }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  let dirs
  try { dirs = readdirSync(join(root, 'sessions'), { withFileTypes: true }) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
  for (const dir of dirs) {
    if (!dir.isDirectory()) { if (strictUnknown && dir.isSymbolicLink()) return true; continue }
    const path = join(root, 'sessions', dir.name)
    for (const name of readdirSync(path)) {
      if (name !== 'session.jsonl' && !isSessionRecoverySidecar(name)) continue
      const header = readSessionHeader(join(path, name), { requireComplete: true })
      if (!header) { if (strictUnknown) return true; continue }
      if (Object.hasOwn(header, 'privacyMode')) return true
    }
  }
  return false
}
