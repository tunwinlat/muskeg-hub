import { expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { antigravity } from './antigravity.ts'
import { probeManagedProtocol } from './managed-protocol-probe.ts'
import { nativeEnvironment, retire } from './process.ts'

function fixture(expectedCwd: string, mode: 'signed-out' | 'bad' | 'stall') {
  return spawn(process.execPath, ['-e', `
    const expected = ${JSON.stringify(expectedCwd)}
    const mode = ${JSON.stringify(mode)}
    let buffer = ''
    process.stdin.on('data', chunk => {
      buffer += chunk
      for (;;) {
        const n = buffer.indexOf('\\n')
        if (n < 0) break
        const req = JSON.parse(buffer.slice(0, n)); buffer = buffer.slice(n + 1)
        if (mode === 'stall') continue
        const result = req.method === 'initialize' ? {protocolVersion: 1} : undefined
        const error = req.method === 'session/new' && req.params.cwd === expected && mode === 'signed-out'
          ? {code: -32000, message: 'fixture'} : {code: -32601, message: 'fixture'}
        console.log(JSON.stringify({jsonrpc:'2.0', id:req.id, ...(result ? {result} : {error})}))
      }
    })
  `], { stdio: 'pipe', env: nativeEnvironment() })
}

test('managed protocol probe uses the launcher-scoped path and rejects incompatible responses', async () => {
  const cwd = 'C:\\scope\\workspace'
  await probeManagedProtocol({ child: fixture(cwd, 'signed-out'), cwd }, antigravity, new AbortController().signal, retire)
  await expect(probeManagedProtocol({ child: fixture(cwd, 'signed-out'), cwd: '/tmp' }, antigravity,
    new AbortController().signal, retire)).rejects.toThrow('Unsupported native runtime protocol')
  const child = fixture(cwd, 'bad')
  await expect(probeManagedProtocol({ child, cwd }, antigravity, new AbortController().signal, retire))
    .rejects.toThrow('Unsupported native runtime protocol')
  expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
})

test('managed protocol probe aborts and drains its child', async () => {
  const child = fixture('/scoped', 'stall')
  const controller = new AbortController()
  const pending = probeManagedProtocol({ child, cwd: '/scoped' }, antigravity, controller.signal, retire)
  controller.abort()
  await expect(pending).rejects.toThrow()
  expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
})
