import { describe, expect, it, test } from 'bun:test'
import { join } from 'node:path'

const script = join(import.meta.dir, '..', 'macos-distribution.sh')
const synthetic = {
  PATH: process.env.PATH,
  MACOS_SIGNING_TEAM_ID: 'ABCDEFGHIJ',
  CSC_LINK: 'placeholder',
  CSC_KEY_PASSWORD: 'test-password',
  APPLE_API_KEY_BASE64: 'placeholder',
  APPLE_API_KEY_ID: 'placeholder',
  APPLE_API_ISSUER: 'placeholder',
}

describe.skipIf(process.platform === 'win32')('protected macOS release preflight', () => {
  it.each([
    [{ MACOS_SIGNING_TEAM_ID: '' }, 'expected a valid MACOS_SIGNING_TEAM_ID'],
    [{ CSC_LINK: '' }, 'missing CSC_LINK'],
    [{ APPLE_API_KEY_BASE64: '' }, 'missing APPLE_API_KEY_BASE64'],
    [{}, 'protected signing is disabled'],
    [{ MACOS_SIGNING_ENABLED: 'true' }, 'CSC_LINK must be a base64 .p12'],
    [{ MACOS_SIGNING_ENABLED: 'true', CSC_LINK: 'A'.repeat(2052), APPLE_API_KEY_BASE64: 'key with spaces' },
      'expected a base64 Apple API key'],
  ] as const)('rejects invalid protected configuration %#', (overrides, expected) => {
    const result = Bun.spawnSync(['bash', script, 'sign', 'arm64'], {
      env: { ...synthetic, ...overrides },
    })
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain(expected)
    expect(result.stderr.toString()).not.toContain('test-password')
  })

  test('requires an explicit architecture and exact command arguments', () => {
    const result = Bun.spawnSync(['bash', script, 'sign', 'universal'], { env: synthetic })
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain('expected arm64 or x64')
  })
})
