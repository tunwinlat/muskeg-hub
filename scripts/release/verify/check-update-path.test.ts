import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'bun:test'

const script = fileURLToPath(new URL('./check-update-path.mjs', import.meta.url))

function release(tag_name: string, draft = false, prerelease = false) {
  return { tag_name, draft, prerelease, published_at: draft ? null : '2026-01-01T00:00:00Z' }
}

function check(from: string, to: string, latest: string, jump: boolean, pages: ReturnType<typeof release>[][]) {
  return spawnSync('node', [script, from, to, latest, String(jump)], {
    input: JSON.stringify(pages),
    encoding: 'utf8',
  })
}

test('allows adjacent stable releases by default', () => {
  const result = check('v1.0.1', '1.0.2', 'v1.0.2', false, [[release('v1.0.2'), release('v1.0.1')]])
  expect(result.status).toBe(0)
  expect(result.stdout).toContain('Intermediate stable releases: none')
})

test('finds stable intermediates across pages and orders version components numerically', () => {
  const result = check('v1.9.0', '2.0.0', 'v2.0.0', true, [
    [release('v2.0.0'), release('v1.11.0')],
    [release('v1.10.0'), release('v1.9.0')],
  ])
  expect(result.status).toBe(0)
  expect(result.stdout).toContain('v1.10.0, v1.11.0')
})

test('rejects a numeric gap with only draft and prerelease intermediates', () => {
  const result = check('v1.0.1', '1.0.5', 'v1.0.5', true, [[
    release('v1.0.5'), release('v1.0.4', true), release('v1.0.3', false, true),
    release('v1.0.2-rc.1'), release('v1.0.1'),
  ]])
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('no stable published release between v1.0.1 and v1.0.5')
})

test.each([
  ['1.0.1', '1.0.2', 'v1.0.2', 'Use from_tag'],
  ['v1.0.3', '1.0.2', 'v1.0.2', 'must be older'],
  ['v1.0.2', '1.0.2', 'v1.0.2', 'must be older'],
  ['v1.0.1', '1.0.2', 'v1.0.3', 'differs from GitHub Latest'],
  ['v1.0.1', '1.0.2', 'v1.0.2', 'v1.0.1 must be a stable published'],
  ['v1.0.0', '1.0.3', 'v1.0.3', 'v1.0.3 must be a stable published'],
])('rejects invalid release pairs (%s → %s, Latest %s)', (from, to, latest, message) => {
  const result = check(from, to, latest, false, [[
    release('v1.0.3', false, true), release('v1.0.2'), release('v1.0.1', true), release('v1.0.0'),
  ]])
  expect(result.status).toBe(1)
  expect(result.stderr).toContain(message)
})
