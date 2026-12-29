import { execFileSync } from 'node:child_process'
import { createReadStream, lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { checkMacManifest, MAC_ZIPS } from '../macos-manifest.ts'

const MAC_DMGS = ['Muskeg-Hub-arm64.dmg', 'Muskeg-Hub-x64.dmg']
const MAC_ASSETS = ['SHA256SUMS', 'latest-mac.yml', ...MAC_ZIPS, ...MAC_DMGS]

type ReleaseAsset = { name: string; state: string; size: number; digest: string }

export function macReleaseAssets(
  release: { tag_name: string; draft: boolean; prerelease: boolean; assets: ReleaseAsset[] },
  tag: string,
) {
  if (release.tag_name !== tag || release.draft !== false || release.prerelease !== false) {
    throw new Error(`Expected the published stable Latest release to be ${tag}`)
  }
  return new Map(MAC_ASSETS.map(name => {
    const matches = release.assets.filter(asset => asset.name === name)
    const asset = matches[0]
    if (matches.length !== 1 || !asset || asset.state !== 'uploaded' ||
        !Number.isSafeInteger(asset.size) || asset.size <= 0 || !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) {
      throw new Error(`Expected one uploaded release asset with a SHA-256 digest: ${name}`)
    }
    return [name, asset] as const
  }))
}

export function parseChecksums(contents: string) {
  const checksums = new Map<string, string>()
  for (const line of contents.trimEnd().split('\n')) {
    const match = /^([a-f0-9]{64})  ([A-Za-z0-9._-]+)$/.exec(line)
    if (!match || checksums.has(match[2]!)) throw new Error('Malformed or duplicate SHA256SUMS entry')
    checksums.set(match[2]!, match[1]!)
  }
  return checksums
}

export async function verifyAsset(path: string, asset: ReleaseAsset, checksum?: string) {
  const file = lstatSync(path)
  if (!file.isFile() || file.size !== asset.size) throw new Error(`Wrong file type or size for ${asset.name}`)
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  const digest = hash.digest('hex')
  if (`sha256:${digest}` !== asset.digest || (checksum !== undefined && digest !== checksum)) {
    throw new Error(`SHA-256 mismatch for ${asset.name}`)
  }
}

async function fetchMacAssets(repo: string, version: string, arch: string, directory: string) {
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo) ||
      !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) ||
      (arch !== 'arm64' && arch !== 'x64')) {
    throw new Error('Expected an owner/repo, stable version X.Y.Z and architecture arm64 or x64')
  }

  const tag = `v${version}`
  const release = JSON.parse(execFileSync('gh', ['api', `repos/${repo}/releases/latest`], { encoding: 'utf8' }))
  const assets = macReleaseAssets(release, tag)
  const base = `${process.env.GITHUB_SERVER_URL}/${repo}/releases/download/${tag}`
  mkdirSync(directory)
  function download(name: string) {
    const path = join(directory, name)
    execFileSync('curl', ['--fail', '--silent', '--show-error', '--location', '--retry', '3',
      '--proto', '=https', '--proto-redir', '=https', '--output', path, `${base}/${name}`], { stdio: 'inherit' })
    return path
  }

  const sums = download('SHA256SUMS')
  await verifyAsset(sums, assets.get('SHA256SUMS')!)
  execFileSync('gh', ['attestation', 'verify', sums, '-R', repo,
    '--signer-workflow', `${repo}/.github/workflows/release.yml`,
    '--source-ref', `refs/tags/${tag}`, '--deny-self-hosted-runners'], { stdio: 'inherit' })

  const checksums = parseChecksums(readFileSync(sums, 'utf8'))
  for (const name of ['latest-mac.yml', ...MAC_ZIPS, `Muskeg-Hub-${arch}.dmg`]) {
    const checksum = checksums.get(name)
    if (!checksum) throw new Error(`Missing authenticated checksum for ${name}`)
    await verifyAsset(download(name), assets.get(name)!, checksum)
  }
  checkMacManifest(directory, version)
  console.log(`Verified ${tag} Mac manifest, both ZIPs and the ${arch} DMG`)
}

if (import.meta.main) {
  const [repo, version, arch, directory] = process.argv.slice(2)
  if (!repo || !version || !arch || !directory) {
    throw new Error('Usage: bun fetch-macos-assets.ts <owner/repo> <version> <arch> <output-directory>')
  }
  await fetchMacAssets(repo, version, arch, directory)
}
