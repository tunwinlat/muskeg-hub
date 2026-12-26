import { describe, expect, it, test } from 'bun:test'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const script = join(import.meta.dir, '..', 'macos-distribution.sh')
const synthetic = {
  PATH: process.env.PATH,
  MACOS_EXPECTED_VERSION: '1.2.3',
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

  it.each(['', 'v1.2.3', '1.02.3', '1.2.3-rc.1', '1.2.3\n'])('rejects invalid version %j in both modes', (version) => {
    for (const args of [['sign', 'arm64'], ['verify', 'arm64', '/unused']]) {
      const result = Bun.spawnSync(['bash', script, ...args], {
        env: { ...synthetic, MACOS_EXPECTED_VERSION: version },
      })
      expect(result.exitCode).toBe(1)
      expect(result.stderr.toString()).toContain('expected a stable X.Y.Z MACOS_EXPECTED_VERSION')
    }
  })
})

function runFixture(action: 'sign' | 'verify', overrides: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'macos-distribution-test-'))
  const bin = join(root, 'bin')
  const scratch = join(root, 'tmp')
  const electron = join(root, 'apps', 'electron')
  const fixtureScript = join(electron, 'scripts', 'macos-distribution.sh')
  const release = join(electron, 'release')
  const log = join(root, 'commands')
  const builder = join(root, 'node_modules', '.bin')
  function mock(path: string, body: string) {
    writeFileSync(path, '#!/bin/bash\nset -eu\n' + body, { mode: 0o700 })
  }
  try {
    for (const directory of [bin, scratch, join(electron, 'scripts'), release, builder]) {
      mkdirSync(directory, { recursive: true })
    }
    copyFileSync(script, fixtureScript)
    writeFileSync(log, '')
    for (const ext of ['dmg', 'zip']) writeFileSync(join(release, 'Muskeg-Hub-arm64.' + ext), '')
    mock(join(bin, 'uname'), 'case "$1" in -s) echo Darwin;; -m) echo arm64;; esac')
    mock(join(bin, 'base64'), 'cat')
    mock(join(bin, 'openssl'), 'if [[ "$1" == rand ]]; then echo fake-keychain-password; fi')
    mock(join(bin, 'security'), `
echo "security $1" >> "$LOG"
case "$1" in
    create-keychain) touch "$4";;
    unlock-keychain|set-key-partition-list) ;;
    lock-keychain) [[ "$2" == "$TMPDIR"/muskeg-sign.*/credentials/signing.keychain-db ]];;
    import) [[ "$FAIL_AT" != import ]] || exit 81;;
    delete-keychain)
        [[ "$2" == "$TMPDIR"/muskeg-sign.*/credentials/signing.keychain-db ]]
        [[ "$FAIL_AT" != delete ]] || exit 82
        rm "$2";;
    *) exit 80 ;;
esac`)
    mock(join(builder, 'electron-builder'), `
echo builder >> "$LOG"
[[ "$CSC_KEYCHAIN" == "$TMPDIR"/muskeg-sign.*/credentials/signing.keychain-db ]]
[[ -f "$CSC_KEYCHAIN" && -f "$APPLE_API_KEY" ]]
[[ ! -e "$(dirname "$APPLE_API_KEY")/identity.p12" ]]
if env | cut -d= -f1 | grep -Eq '^(CSC_LINK|CSC_KEY_PASSWORD|APPLE_API_KEY_BASE64)$'; then
    exit 85
fi
[[ "$FAIL_AT" != builder ]]`)
    mock(join(bin, 'codesign'), 'printf "(runtime)\\nTimestamp=fixture\\nCDHash=fixture\\n"')
    mock(join(bin, 'xcrun'), `
echo "xcrun $1" >> "$LOG"
[[ "$1" != notarytool || "$FAIL_AT" != notarytool ]]`)
    mock(join(bin, 'plutil'), `
case "$2" in
    status) printf Accepted ;;
    CFBundleShortVersionString)
        case "$9" in
            */mount/*) printf '%s' "$DMG_VERSION" ;;
            */zip/*) printf '%s' "$ZIP_VERSION" ;;
        esac ;;
    *) exit 83 ;;
esac`)
    mock(join(bin, 'spctl'), 'exit 0')
    mock(join(bin, 'hdiutil'), `
echo "hdiutil $1 \$\{2:-\}" >> "$LOG"
case "$1" in
    attach)
        [[ ! -e "$6/../credentials" ]]
        mkdir -p "$6/Muskeg Hub.app/Contents"
        [[ "$FAIL_AT" != attach ]];;
    detach) [[ "$FAIL_AT" != detach ]];;
    *) exit 84 ;;
esac`)
    mock(join(bin, 'ditto'), 'mkdir -p "$4/Muskeg Hub.app/Contents"')
    mock(join(bin, 'lipo'), 'echo arm64')
    mock(join(bin, 'python3'), 'exit 0')
    mock(join(bin, 'bun'), 'exit 0')
    const result = Bun.spawnSync(['bash', fixtureScript, action, 'arm64', ...(action === 'verify' ? [release] : [])], {
      env: {
        ...synthetic,
        PATH: bin + ':/usr/bin:/bin',
        TMPDIR: scratch,
        LOG: log,
        FAIL_AT: '',
        MACOS_SIGNING_ENABLED: 'true',
        CSC_LINK: 'A'.repeat(2052),
        APPLE_API_KEY_BASE64: 'QUJD',
        APPLE_API_ISSUER: '00000000-0000-0000-0000-000000000000',
        DMG_VERSION: '1.2.3',
        ZIP_VERSION: '1.2.3',
        ...overrides,
      },
    })
    const leftovers = readdirSync(scratch).flatMap((directory) => readdirSync(join(scratch, directory)))
    return { exitCode: result.exitCode, stderr: result.stderr.toString(), commands: readFileSync(log, 'utf8'), leftovers }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe.skipIf(process.platform === 'win32')('protected macOS release isolation', () => {
  it.each(['import', 'builder', 'delete'])('removes temporary credentials after %s failure', (step) => {
    const result = runFixture('sign', { FAIL_AT: step })
    expect(result.exitCode).not.toBe(0)
    expect(result.commands).toContain('security delete-keychain\n')
    if (step === 'delete') expect(result.commands).toContain('security lock-keychain\n')
    expect(result.commands).not.toContain('xcrun notarytool')
    expect(result.leftovers).toEqual([])
  })

  test('preserves only the mount after both detach attempts fail', () => {
    const result = runFixture('sign', { FAIL_AT: 'detach' })
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('disk image detach failed')
    expect(result.commands).toContain('hdiutil detach -force\n')
    expect(result.leftovers).toEqual(['mount'])
  })

  test('deletes the Apple key when DMG notarization fails', () => {
    const result = runFixture('sign', { FAIL_AT: 'notarytool' })
    expect(result.exitCode).toBe(1)
    expect(result.commands).toContain('security delete-keychain\nxcrun notarytool\n')
    expect(result.leftovers).toEqual([])
  })

  test('attempts detach when attach fails after mounting', () => {
    const result = runFixture('sign', { FAIL_AT: 'attach' })
    expect(result.exitCode).toBe(1)
    expect(result.commands).toContain('hdiutil detach ')
    expect(result.leftovers).toEqual([])
  })

  it.each([
    { DMG_VERSION: '1.2.4', ZIP_VERSION: '1.2.4' },
    { DMG_VERSION: '1.2.4', ZIP_VERSION: '1.2.3' },
    { DMG_VERSION: '1.2.3', ZIP_VERSION: '1.2.4' },
    { DMG_VERSION: '1.2.3', ZIP_VERSION: '1.2.3\n' },
  ])('rejects a bundle version mismatch %#', (versions) => {
    for (const action of ['sign', 'verify'] as const) {
      const result = runFixture(action, versions)
      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain('app version does not match MACOS_EXPECTED_VERSION')
      expect(result.leftovers).toEqual([])
    }
  })

  test('accepts two bundles with the trusted version', () => {
    expect(runFixture('sign').exitCode).toBe(0)
    expect(runFixture('verify').exitCode).toBe(0)
  })
})
