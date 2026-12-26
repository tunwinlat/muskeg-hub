import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkMacManifest, macManifest, MAC_ZIPS } from '../macos-manifest.ts'

const directory = mkdtempSync(join(tmpdir(), 'mac-manifest-'))
const version = '1.2.3'
const manifestPath = join(directory, 'latest-mac.yml')

afterAll(() => rmSync(directory, { recursive: true, force: true }))

test('verifies both named ZIPs and refuses a missing or altered architecture', () => {
  for (const name of MAC_ZIPS) writeFileSync(join(directory, name), name)
  const manifest = macManifest(directory, version)
  writeFileSync(manifestPath, Bun.YAML.stringify(manifest))
  expect(() => checkMacManifest(directory, version)).not.toThrow()

  writeFileSync(manifestPath, Bun.YAML.stringify({ ...manifest, files: manifest.files.slice(0, 1) }))
  expect(() => checkMacManifest(directory, version)).toThrow('must name both expected ZIPs')

  writeFileSync(manifestPath, Bun.YAML.stringify({ ...manifest, files: [...manifest.files].reverse() }))
  expect(() => checkMacManifest(directory, version)).toThrow('must name both expected ZIPs')

  writeFileSync(manifestPath, Bun.YAML.stringify(manifest))
  expect(() => checkMacManifest(directory, '1.2.4')).toThrow('matching SHA-512 and size')

  const intel = MAC_ZIPS[1]
  writeFileSync(join(directory, intel), 'x'.repeat(intel.length))
  expect(() => checkMacManifest(directory, version)).toThrow('matching SHA-512 and size')
  rmSync(join(directory, intel))
  expect(() => checkMacManifest(directory, version)).toThrow()
})
