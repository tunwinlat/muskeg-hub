import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./windows-standalone-provider-smoke.ps1', import.meta.url))
const invoke = sha => spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', script,
  '-Installer', 'unused-installer', '-ExpectedSha256', '0'.repeat(64),
  '-SourceSha', sha, '-EvidenceDir', 'unused-evidence'], { encoding: 'utf8', timeout: 15000 })

test('rejects malformed source SHA before any OS, installer or evidence access', () => {
  for (const value of ['abc', 'g'.repeat(40), '0'.repeat(41)]) {
    const result = invoke(value)
    assert.equal(result.error, undefined)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /SourceSha/i)
    assert.doesNotMatch(result.stderr, /PowerShell 7 on Windows is required|unused-installer/i)
  }
  // On non-Windows, a valid value reaches the platform refusal without touching paths.
  if (process.platform !== 'win32') {
    const result = invoke('AB'.repeat(20))
    assert.equal(result.error, undefined)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /PowerShell 7 on Windows is required/)
  }
})
