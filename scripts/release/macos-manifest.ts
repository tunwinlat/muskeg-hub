import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sha512Base64 } from './check-release.ts'

export const MAC_ZIPS = ['Muskeg-Hub-arm64.zip', 'Muskeg-Hub-x64.zip'] as const

function describeZip(directory: string, url: string) {
  const path = join(directory, url)
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.size <= 0) throw new Error(`Expected a nonempty regular file at ${path}`)
  return { url, sha512: sha512Base64(path), size: stat.size }
}

export function macManifest(directory: string, version: string) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
    throw new Error('Expected a stable Mac release version')
  }
  const files = MAC_ZIPS.map(url => describeZip(directory, url))
  return { version, files, path: files[0]!.url, sha512: files[0]!.sha512 }
}

export function checkMacManifest(directory: string, version: string) {
  const expected = macManifest(directory, version)
  const actual = Bun.YAML.parse(readFileSync(join(directory, 'latest-mac.yml'), 'utf8')) as typeof expected
  if (!actual || actual.version !== expected.version || actual.path !== expected.path ||
      actual.sha512 !== expected.sha512 || !Array.isArray(actual.files) ||
      actual.files.length !== expected.files.length ||
      expected.files.some((entry, index) => {
        const file = actual.files[index]
        return !file || file.url !== entry.url || file.size !== entry.size || file.sha512 !== entry.sha512
      })) {
    throw new Error('latest-mac.yml must name both expected ZIPs with the release version and matching SHA-512 and size')
  }
}

if (import.meta.main) {
  const [mode, directory, version] = process.argv.slice(2)
  if (!directory || !version || (mode !== 'write' && mode !== 'check')) {
    throw new Error('Usage: bun scripts/release/macos-manifest.ts <write|check> <assets-directory> <version>')
  }
  if (mode === 'write') {
    writeFileSync(join(directory, 'latest-mac.yml'), Bun.YAML.stringify(macManifest(directory, version), null, 2))
  } else {
    checkMacManifest(directory, version)
  }
}
