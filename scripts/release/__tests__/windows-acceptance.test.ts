import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { checkReceipt, RECEIPT_NAMESPACE, REQUIRED_CHECKS, verifyReceipt } from '../windows-acceptance'

const candidate = {
  repository: 'example/project',
  commit: 'a'.repeat(40),
  runId: '1234567',
  sumsSha256: 'b'.repeat(64),
  installerSha256: 'c'.repeat(64),
  manifestSha256: 'e'.repeat(64),
}
const receipt = {
  ...candidate,
  schema: 1,
  tag: 'v1.0.6',
  kind: 'installed-windows11-acceptance',
  os: { caption: 'Microsoft Windows 11 Pro', build: 26100, productType: 1, architecture: 'x64' },
  baselineInstallerSha256: 'cc597aee745c2110a7eb3e975af24e6b00f071440b7c6ef33363fecdeb73e76b',
  updater: {
    feed: 'isolated-loopback',
    downloadedInstallerSha256: candidate.installerSha256,
    servedManifestSha256: candidate.manifestSha256,
  },
  checks: Object.fromEntries(REQUIRED_CHECKS.map(id => [id, {
    result: 'pass', evidenceSha256: 'd'.repeat(64),
  }])),
}

describe('Optional Windows 11 diagnostic receipt', () => {
  test('requires the exact release run, commit, asset set, and installer', () => {
    expect(() => checkReceipt(receipt, candidate)).not.toThrow()
    for (const field of Object.keys(candidate)) {
      expect(() => checkReceipt({ ...receipt, [field]: 'wrong' }, candidate)).toThrow(field)
    }
    expect(() => checkReceipt({ ...receipt, tag: 'v1.0.7' }, candidate)).toThrow()
    expect(() => checkReceipt({ ...receipt, kind: 'dry-run' }, candidate)).toThrow()
  })

  test('refuses Windows Server even on the same build, Windows 10, and other architectures', () => {
    for (const os of [
      { ...receipt.os, caption: 'Microsoft Windows Server 2025', productType: 3 },
      { ...receipt.os, productType: 2 },
      { ...receipt.os, caption: 'Microsoft Windows 10', build: 19045 },
      { ...receipt.os, build: 19045 },
      { ...receipt.os, architecture: 'arm64' },
    ]) {
      expect(() => checkReceipt({ ...receipt, os }, candidate)).toThrow('Windows 11 workstation')
    }
  })

  test('requires the published upgrade baseline and passing evidence for each row', () => {
    expect(() => checkReceipt({ ...receipt, baselineInstallerSha256: 'a'.repeat(64) }, candidate))
      .toThrow('published v1.0.5')
    for (const id of REQUIRED_CHECKS) {
      const checks = { ...receipt.checks }
      for (const row of [true, { result: 'skip' }, { result: 'pass', evidenceSha256: '' }]) {
        expect(() => checkReceipt({ ...receipt, checks: { ...checks, [id]: row } }, candidate)).toThrow(id)
      }
      delete checks[id]
      expect(() => checkReceipt({ ...receipt, checks }, candidate)).toThrow('complete installed')
    }
  })

  test('requires exact updater inputs and an isolated feed', () => {
    for (const updater of [
      undefined,
      { ...receipt.updater, feed: 'production' },
      { ...receipt.updater, downloadedInstallerSha256: 'f'.repeat(64) },
      { ...receipt.updater, servedManifestSha256: 'f'.repeat(64) },
    ]) {
      expect(() => checkReceipt({ ...receipt, updater }, candidate)).toThrow('exact installer and manifest')
    }
  })

  test('a completed turn cannot substitute for any native provider lifecycle observation', () => {
    const required = [
      'safe-install', 'safe-update', 'rollback', 'login', 'models', 'local-turn',
      'cancel-descendant-drain', 'cold-resume', 'sign-out-cleanup',
      'permission-modes', 'private-isolation', 'workspace-scope',
    ]
    for (const provider of ['codex', 'antigravity', 'muse']) {
      for (const observation of required) {
        const id = `${provider}-${observation}`
        expect(Object.hasOwn(receipt.checks, id)).toBe(true)
        const checks = { ...receipt.checks, [id]: { result: 'skip' } }
        expect(() => checkReceipt({ ...receipt, checks }, candidate)).toThrow(id)
      }
    }
  })

  test('refuses missing receipt, signature or trusted key', () => {
    expect(() => verifyReceipt('', '', '', candidate)).toThrow('Missing')
    expect(() => verifyReceipt(JSON.stringify(receipt), 'signature', '', candidate)).toThrow('trusted')
  })

  // Publication runs on Linux. Developer Windows installations need not include the optional SSH client.
  test.skipIf(process.platform !== 'linux')('verifies an authorized OpenSSH signature over the exact receipt', () => {
    const dir = mkdtempSync(join(tmpdir(), 'test-windows-acceptance-'))
    function ssh(args: string[], input?: string) {
      const result = spawnSync('ssh-keygen', args, { input, encoding: 'utf8' })
      expect(result.status, result.stderr).toBe(0)
      return result.stdout
    }
    try {
      const signer = join(dir, 'signer')
      const otherSigner = join(dir, 'other')
      for (const path of [signer, otherSigner]) ssh(['-t', 'ed25519', '-N', '', '-f', path])
      const key = readFileSync(`${signer}.pub`, 'utf8').split(' ').slice(0, 2).join(' ')
      const input = JSON.stringify(receipt) + '\n'
      const sign = (namespace: string, path: string) => ssh(['-Y', 'sign', '-n', namespace, '-f', path], input)
      const signature = sign(RECEIPT_NAMESPACE, signer)
      expect(() => verifyReceipt(input, signature, key, candidate)).not.toThrow()
      expect(() => verifyReceipt(input + ' ', signature, key, candidate)).toThrow('signature failed')
      expect(() => verifyReceipt(input, sign('different-namespace', signer), key, candidate))
        .toThrow('signature failed')
      expect(() => verifyReceipt(input, sign(RECEIPT_NAMESPACE, otherSigner), key, candidate))
        .toThrow('signature failed')
    } finally {
      rmSync(dir, { recursive: true })
    }
  })
})
