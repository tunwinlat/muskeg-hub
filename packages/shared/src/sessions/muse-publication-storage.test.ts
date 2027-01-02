import { expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { createSession, loadSession } from './storage'
import { isSessionPersistenceFile, recoverSessionFolder } from './recovery'
import { sessionPublicationTestHooks } from './session-publication'

it('commits host enrollment before the initial session header, retaining the birth ID', async () => {
  const root = mkdtempSync(join(tmpdir(), 'muse-publication-'))
  try {
    let admitted: string | undefined
    const created = await createSession(root, { privateMuseBirthId: 'fixture-birth',
      beforeFirstPublish: async id => {
        admitted = id
        expect(existsSync(join(root, 'sessions', id, 'session.jsonl'))).toBe(false)
      } })
    expect(admitted).toBe(created.id)
    expect(loadSession(root, created.id)?.privateMuseBirthId).toBe('fixture-birth')
    let refused: string | undefined
    await expect(createSession(root, { beforeFirstPublish: async id => { refused = id; throw new Error('enrollment refused') } }))
      .rejects.toThrow('enrollment refused')
    expect(refused).toBeDefined()
    expect(existsSync(join(root, 'sessions', refused!, 'session.jsonl'))).toBe(false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('rechecks the synchronous first publication and refuses without a recoverable header', async () => {
  const root = mkdtempSync(join(tmpdir(), 'guarded-first-header-'))
  try {
    let path = ''
    let current = true
    sessionPublicationTestHooks.beforeSyncClaim = target => {
      path = target
      expect(existsSync(target)).toBe(false)
      current = false
    }
    await expect(createSession(root, { isPrivate: true, privacyMode: 'standard', privateMuseBirthId: 'birth',
      beforeFirstPublish: async () => {}, beforeFirstCommit: () => { if (!current) throw new Error('revoked') } })).rejects.toThrow('revoked')
    expect(path).toBeTruthy()
    expect(existsSync(path)).toBe(false)
    expect(recoverSessionFolder(dirname(path)).outcome).toBe('none')
    sessionPublicationTestHooks.beforeSyncClaim = undefined
    await expect(createSession(root, { beforeFirstPublish: async () => {}, beforeFirstCommit: async () => {} }))
      .rejects.toThrow('must be synchronous')
    const created = await createSession(root, { isPrivate: true, privacyMode: 'standard', privateMuseBirthId: 'birth',
      beforeFirstPublish: async () => {}, beforeFirstCommit: () => {} })
    expect(loadSession(root, created.id)).toMatchObject({ isPrivate: true, privacyMode: 'standard', privateMuseBirthId: 'birth' })
  } finally { sessionPublicationTestHooks.beforeSyncClaim = undefined; rmSync(root, { recursive: true, force: true }) }
})

it('never promotes a complete uncommitted first header after a writer exits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'guarded-first-crash-'))
  try {
    const storage = pathToFileURL(join(import.meta.dir, 'storage.ts')).href
    const publication = pathToFileURL(join(import.meta.dir, 'session-publication.ts')).href
    const script = `import {createSession} from ${JSON.stringify(storage)}; import {sessionPublicationTestHooks} from ${JSON.stringify(publication)}; sessionPublicationTestHooks.beforeSyncClaim = () => process.exit(71); await createSession(process.argv[1], {isPrivate:true, privacyMode:"standard", privateMuseBirthId:"birth", beforeFirstPublish:async()=>{}, beforeFirstCommit:()=>{}});`
    const child = Bun.spawn([process.execPath, '-e', script, root], { stdout: 'pipe', stderr: 'pipe' })
    const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()])
    expect({ code, error }).toEqual({ code: 71, error: '' })
    const id = readdirSync(join(root, 'sessions'))[0]!
    const folder = join(root, 'sessions', id)
    const candidate = readdirSync(folder).find(name => name.startsWith('session.jsonl.unpublished-'))!
    expect(candidate).toBeTruthy()
    expect(isSessionPersistenceFile(candidate)).toBe(true)
    expect(recoverSessionFolder(folder).outcome).toBe('none')
    expect(existsSync(join(folder, 'session.jsonl'))).toBe(false)
    expect(loadSession(root, id)).toBeNull()
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('retains an authorized first header if the writer exits after rename', async () => {
  const root = mkdtempSync(join(tmpdir(), 'guarded-first-committed-'))
  try {
    const storage = pathToFileURL(join(import.meta.dir, 'storage.ts')).href
    const atomic = pathToFileURL(join(import.meta.dir, '../utils/atomic-replace.ts')).href
    const script = `import {writeFileSync} from "node:fs"; import {join} from "node:path"; import {createSession} from ${JSON.stringify(storage)}; import {setAtomicReplaceOpsForTests} from ${JSON.stringify(atomic)}; setAtomicReplaceOpsForTests({syncDirectorySync:()=>process.exit(72)}); await createSession(process.argv[1], {isPrivate:true, privacyMode:"standard", privateMuseBirthId:"birth", beforeFirstPublish:async()=>{}, beforeFirstCommit:()=>{writeFileSync(join(process.argv[1],"authorized"),"yes")}});`
    const child = Bun.spawn([process.execPath, '-e', script, root], { stdout: 'pipe', stderr: 'pipe' })
    const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()])
    expect({ code, error }).toEqual({ code: 72, error: '' })
    expect(existsSync(join(root, 'authorized'))).toBe(true)
    const id = readdirSync(join(root, 'sessions'))[0]!
    expect(loadSession(root, id)).toMatchObject({ isPrivate: true, privacyMode: 'standard', privateMuseBirthId: 'birth' })
  } finally { rmSync(root, { recursive: true, force: true }) }
})
