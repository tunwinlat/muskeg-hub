#!/usr/bin/env node
// Exercise packaged renderer -> file RPC with exclusively synthetic files.
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

export async function fileSmoke(api, paths) {
  const marker = 'synthetic file smoke marker\n'
  if (await api.readFile(paths.allowed) !== marker) throw new Error('allowed file content mismatch')
  for (const [label, path] of [['protected', paths.protected], ['protected symlink', paths.link]]) {
    let refused = false
    try { await api.readFile(path) } catch (error) { refused = /protected|denied|sensitive/i.test(String(error)) }
    if (!refused) throw new Error(`${label} read was not refused as protected`)
  }
  let missing = false
  try { await api.readFile(paths.missing) } catch { missing = true }
  if (!missing) throw new Error('missing file unexpectedly readable')
  if (await api.readFile(paths.allowed) !== marker) throw new Error('allowed file failed after refused reads')
  return { allowed: true, protected: true, symlink: true, missing: true, recovery: true }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , port, home] = process.argv
  if (!port || !home) throw new Error('usage: mac-file-smoke.mjs PORT SYNTHETIC_HOME')
  const paths = { allowed: join(home, 'smoke-readable.txt'), protected: join(home, '.ssh', 'config'),
    link: join(home, 'smoke-protected-link'), missing: join(home, 'smoke-missing.txt') }
  const expression = `(${fileSmoke.toString()})(a, ${JSON.stringify(paths)})`
  execFileSync(process.execPath, [fileURLToPath(new URL('./cdp.mjs', import.meta.url)), port, 'eval', expression], { stdio: 'inherit' })
}
