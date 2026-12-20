import { readFileSync } from 'node:fs'

const stableTag = /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/

function compareTags(left, right) {
  const a = stableTag.exec(left).slice(1).map(BigInt)
  const b = stableTag.exec(right).slice(1).map(BigInt)
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1
  }
  return 0
}

function checkUpdatePath() {
  const [from, version, latest, requireJump] = process.argv.slice(2)
  const to = `v${version}`
  if (!stableTag.test(from) || !stableTag.test(to)) {
    throw new Error('Use from_tag=vX.Y.Z and to_version=X.Y.Z with stable version numbers.')
  }
  if (compareTags(from, to) >= 0) {
    throw new Error(`from_tag ${from} must be older than target ${to}.`)
  }
  if (to !== latest) {
    throw new Error(`Requested target ${to} differs from GitHub Latest (${latest}). Set to_version to Latest.`)
  }

  const pages = JSON.parse(readFileSync(0, 'utf8'))
  const published = new Set(pages.flat()
    .filter(release => release.draft === false && release.prerelease === false &&
      release.published_at && stableTag.test(release.tag_name))
    .map(release => release.tag_name))
  for (const endpoint of [from, to]) {
    if (!published.has(endpoint)) {
      throw new Error(`${endpoint} must be a stable published GitHub release. Check the tag and release status.`)
    }
  }

  const intermediate = [...published].filter(tag => compareTags(from, tag) < 0 && compareTags(tag, to) < 0)
    .sort(compareTags)
  if (requireJump === 'true' && intermediate.length === 0) {
    throw new Error(`There is no stable published release between ${from} and ${to}. Choose an older published base, wait for a later Latest, or turn off require_jump to verify an adjacent update.`)
  }
  console.log(`Published update path ${from} → ${to} (Latest). Intermediate stable releases: ${intermediate.join(', ') || 'none'}.`)
}

try {
  checkUpdatePath()
} catch (error) {
  console.error(`Release preflight failed. ${error.message}`)
  process.exitCode = 1
}
