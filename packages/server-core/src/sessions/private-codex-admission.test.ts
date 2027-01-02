import { afterEach, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { PRIVATE_CODEX_ADMISSION_DIRECTORY } from '@craft-agent/shared/config/paths'
import { clearSessionMessages, createSession, getSessionFilePath, listSessionsAsync, loadSession, readSessionHeader, serializeSession, sessionPersistenceQueue, writeSessionJsonl } from '@craft-agent/shared/sessions'
import { PrivateCodexAdmission } from './private-codex-admission'

const fixtures: string[] = []
afterEach(async () => {
  for (const path of fixtures.splice(0)) await rm(path, { recursive: true, force: true })
})

async function fixture() {
  const profile = await mkdtemp(join(tmpdir(), 'codex-first-start-'))
  fixtures.push(profile)
  return { profile, store: new PrivateCodexAdmission(profile), identity: {
    workspaceId: 'workspace', registration: randomUUID(), sessionId: 'session', birthId: randomUUID(),
  } }
}

test('claim requires enrollment and stays spent after restart and history clearing', async () => {
  const { profile, store, identity } = await fixture()
  const workspace = join(profile, 'workspace')
  const session = await createSession(workspace)
  identity.sessionId = session.id
  const path = getSessionFilePath(workspace, session.id)
  expect(await store.claim(identity)).toBe('unknown')
  expect(await store.enroll(identity)).toBe(true)
  await sessionPersistenceQueue.patchHeader(workspace, session.id, () => ({ privateCodexBirthId: identity.birthId }))
  expect(readSessionHeader(path)?.privateCodexBirthId).toBe(identity.birthId)
  expect((await listSessionsAsync(workspace))[0]?.privateCodexBirthId).toBe(identity.birthId)
  expect(serializeSession(workspace, session.id)?.session.header).not.toHaveProperty('privateCodexBirthId')
  expect(await new PrivateCodexAdmission(profile).claim(identity)).toBe('claimed')

  const stored = loadSession(workspace, session.id)!
  writeSessionJsonl(path, { ...stored, sdkSessionId: 'codex:fixture' })
  await clearSessionMessages(workspace, session.id)
  expect(loadSession(workspace, session.id)).toMatchObject({ privateCodexBirthId: identity.birthId, messages: [] })
  expect(loadSession(workspace, session.id)?.sdkSessionId).toBeUndefined()
  const restarted = new PrivateCodexAdmission(profile)
  expect(await restarted.claim(identity)).toBe('spent')
  expect(await restarted.enroll({ ...identity, birthId: randomUUID() })).toBe(false)
  expect(await restarted.claim({ ...identity, birthId: randomUUID() })).toBe('unknown')
  expect(await restarted.claim({ ...identity, registration: randomUUID() })).toBe('unknown')
})

test('two independent processes race for a single durable claim', async () => {
  const { profile, store, identity } = await fixture()
  expect(await store.enroll(identity)).toBe(true)
  const childPath = join(profile, 'claim.ts')
  await writeFile(childPath, `
    import { PrivateCodexAdmission } from ${JSON.stringify(pathToFileURL(join(import.meta.dir, 'private-codex-admission.ts')).href)};
    const result = await new PrivateCodexAdmission(process.argv[2]).claim(JSON.parse(process.argv[3]));
    if (result === 'claimed') process.exit(73);
    if (result !== 'spent') process.exit(74);
  `)
  const children = Array.from({ length: 2 }, () =>
    Bun.spawn([process.execPath, childPath, profile, JSON.stringify(identity)], { stdout: 'ignore', stderr: 'pipe' }))
  const results = await Promise.all(children.map(async child => ({
    code: await child.exited, stderr: await new Response(child.stderr).text(),
  })))
  expect(results.map(result => result.stderr)).toEqual(['', ''])
  expect(results.map(result => result.code).sort()).toEqual([0, 73])
  expect(await new PrivateCodexAdmission(profile).claim(identity)).toBe('spent')
})

test('corrupt authority fails closed instead of recreating the ledger', async () => {
  const { profile, store, identity } = await fixture()
  expect(await store.enroll(identity)).toBe(true)
  await writeFile(join(profile, PRIVATE_CODEX_ADMISSION_DIRECTORY, 'admission.sqlite'), 'invalid')
  expect(await store.claim(identity)).toBe('unknown')
  expect(await store.enroll(identity)).toBe(false)
})
