import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { PRIVATE_CODEX_ADMISSION_DIRECTORY } from '@craft-agent/shared/config/paths'
import { PrivateMuseAdmission, type PrivateMuseIdentity } from './private-muse-admission'

const fixtures: string[] = []
afterEach(async () => { for (const path of fixtures.splice(0)) await rm(path, { recursive: true, force: true }) })
async function fixture() {
  const profile = await mkdtemp(join(tmpdir(), 'muse-admission-'))
  fixtures.push(profile)
  const identity: PrivateMuseIdentity = { workspaceId: 'workspace', registration: randomUUID(), sessionId: 'session', birthId: randomUUID(), connectionSlug: 'muse', model: 'model', approvalIdentity: 'muse:approval' }
  return { profile, identity, store: new PrivateMuseAdmission(profile), path: join(profile, PRIVATE_CODEX_ADMISSION_DIRECTORY, 'muse-admission.sqlite') }
}

test('enrollment binds the snapshot; claim is durable and cannot be reset', async () => {
  const { profile, identity, store } = await fixture()
  expect(await store.workspaceEvidence(identity.workspaceId)).toBe('absent')
  expect(await store.enroll({ ...identity, workspaceId: undefined } as unknown as PrivateMuseIdentity)).toBe(false)
  expect(await store.claim({ ...identity, model: '' })).toBe('unknown')
  expect(await store.claim(identity)).toBe('unknown')
  expect(await store.enroll(identity)).toBe(true)
  expect(await store.workspaceEvidence(identity.workspaceId)).toBe('present')
  expect(await store.workspaceEvidence('other')).toBe('absent')
  for (const changed of [{ birthId: randomUUID() }, { registration: randomUUID() }, { model: 'other' }, { connectionSlug: 'other' }, { approvalIdentity: 'other' }]) {
    expect(await store.claim({ ...identity, ...changed })).toBe('unknown')
    expect(await store.matchesEnrollment({ ...identity, ...changed })).toBe(false)
  }
  expect(await new PrivateMuseAdmission(profile).claim(identity)).toBe('claimed')
  expect(await new PrivateMuseAdmission(profile).claim(identity)).toBe('spent')
  expect(await store.enroll({ ...identity, birthId: randomUUID(), registration: randomUUID() })).toBe(false)
  expect(await store.workspaceEvidence(identity.workspaceId)).toBe('present')
})

test('independent processes cannot both claim', async () => {
  const { profile, identity, store } = await fixture()
  expect(await store.enroll(identity)).toBe(true)
  const childPath = join(profile, 'claim.ts')
  await writeFile(childPath, `import { PrivateMuseAdmission } from ${JSON.stringify(pathToFileURL(join(import.meta.dir, 'private-muse-admission.ts')).href)};\nconst result = await new PrivateMuseAdmission(process.argv[2]).claim(JSON.parse(process.argv[3]));\nprocess.exit(result === 'claimed' ? 73 : result === 'spent' ? 0 : 74);\n`)
  const children = Array.from({ length: 2 }, () => Bun.spawn([process.execPath, childPath, profile, JSON.stringify(identity)], { stdout: 'ignore', stderr: 'pipe' }))
  const results = await Promise.all(children.map(async child => ({ code: await child.exited, error: await new Response(child.stderr).text() })))
  expect(results.map(r => r.error)).toEqual(['', ''])
  expect(results.map(r => r.code).sort()).toEqual([0, 73])
  expect(await new PrivateMuseAdmission(profile).claim(identity)).toBe('spent')
})

test('Codex enrollment shares the existing floor without accepting a Muse identity', async () => {
  const { identity, store } = await fixture()
  const codex = { ...identity, sessionId: 'codex-session', birthId: randomUUID(), connectionSlug: 'codex',
    model: 'codex/model', approvalIdentity: 'codex:approval' }
  expect(await store.enroll(identity)).toBe(true)
  expect(await store.enroll(codex)).toBe(true)
  expect(await store.claim({ ...codex, approvalIdentity: 'muse:approval' })).toBe('unknown')
  expect(await store.claim({ ...codex, sessionId: identity.sessionId })).toBe('unknown')
  expect(await store.claim(codex)).toBe('claimed')
  expect(await store.claim(codex)).toBe('spent')
  expect(await store.claim(identity)).toBe('claimed')
  expect(await store.workspaceEvidence(identity.workspaceId)).toBe('present')
})

test('partial enrollment, corrupt store, and orphan sidecars fail closed', async () => {
  const { profile, identity, store, path } = await fixture()
  await mkdir(join(profile, PRIVATE_CODEX_ADMISSION_DIRECTORY), { recursive: true })
  await writeFile(`${path}-journal`, 'orphan')
  expect(await store.workspaceEvidence(identity.workspaceId)).toBe('unknown')
  await rm(`${path}-journal`)
  expect(await store.enroll(identity)).toBe(true)
  const db = new Database(path)
  db.exec('DELETE FROM workspace_floor')
  db.close()
  expect(await store.workspaceEvidence(identity.workspaceId)).toBe('unknown')
  expect(await store.claim(identity)).toBe('unknown')
  expect(await store.enroll({ ...identity, sessionId: 'another' })).toBe(false)
  await writeFile(path, 'corrupt')
  expect(await store.workspaceEvidence(identity.workspaceId)).toBe('unknown')
  expect(await store.claim(identity)).toBe('unknown')
  expect(await store.enroll(identity)).toBe(false)
})

test('a sidecar beside a main database prevents the evidence read from opening it', async () => {
  const { identity, store, path } = await fixture()
  expect(await store.enroll(identity)).toBe(true)
  for (const suffix of ['-journal', '-wal', '-shm']) {
    await writeFile(path + suffix, 'uncertain')
    expect(await store.workspaceEvidence(identity.workspaceId)).toBe('unknown')
    expect(await readFile(path + suffix, 'utf8')).toBe('uncertain')
    await rm(path + suffix)
  }
  expect(await store.workspaceEvidence(identity.workspaceId)).toBe('present')
})

test('unknown versions and compatible-looking altered schemas cannot authorize or enroll', async () => {
  const { identity, store, path } = await fixture()
  expect(await store.enroll(identity)).toBe(true)
  const db = new Database(path)
  db.exec('PRAGMA user_version = 2')
  db.close()
  expect(await store.claim(identity)).toBe('unknown')
  expect(await store.matchesEnrollment(identity)).toBe(false)
  expect(await store.workspaceEvidence(identity.workspaceId)).toBe('unknown')
  expect(await store.enroll({ ...identity, sessionId: 'another' })).toBe(false)
  const altered = new Database(path)
  altered.exec(`PRAGMA user_version = 1;
    ALTER TABLE muse_start RENAME TO old_start;
    CREATE TABLE muse_start (
      workspace TEXT NOT NULL, registration TEXT NOT NULL, session TEXT NOT NULL,
      birth TEXT NOT NULL, connection TEXT NOT NULL, model TEXT NOT NULL, approval TEXT NOT NULL,
      claimed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (workspace, session)
    ) STRICT, WITHOUT ROWID;
    INSERT INTO muse_start SELECT * FROM old_start;
    DROP TABLE old_start;`)
  altered.close()
  expect(await store.claim(identity)).toBe('unknown')
  expect(await store.matchesEnrollment(identity)).toBe(false)
  expect(await store.workspaceEvidence(identity.workspaceId)).toBe('unknown')
  expect(await store.enroll({ ...identity, sessionId: 'another' })).toBe(false)
})
