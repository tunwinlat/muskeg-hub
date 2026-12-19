/**
 * fs/promises shim — not available in browser.
 *
 * Shared code (e.g. utils/atomic-replace.ts) imports named exports from
 * 'node:fs/promises', so every name it uses must exist here or the Rollup
 * build fails on a missing export. Anything that writes or replaces files
 * throws rather than silently succeeding, so a renderer code path that
 * wrongly reaches it fails loudly instead of losing data.
 */
const unavailable = (): never => { throw new Error('fs.promises not available in browser') }

export const readFile = async () => unavailable()
export const writeFile = async () => unavailable()
export const mkdir = async () => {}
export const readdir = async () => []
export const stat = async () => unavailable()
export const lstat = async () => unavailable()
export const access = async () => unavailable()
export const open = async () => unavailable()
export const chmod = async () => unavailable()
export const rm = async () => {}
export const unlink = async () => {}
export const rename = async () => unavailable()
export const copyFile = async () => {}
export default { readFile, writeFile, mkdir, readdir, stat, lstat, access, open, chmod, rm, unlink, rename, copyFile }
