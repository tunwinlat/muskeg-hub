import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { baselineCriteria, candidateCriteria } from './v106-installed-acceptance.mjs'
import { bindPackage, projectAssertions } from './v106-installed-acceptance-runner.mjs'

test('release package binding rejects changed package bytes and a different harness revision', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'v106-binding-'))
  t.after(async () => rm(root, { recursive: true, force: true }))
  const packagePath = path.join(root, 'Muskeg-Hub-x86_64.AppImage')
  const bindingPath = path.join(root, 'binding.json')
  const bytes = Buffer.from('candidate test input')
  const digest = createHash('sha256').update(bytes).digest('hex')
  const harnessSha = 'a'.repeat(40)
  const metadata = {
    schema: 'v106-installed-release-metadata/v1', releaseSourceSha: 'b'.repeat(40), harnessSha,
    expectedPackageSha256: digest, sha256SumsSha256: 'c'.repeat(64),
    expectedArtifactArchiveDigest: `sha256:${'d'.repeat(64)}`,
    releaseRunId: '10', releaseArtifactId: '11', releaseRunLatestAttempt: 2,
  }
  await writeFile(packagePath, bytes)
  await writeFile(bindingPath, JSON.stringify(metadata))
  assert.equal((await bindPackage(bindingPath, packagePath, harnessSha)).sourceSha, metadata.releaseSourceSha)
  await assert.rejects(bindPackage(bindingPath, packagePath, 'e'.repeat(40)))
  await writeFile(packagePath, 'wrong bytes')
  await assert.rejects(bindPackage(bindingPath, packagePath, harnessSha))
})

test('shareable receipt requires exactly one result per fixed criterion and scoped passing rows', () => {
  const criteria = [...baselineCriteria, ...candidateCriteria]
  const receipt = {
    schema: 'muskeg-v106-installed-assertions/v1', mode: 'candidate',
    results: criteria.map(id => ({ id, status: 'blocked', evidence: 'private diagnostic' })),
  }
  assert.deepEqual(projectAssertions(receipt), criteria.map(id => ({ id, status: 'blocked' })))
  assert.throws(() => projectAssertions({ ...receipt, results: [receipt.results[1], ...receipt.results.slice(1)] }))
  const results = structuredClone(receipt.results)
  results[0] = {
    ...results[0], status: 'pass', path: 'renderer.electronAPI.getWorkspaces/switchWorkspace',
    observation: { criterion: results[0].id, scope: 'seeded-local-workspace', extra: 'private input' },
  }
  assert.deepEqual(projectAssertions({ ...receipt, results })[0], {
    id: results[0].id, status: 'pass', path: results[0].path, scope: 'seeded-local-workspace',
  })
  results[0].observation.criterion = 'different criterion'
  assert.throws(() => projectAssertions({ ...receipt, results }))
  results[0].observation.criterion = results[0].id
  results.find(row => row.id === 'provider.codex.execute').status = 'pass'
  assert.throws(() => projectAssertions({ ...receipt, results }))
})
