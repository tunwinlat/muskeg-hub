import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdtempSync } from 'node:fs'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const [, , resources, role] = process.argv
assert.equal(process.platform, 'win32')
assert.equal(role, 'synthetic')
const cwd = mkdtempSync(join(tmpdir(), 'qa-direct-probe-'))
const scope = { cwd, env: { SystemRoot: process.env.SystemRoot }, windowsHide: true }
for (const version of ['1.0.0', '2.0.0']) {
  const exe = join(cwd, `staged-${version}.exe`)
  copyFileSync(join(resources, `settings-provider-${version}.exe`), exe)
  chmodSync(exe, 0o500)
  const versionText = execFileSync(exe, ['--version'], { ...scope, timeout: 8000, encoding: 'utf8' }).trim()
  assert.equal(versionText, version)
  console.log(`PASS fixture ${version} direct read-only --version exit 0 and exact version token`)
  for (const provider of ['antigravity', 'muse']) {
    const child = spawn(exe, [provider, 'hold', join(cwd, 'unused-account'), join(cwd, 'unused-event')], scope)
    const ended = once(child, 'close').catch(() => [])
    child.stderr.resume()
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    async function request(id, method, params) {
      await new Promise((resolve, reject) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n',
        error => error ? reject(error) : resolve()))
      let timer
      try {
        const { value, done } = await Promise.race([lines.next(), new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Fixture ${provider} did not respond to ${method} on its open stdin pipe`)), 7000)
        })])
        assert.equal(done, false, `Fixture ${provider} closed stdout during ${method}`)
        const envelope = JSON.parse(value)
        assert.equal(envelope.jsonrpc, '2.0')
        assert.equal(envelope.id, id)
        return envelope
      } finally {
        clearTimeout(timer)
      }
    }
    try {
      const handshake = await request(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} })
      if (provider === 'muse') {
        assert.equal(handshake.result.experimentalApi, true)
        assert.deepEqual((await request(2, 'account/read', {})).result, { state: 'loggedOut', credentialRequired: true })
      } else {
        assert.equal(handshake.result.protocolVersion, 1)
        assert.equal((await request(2, 'session/new', { cwd: '/tmp', mcpServers: [] })).error.code, -32000)
      }
      child.stdin.end()
      assert.equal((await ended)[0], 0)
      console.log(`PASS fixture ${version} direct ${provider} stdio status, clean exit`)
    } catch (error) {
      if (!child.killed && child.exitCode === null) child.kill()
      const [exitCode, signal] = await ended
      console.log(JSON.stringify({ version, provider, check: error.message, exitCode, signal }))
      process.exitCode = 1
    }
  }
}
