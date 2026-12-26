import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { macReleaseAssets, parseChecksums, verifyAsset } from './fetch-macos-assets.ts'

const digest = createHash('sha256').update('bytes').digest('hex')
const tag = 'v1.2.3'
const names = ['SHA256SUMS', 'latest-mac.yml', 'Muskeg-Hub-arm64.zip', 'Muskeg-Hub-x64.zip',
  'Muskeg-Hub-arm64.dmg', 'Muskeg-Hub-x64.dmg']
const assets = names.map(name => ({ name, state: 'uploaded', size: 5, digest: `sha256:${digest}` }))
const release = { tag_name: tag, draft: false, prerelease: false, assets }

test('requires the target stable release and named uploaded assets with independent digests', () => {
  expect(macReleaseAssets(release, tag).size).toBe(6)
  expect(() => macReleaseAssets(release, 'v1.2.4')).toThrow()
  expect(() => macReleaseAssets({ ...release, draft: true }, tag)).toThrow()
  expect(() => macReleaseAssets({ ...release, prerelease: true }, tag)).toThrow()
  expect(() => macReleaseAssets({ ...release, assets: assets.slice(1) }, tag)).toThrow('SHA256SUMS')
  expect(() => macReleaseAssets({ ...release, assets: [assets[0]!, ...assets] }, tag)).toThrow('SHA256SUMS')
  const withoutDigest = { ...assets[0]!, digest: '' }
  expect(() => macReleaseAssets({ ...release, assets: [withoutDigest, ...assets.slice(1)] }, tag)).toThrow('SHA256SUMS')
})

test('refuses duplicate or aliased checksum entries', () => {
  const row = `${digest}  Muskeg-Hub-arm64.dmg`
  expect(parseChecksums(`${row}\n`).get('Muskeg-Hub-arm64.dmg')).toBe(digest)
  expect(() => parseChecksums(`${row}\n${row}\n`)).toThrow()
  expect(() => parseChecksums(`${digest}  ./Muskeg-Hub-arm64.dmg\n`)).toThrow()
})

test('rejects co-replaced checksum and binary against GitHub metadata', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mac-release-assets-'))
  try {
    const file = join(dir, 'SHA256SUMS')
    writeFileSync(file, 'bytes')
    await verifyAsset(file, assets[0]!)
    await expect(verifyAsset(file, assets[0]!, '0'.repeat(64))).rejects.toThrow('SHA-256 mismatch')
    writeFileSync(file, 'other')
    const replacedDigest = createHash('sha256').update('other').digest('hex')
    await expect(verifyAsset(file, assets[0]!, replacedDigest)).rejects.toThrow('SHA-256 mismatch')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
