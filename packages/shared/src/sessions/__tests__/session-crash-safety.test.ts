import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync, lutimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { StoredMessage } from '@craft-agent/core/types'
import { writeSessionJsonl, rewriteSessionHeader } from '../jsonl'
import { SessionPersistenceQueue } from '../persistence-queue'
import { recoverSessionFolder, recoverSessionFolderAsync, planSessionRecovery, recoveryTestHooks, isSessionTempName, LEGACY_TEMP_GRACE_MS } from '../recovery'
import { getSessionFilePath, listSessions, listSessionsAsync, loadSession } from '../storage'
import { beginAtomicWrite, setAtomicReplaceOpsForTests } from '../../utils/atomic-replace'
import type { StoredSession } from '../types'

// Issue #185: a kill during a session save must never lose the transcript. The writers keep the
// old session.jsonl until the rename replaces it, and startup recovers or sets aside what a crash
// left behind instead of deleting it.

describe('session crash safety', () => {
  let root: string
  let restore: (() => void) | undefined

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'session-crash-safety-'))
  })
  afterEach(() => {
    restore?.()
    restore = undefined
    rmSync(root, { recursive: true, force: true })
  })

  function stored(id: string, text = 'hello', fields: Partial<StoredSession> = {}): StoredSession {
    const messages = [{ id: `${id}-m1`, type: 'user', content: text, timestamp: 1 }] as StoredMessage[]
    return { id, workspaceRootPath: root, name: id, createdAt: 1, lastUsedAt: 1, messages, ...fields } as StoredSession
  }

  function dirOf(id: string): string {
    return dirname(getSessionFilePath(root, id))
  }

  /** The text of a session's first message as stored in a file. */
  const textIn = (file: string) => JSON.parse(readFileSync(file, 'utf-8').split('\n')[1]!).content as string
  const ids = (list: Array<{ id: string }>) => list.map(s => s.id).sort()
  const filesOf = (id: string) => readdirSync(dirOf(id)).sort()
  const corruptFilesOf = (id: string) => filesOf(id).filter(f => f.startsWith('session.jsonl.corrupt-'))

  const tempFilesOf = (id: string) => filesOf(id).filter(isSessionTempName)

  function ageLegacyTemp(path: string): void {
    const old = new Date(Date.now() - 2 * LEGACY_TEMP_GRACE_MS)
    if (lstatSync(path).isSymbolicLink()) lutimesSync(path, old, old)
    else utimesSync(path, old, old)
  }

  /** A session folder holding the given files (name → content). */
  function folder(id: string, files: Record<string, string>): void {
    mkdirSync(dirOf(id), { recursive: true })
    for (const [name, content] of Object.entries(files)) {
      const path = join(dirOf(id), name)
      writeFileSync(path, content)
      if (isSessionTempName(name)) ageLegacyTemp(path)
    }
  }

  /** The bytes of a complete session file written by the real writer. */
  function fileContent(id: string, text: string): string {
    const scratch = join(root, '_scratch', id, 'session.jsonl')
    mkdirSync(dirname(scratch), { recursive: true })
    writeSessionJsonl(scratch, stored(id, text))
    return readFileSync(scratch, 'utf-8').replaceAll(join(root, '_scratch', id), '{{SESSION_PATH}}')
  }

  const TRUNCATED = '{"id":"cut","workspaceRootPath":"/x","createdAt":1,"lastUs'

  describe('writers keep the previous file when the rename never happens', () => {
    it('writeSessionJsonl (sync): a crash after the temp write leaves session.jsonl untouched', () => {
      const file = getSessionFilePath(root, 's1')
      mkdirSync(dirname(file), { recursive: true })
      writeSessionJsonl(file, stored('s1', 'before'))

      restore = setAtomicReplaceOpsForTests({ renameSync: () => { throw Object.assign(new Error('killed'), { code: 'EIO' }) } })
      expect(() => writeSessionJsonl(file, stored('s1', 'after'))).toThrow('killed')

      expect(textIn(file)).toBe('before')
      expect(loadSession(root, 's1')?.messages[0]).toMatchObject({ content: 'before' })
      // the newer copy waits in the temp file, where startup recovery finds it
      const temps = tempFilesOf('s1')
      expect(temps).toHaveLength(1)
      expect(textIn(join(dirname(file), temps[0]!))).toBe('after')
    })

    it('the persistence queue: a crash after the temp write leaves session.jsonl untouched', async () => {
      const queue = new SessionPersistenceQueue(10_000)
      queue.enqueue(stored('s2', 'before'))
      await queue.flush('s2')
      const file = getSessionFilePath(root, 's2')
      expect(textIn(file)).toBe('before')

      restore = setAtomicReplaceOpsForTests({ rename: async () => { throw Object.assign(new Error('killed'), { code: 'EIO' }) } })
      const originalError = console.error
      console.error = () => {} // the queue reports the failed write
      try {
        queue.enqueue(stored('s2', 'after'))
        await queue.flush('s2')
      } finally {
        console.error = originalError
      }

      expect(textIn(file)).toBe('before')
      const temps = tempFilesOf('s2')
      expect(temps).toHaveLength(1)
      expect(textIn(join(dirname(file), temps[0]!))).toBe('after')
    })

    it('the persistence queue retries an EPERM on Windows without deleting session.jsonl', async () => {
      const queue = new SessionPersistenceQueue(10_000)
      queue.enqueue(stored('s3', 'before'))
      await queue.flush('s3')
      const file = getSessionFilePath(root, 's3')

      // Linux here: the retry itself is covered in utils/__tests__/atomic-replace.test.ts; this checks
      // that a refused rename never makes the queue touch the original
      let seenTarget: boolean | undefined
      restore = setAtomicReplaceOpsForTests({
        rename: async (from, to) => {
          seenTarget = existsSync(to)
          throw Object.assign(new Error('refused'), { code: 'EPERM' })
        },
      })
      const originalError = console.error
      console.error = () => {}
      try {
        queue.enqueue(stored('s3', 'after'))
        await queue.flush('s3')
      } finally {
        console.error = originalError
      }
      expect(seenTarget).toBe(true)
      expect(textIn(file)).toBe('before')
    })

    it('rewriteSessionHeader: a failed rename leaves the canonical and patched copy intact', async () => {
      const file = getSessionFilePath(root, 's4')
      mkdirSync(dirname(file), { recursive: true })
      writeSessionJsonl(file, stored('s4', 'before'))
      const bytes = readFileSync(file, 'utf-8')

      restore = setAtomicReplaceOpsForTests({ rename: async () => { throw Object.assign(new Error('killed'), { code: 'EIO' }) } })
      await expect(rewriteSessionHeader(file, { projectId: 'p' })).rejects.toThrow('killed')

      expect(readFileSync(file, 'utf-8')).toBe(bytes)
      const temps = tempFilesOf('s4')
      expect(temps).toHaveLength(1)
      const copy = readFileSync(join(dirname(file), temps[0]!), 'utf-8')
      expect(JSON.parse(copy.split('\n')[0]!).projectId).toBe('p')
      expect(copy.slice(copy.indexOf('\n'))).toBe(bytes.slice(bytes.indexOf('\n')))
    })
  })

  describe('startup recovery', () => {
    const lists = [
      ['listSessions', async (r: string) => listSessions(r)],
      ['listSessionsAsync', (r: string) => listSessionsAsync(r)],
    ] as const

    for (const [name, list] of lists) {
      describe(name, () => {
        it('recovers a folder holding only a valid session.jsonl.tmp (the #185 loss) and lists it', async () => {
          folder('lost', { 'session.jsonl.tmp': fileContent('lost', 'precious transcript') })

          const sessions = await list(root)

          expect(ids(sessions)).toEqual(['lost'])
          expect(existsSync(join(dirOf('lost'), 'session.jsonl.tmp'))).toBe(false)
          expect(textIn(join(dirOf('lost'), 'session.jsonl'))).toBe('precious transcript')
          expect(loadSession(root, 'lost')?.messages[0]).toMatchObject({ content: 'precious transcript' })
        })

        it('keeps a valid session.jsonl and preserves the interrupted snapshot', async () => {
          folder('both', {
            'session.jsonl': fileContent('both', 'committed'),
            'session.jsonl.tmp': fileContent('both', 'uncommitted'),
          })

          const sessions = await list(root)

          expect(ids(sessions)).toEqual(['both'])
          expect(tempFilesOf('both')).toHaveLength(0)
          expect(corruptFilesOf('both')).toHaveLength(1)
          expect(textIn(join(dirOf('both'), corruptFilesOf('both')[0]!))).toBe('uncommitted')
          expect(textIn(join(dirOf('both'), 'session.jsonl'))).toBe('committed')
        })

        it('keeps a truncated temp file as session.jsonl.corrupt-*, never deleting it, and does not list the session', async () => {
          folder('cut', { 'session.jsonl.tmp': TRUNCATED })

          const sessions = await list(root)

          expect(ids(sessions)).toEqual([])
          const kept = corruptFilesOf('cut')
          expect(kept).toHaveLength(1)
          expect(readFileSync(join(dirOf('cut'), kept[0]!), 'utf-8')).toBe(TRUNCATED)
          expect(existsSync(join(dirOf('cut'), 'session.jsonl.tmp'))).toBe(false)
          expect(existsSync(join(dirOf('cut'), 'session.jsonl'))).toBe(false)
        })

        it('prefers a valid temp file over an invalid session.jsonl, setting the invalid one aside', async () => {
          folder('bad-main', {
            'session.jsonl': TRUNCATED,
            'session.jsonl.tmp': fileContent('bad-main', 'the good copy'),
          })

          const sessions = await list(root)

          expect(ids(sessions)).toEqual(['bad-main'])
          expect(textIn(join(dirOf('bad-main'), 'session.jsonl'))).toBe('the good copy')
          const kept = corruptFilesOf('bad-main')
          expect(kept).toHaveLength(1)
          expect(readFileSync(join(dirOf('bad-main'), kept[0]!), 'utf-8')).toBe(TRUNCATED)
        })

        it('keeps an invalid session.jsonl in place when the temp file is invalid too, and sets the temp file aside', async () => {
          folder('both-bad', { 'session.jsonl': TRUNCATED, 'session.jsonl.tmp': '' })

          const sessions = await list(root)

          expect(ids(sessions)).toEqual([])
          expect(readFileSync(join(dirOf('both-bad'), 'session.jsonl'), 'utf-8')).toBe(TRUNCATED)
          expect(corruptFilesOf('both-bad')).toHaveLength(1)
          expect(existsSync(join(dirOf('both-bad'), 'session.jsonl.tmp'))).toBe(false)
        })

        it('handles a stray header patch temp file the same safe way', async () => {
          folder('hdr-only', { 'session.jsonl.header.tmp': fileContent('hdr-only', 'from header tmp') })
          folder('hdr-extra', {
            'session.jsonl': fileContent('hdr-extra', 'committed'),
            'session.jsonl.header.tmp': fileContent('hdr-extra', 'committed'),
          })
          folder('hdr-cut', { 'session.jsonl.header.tmp': TRUNCATED })

          const sessions = await list(root)

          expect(ids(sessions)).toEqual(['hdr-extra', 'hdr-only'])
          expect(textIn(join(dirOf('hdr-only'), 'session.jsonl'))).toBe('from header tmp')
          expect(corruptFilesOf('hdr-extra')).toHaveLength(1)
          expect(corruptFilesOf('hdr-cut')).toHaveLength(1)
          expect(existsSync(join(dirOf('hdr-cut'), 'session.jsonl.header.tmp'))).toBe(false)
        })

        it('picks the newer of two valid temp files and sets the other aside', async () => {
          folder('two', {
            'session.jsonl.tmp': fileContent('two', 'older'),
            'session.jsonl.header.tmp': fileContent('two', 'newer'),
          })
          utimesSync(join(dirOf('two'), 'session.jsonl.tmp'), new Date(1_000_000), new Date(1_000_000))
          utimesSync(join(dirOf('two'), 'session.jsonl.header.tmp'), new Date(2_000_000), new Date(2_000_000))

          await list(root)

          expect(textIn(join(dirOf('two'), 'session.jsonl'))).toBe('newer')
          expect(corruptFilesOf('two')).toHaveLength(1)
        })

        it('leaves healthy folders alone and is idempotent', async () => {
          folder('ok', { 'session.jsonl': fileContent('ok', 'fine') })
          folder('cut', { 'session.jsonl.tmp': TRUNCATED })

          await list(root)
          const after = filesOf('cut')
          await list(root)

          expect(filesOf('ok')).toEqual(['session.jsonl'])
          expect(filesOf('cut')).toEqual(after)
        })

        it('does not touch the temp file of a write in flight in this process', async () => {
          folder('busy', { 'session.jsonl.tmp': TRUNCATED }) // a half-written temp file
          const end = beginAtomicWrite(join(dirOf('busy'), 'session.jsonl'))
          try {
            await list(root)
            expect(filesOf('busy')).toEqual(['session.jsonl.tmp'])
          } finally {
            end()
          }
        })
      })
    }

    it('an unreadable session.jsonl (not a parse failure) leaves the whole folder alone', () => {
      // A directory where the file should be: open succeeds nowhere, the error is not ENOENT
      folder('weird', { 'session.jsonl.tmp': fileContent('weird', 'x') })
      mkdirSync(join(dirOf('weird'), 'session.jsonl'))

      const result = recoverSessionFolder(dirOf('weird'))

      expect(result.outcome).toBe('none')
      expect(filesOf('weird')).toEqual(['session.jsonl', 'session.jsonl.tmp'])
    })

    it('async: an unreadable session.jsonl leaves its folder alone and listSessionsAsync still lists the others', async () => {
      folder('weird', { 'session.jsonl.tmp': fileContent('weird', 'x') })
      mkdirSync(join(dirOf('weird'), 'session.jsonl'))
      folder('ok', { 'session.jsonl.tmp': fileContent('ok', 'y') })

      expect((await recoverSessionFolderAsync(dirOf('weird'))).outcome).toBe('none')
      const listed = await listSessionsAsync(root, { perFileTimeoutMs: 2000 })

      expect(ids(listed)).toEqual(['ok'])
      expect(filesOf('weird')).toEqual(['session.jsonl', 'session.jsonl.tmp'])
    })

    it('reports quarantine beside a committed copy and is idempotent', () => {
      folder('with-main', { 'session.jsonl': fileContent('with-main', 'x'), 'session.jsonl.tmp': TRUNCATED })
      expect(recoverSessionFolder(dirOf('with-main')).outcome).toBe('quarantined')
      expect(recoverSessionFolder(dirOf('with-main')).outcome).toBe('none')
    })

    it('plans only complete candidates for promotion', () => {
      const complete = { name: 'session.jsonl.tmp', state: 'valid', mtimeMs: 1, complete: true } as const
      const partial = { name: 'session.jsonl.header.tmp', state: 'valid', mtimeMs: 2, complete: false } as const
      expect(planSessionRecovery('missing', [partial, complete])).toEqual([
        { op: 'promote', name: complete.name },
        { op: 'quarantine', name: partial.name },
      ])
      expect(planSessionRecovery('valid', [complete])).toEqual([{ op: 'quarantine', name: complete.name }])
      expect(planSessionRecovery('unreadable', [{ name: 'session.jsonl.tmp', state: 'valid', mtimeMs: 1 }])).toEqual([])
      expect(planSessionRecovery('missing', [{ name: 'session.jsonl.tmp', state: 'unreadable', mtimeMs: 1 }])).toEqual([])
    })
  })

  describe('recovery under concurrency and hostile files (security review of #185)', () => {
    const silence = () => spyOn(console, 'warn').mockImplementation(() => {})

    it('a sync and an async recovery of the same folders never lose a session.jsonl (40 rounds)', async () => {
      const warn = silence()
      try {
        for (let round = 0; round < 40; round++) {
          const a = `race-a-${round}`
          const b = `race-b-${round}`
          folder(a, { 'session.jsonl.tmp': fileContent(a, `only copy ${round}`) }) // main missing
          folder(b, { 'session.jsonl': TRUNCATED, 'session.jsonl.tmp': fileContent(b, `good copy ${round}`) }) // main invalid
          const jobs = [
            listSessionsAsync(root),
            Promise.resolve().then(() => listSessions(root)),
            recoverSessionFolderAsync(dirOf(a)),
            Promise.resolve().then(() => recoverSessionFolder(dirOf(b))),
            listSessionsAsync(root),
          ]
          await Promise.all(jobs)
          for (const [id, text] of [[a, `only copy ${round}`], [b, `good copy ${round}`]] as const) {
            expect(textIn(join(dirOf(id), 'session.jsonl'))).toBe(text)
            expect(existsSync(join(dirOf(id), 'session.jsonl.tmp'))).toBe(false)
          }
          // the invalid main of b was kept aside once, never more
          expect(corruptFilesOf(a)).toHaveLength(0)
          expect(corruptFilesOf(b)).toHaveLength(1)
        }
      } finally {
        warn.mockRestore()
      }
    }, 30_000)

    it('a folder already being recovered is skipped by a second caller', () => {
      const warn = silence()
      try {
        folder('busy-rec', { 'session.jsonl.tmp': fileContent('busy-rec', 'x') })
        let nested: string | undefined
        recoveryTestHooks.beforeAction = () => {
          recoveryTestHooks.beforeAction = undefined
          nested = recoverSessionFolder(dirOf('busy-rec')).outcome
        }
        expect(recoverSessionFolder(dirOf('busy-rec')).outcome).toBe('recovered')
        expect(nested).toBe('none')
        expect(textIn(join(dirOf('busy-rec'), 'session.jsonl'))).toBe('x')
      } finally {
        recoveryTestHooks.beforeAction = undefined
        warn.mockRestore()
      }
    })

    it('stops when a file changed between looking and acting, and leaves the folder as it is', () => {
      const warn = silence()
      try {
        folder('moved', { 'session.jsonl': TRUNCATED, 'session.jsonl.tmp': fileContent('moved', 'good') })
        recoveryTestHooks.beforeAction = () => {
          recoveryTestHooks.beforeAction = undefined
          // another actor replaced session.jsonl with a complete file after recovery had read it
          writeFileSync(join(dirOf('moved'), 'session.jsonl'), fileContent('moved', 'someone else wrote this'))
        }
        const result = recoverSessionFolder(dirOf('moved'))
        expect(result.outcome).toBe('none')
        expect(textIn(join(dirOf('moved'), 'session.jsonl'))).toBe('someone else wrote this')
        expect(filesOf('moved')).toEqual(['session.jsonl', 'session.jsonl.tmp'])
      } finally {
        recoveryTestHooks.beforeAction = undefined
        warn.mockRestore()
      }
    })

    it('never promotes over a session.jsonl that appeared meanwhile', () => {
      const warn = silence()
      try {
        folder('appeared', { 'session.jsonl.tmp': fileContent('appeared', 'tmp copy') })
        recoveryTestHooks.beforeAction = () => {
          recoveryTestHooks.beforeAction = undefined
          writeFileSync(join(dirOf('appeared'), 'session.jsonl'), fileContent('appeared', 'newly written'))
        }
        recoverSessionFolder(dirOf('appeared'))
        expect(textIn(join(dirOf('appeared'), 'session.jsonl'))).toBe('newly written')
        expect(textIn(join(dirOf('appeared'), 'session.jsonl.tmp'))).toBe('tmp copy')
      } finally {
        recoveryTestHooks.beforeAction = undefined
        warn.mockRestore()
      }
    })

    it('never overwrites an earlier .corrupt-* file, even when the timestamp is the same', () => {
      const warn = silence()
      const now = spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
      try {
        folder('twice', { 'session.jsonl.tmp': `${TRUNCATED}-first` })
        recoverSessionFolder(dirOf('twice'))
        writeFileSync(join(dirOf('twice'), 'session.jsonl.tmp'), `${TRUNCATED}-second`)
        ageLegacyTemp(join(dirOf('twice'), 'session.jsonl.tmp'))
        recoverSessionFolder(dirOf('twice'))

        const kept = corruptFilesOf('twice')
        expect(kept).toHaveLength(2)
        expect(kept.map(f => readFileSync(join(dirOf('twice'), f), 'utf-8')).sort()).toEqual([`${TRUNCATED}-first`, `${TRUNCATED}-second`])
      } finally {
        now.mockRestore()
        warn.mockRestore()
      }
    })

    const posix = process.platform === 'win32' ? it.skip : it

    posix('protects a separate process paused after fsync and recovers its snapshot after interruption', async () => {
      folder('other-process', { 'session.jsonl': fileContent('other-process', 'committed') })
      const file = join(dirOf('other-process'), 'session.jsonl')
      const moduleUrl = new URL('../../utils/atomic-replace.ts', import.meta.url).href
      const child = Bun.spawn([process.execPath, '--eval', `
        import { atomicWriteFile, setAtomicReplaceOpsForTests } from ${JSON.stringify(moduleUrl)};
        setAtomicReplaceOpsForTests({ rename: async () => {
          console.log('ready');
          await new Promise(() => setInterval(() => {}, 1000));
        } });
        await atomicWriteFile(process.argv[1], process.argv[2], { mode: 0o600 });
      `, file, fileContent('other-process', 'interrupted')], { stdout: 'pipe', stderr: 'inherit' })
      try {
        const output = await child.stdout.getReader().read()
        expect(new TextDecoder().decode(output.value).trim()).toBe('ready')
        const [name] = tempFilesOf('other-process')
        expect(name).toContain(`.${child.pid}.`)
        ageLegacyTemp(join(dirname(file), name!))
        expect(recoverSessionFolder(dirname(file)).outcome).toBe('none')
        expect((await recoverSessionFolderAsync(dirname(file))).outcome).toBe('none')
        expect(textIn(join(dirname(file), name!))).toBe('interrupted')
      } finally {
        child.kill('SIGKILL')
        await child.exited
      }
      const result = recoverSessionFolder(dirname(file))
      expect(result.outcome).toBe('quarantined')
      expect(textIn(file)).toBe('committed')
      expect(textIn(result.quarantined[0]!)).toBe('interrupted')
      expect(lstatSync(result.quarantined[0]!).mode & 0o777).toBe(0o600)
    })

    it('waits for a fresh legacy temp and recovers it after the quiet period', () => {
      folder('fresh', {})
      const path = join(dirOf('fresh'), 'session.jsonl.header.tmp')
      writeFileSync(path, fileContent('fresh', 'legacy save'))
      expect(recoverSessionFolder(dirOf('fresh')).outcome).toBe('none')
      ageLegacyTemp(path)
      expect(recoverSessionFolder(dirOf('fresh')).outcome).toBe('recovered')
      expect(textIn(join(dirOf('fresh'), 'session.jsonl'))).toBe('legacy save')
    })

    it('prefers a complete older candidate over newer files with valid headers and broken bodies', () => {
      for (const [id, breakBody] of [
        ['cut-last', (content: string) => content.slice(0, -8)],
        ['missing-body', (content: string) => content.split('\n')[0]! + '\n'],
        ['bad-middle', (content: string) => content.replace('\n', '\n{bad json}\n')],
      ] as const) {
        const complete = fileContent(id, 'complete copy')
        const partial = breakBody(fileContent(id, 'newer but incomplete'))
        folder(id, { 'session.jsonl.header.tmp': complete, 'session.jsonl.tmp': partial })
        utimesSync(join(dirOf(id), 'session.jsonl.header.tmp'), new Date(1_000_000), new Date(1_000_000))
        const result = recoverSessionFolder(dirOf(id))
        expect(result.outcome).toBe('recovered')
        expect(readFileSync(join(dirOf(id), 'session.jsonl'), 'utf8')).toBe(complete)
        expect(readFileSync(result.quarantined[0]!, 'utf8')).toBe(partial)
      }
    })

    it('keeps a complete fallback with no final newline when the legacy count matches', () => {
      const id = 'legacy-no-newline'
      const bytes = fileContent(id, 'legacy save').trimEnd()
      folder(id, { 'session.jsonl.tmp': bytes })
      expect(recoverSessionFolder(dirOf(id)).outcome).toBe('recovered')
      expect(readFileSync(join(dirOf(id), 'session.jsonl'), 'utf8')).toBe(bytes)
    })

    it('does not promote a transcript with weakened privacy when another snapshot is Private', () => {
      const id = 'private-crash'
      const latest = fileContent(id, 'later public copy')
      const [header, message] = latest.split('\n')
      folder(id, {
        'session.jsonl.tmp': latest,
        'session.jsonl.header.tmp': JSON.stringify({ ...JSON.parse(header!), isPrivate: true }) + '\n' + message!.slice(0, -4),
      })
      expect(recoverSessionFolder(dirOf(id)).outcome).toBe('none')
      expect(tempFilesOf(id)).toHaveLength(2)
      expect(existsSync(join(dirOf(id), 'session.jsonl'))).toBe(false)
    })

    it('finishes promotion when an earlier recovery died after linking the canonical name', () => {
      const id = 'after-recovery-link'
      folder(id, { 'session.jsonl.tmp': fileContent(id, 'only copy') })
      const canonical = join(dirOf(id), 'session.jsonl')
      linkSync(join(dirOf(id), 'session.jsonl.tmp'), canonical)
      expect(recoverSessionFolder(dirOf(id)).outcome).toBe('recovered')
      expect(filesOf(id)).toEqual(['session.jsonl'])
      expect(textIn(canonical)).toBe('only copy')
      expect(lstatSync(canonical).nlink).toBe(1)
    })

    it('finishes restoring an existing commit after a crash during interrupted recovery', () => {
      const id = 'after-restore-link'
      const saved = 'session.jsonl.corrupt-123'
      folder(id, { [saved]: fileContent(id, 'committed bytes') })
      const canonical = join(dirOf(id), 'session.jsonl')
      linkSync(join(dirOf(id), saved), canonical)
      expect(recoverSessionFolder(dirOf(id)).outcome).toBe('recovered')
      expect(filesOf(id)).toEqual(['session.jsonl'])
      expect(textIn(canonical)).toBe('committed bytes')
    })

    posix('restricts permissions when retaining a write that failed over a legacy public-readable file', () => {
      const id = 'legacy-mode'
      folder(id, { 'session.jsonl': fileContent(id, 'committed') })
      const file = join(dirOf(id), 'session.jsonl')
      chmodSync(file, 0o644)
      restore = setAtomicReplaceOpsForTests({ renameSync: () => { throw new Error('write interrupted') } })
      expect(() => writeSessionJsonl(file, stored(id, 'interrupted', { isPrivate: true }))).toThrow('write interrupted')
      expect(lstatSync(file).mode & 0o777).toBe(0o644)
      expect(lstatSync(join(dirOf(id), tempFilesOf(id)[0]!)).mode & 0o777).toBe(0o600)
    })

    posix('preserves existing files at old temporary names during each write path', async () => {
      folder('exclusive', { 'session.jsonl': fileContent('exclusive', 'original') })
      const outside = join(root, 'unrelated.txt')
      writeFileSync(outside, 'unrelated contents')
      const file = join(dirOf('exclusive'), 'session.jsonl')
      symlinkSync(outside, file + '.tmp')
      symlinkSync(outside, file + '.header.tmp')
      writeSessionJsonl(file, stored('exclusive', 'sync'))
      const queue = new SessionPersistenceQueue(10_000)
      queue.enqueue(stored('exclusive', 'async'))
      await queue.flush('exclusive')
      expect(await rewriteSessionHeader(file, { name: 'patched' })).toBe(true)
      expect(loadSession(root, 'exclusive')).toMatchObject({ name: 'patched', messages: [{ content: 'async' }] })
      expect(readFileSync(outside, 'utf8')).toBe('unrelated contents')
      expect(lstatSync(file + '.tmp').isSymbolicLink()).toBe(true)
      expect(lstatSync(file + '.header.tmp').isSymbolicLink()).toBe(true)
    })

    posix('never promotes a symlinked session.jsonl.tmp, and sets the link aside without touching its target', async () => {
      const warn = silence()
      try {
        // a complete, valid session file somewhere else (outside the session folder)
        const outside = join(root, 'outside-session.jsonl')
        const outsideBytes = fileContent('victim', 'outside content')
        writeFileSync(outside, outsideBytes)
        for (const list of [(r: string) => listSessions(r), (r: string) => listSessionsAsync(r)]) {
          const id = `linked-${list.length}-${Math.random().toString(36).slice(2, 6)}`
          mkdirSync(dirOf(id), { recursive: true })
          symlinkSync(outside, join(dirOf(id), 'session.jsonl.tmp'))
          ageLegacyTemp(join(dirOf(id), 'session.jsonl.tmp'))

          const listed = await list(root)

          expect(ids(listed)).not.toContain(id)
          expect(existsSync(join(dirOf(id), 'session.jsonl'))).toBe(false)
          const kept = corruptFilesOf(id)
          expect(kept).toHaveLength(1)
          expect(lstatSync(join(dirOf(id), kept[0]!)).isSymbolicLink()).toBe(true) // the link was renamed
          expect(existsSync(join(dirOf(id), 'session.jsonl.tmp'))).toBe(false)
          expect(readFileSync(outside, 'utf-8')).toBe(outsideBytes)
        }
      } finally {
        warn.mockRestore()
      }
    })

    posix('a symlinked header temp file is handled the same, and the link is preserved beside a valid session.jsonl', () => {
      const warn = silence()
      try {
        const outside = join(root, 'outside-2.jsonl')
        const outsideBytes = fileContent('victim', 'outside content')
        writeFileSync(outside, outsideBytes)
        folder('l-hdr', {})
        symlinkSync(outside, join(dirOf('l-hdr'), 'session.jsonl.header.tmp'))
        ageLegacyTemp(join(dirOf('l-hdr'), 'session.jsonl.header.tmp'))
        recoverSessionFolder(dirOf('l-hdr'))
        expect(existsSync(join(dirOf('l-hdr'), 'session.jsonl'))).toBe(false)
        expect(corruptFilesOf('l-hdr')).toHaveLength(1)

        folder('l-ok', { 'session.jsonl': fileContent('l-ok', 'committed') })
        symlinkSync(outside, join(dirOf('l-ok'), 'session.jsonl.tmp'))
        ageLegacyTemp(join(dirOf('l-ok'), 'session.jsonl.tmp'))
        recoverSessionFolder(dirOf('l-ok'))
        expect(corruptFilesOf('l-ok')).toHaveLength(1)
        expect(textIn(join(dirOf('l-ok'), 'session.jsonl'))).toBe('committed')
        expect(readFileSync(outside, 'utf-8')).toBe(outsideBytes)
      } finally {
        warn.mockRestore()
      }
    })

    posix('a symlinked main file is left alone with its temp files', () => {
      const real = join(root, 'real-main.jsonl')
      writeFileSync(real, fileContent('m', 'real'))
      folder('l-main', { 'session.jsonl.tmp': fileContent('l-main', 'tmp copy') })
      symlinkSync(real, join(dirOf('l-main'), 'session.jsonl'))
      expect(recoverSessionFolder(dirOf('l-main')).outcome).toBe('none')
      expect(filesOf('l-main')).toEqual(['session.jsonl', 'session.jsonl.tmp'])
    })
  })

  describe('a directory fsync failure after a committed rename (security review of #185)', () => {
    const failDirSync = () => setAtomicReplaceOpsForTests({
      syncDirectory: async () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }) },
      syncDirectorySync: () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }) },
    })

    it('the persistence queue write is committed and does not report an error', async () => {
      const warn = spyOn(console, 'warn').mockImplementation(() => {})
      const error = spyOn(console, 'error').mockImplementation(() => {})
      try {
        const queue = new SessionPersistenceQueue(10_000)
        queue.enqueue(stored('dirsync', 'before'))
        await queue.flush('dirsync')
        restore = failDirSync()
        queue.enqueue(stored('dirsync', 'after'))
        await queue.flush('dirsync')
        expect(textIn(getSessionFilePath(root, 'dirsync'))).toBe('after')
        expect(error).not.toHaveBeenCalled()
        expect(warn).toHaveBeenCalled()
      } finally {
        warn.mockRestore()
        error.mockRestore()
      }
    })

    it('rewriteSessionHeader returns true and keeps the new header, and its temp copy is gone', async () => {
      const warn = spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const file = getSessionFilePath(root, 'dirsync-hdr')
        mkdirSync(dirname(file), { recursive: true })
        writeSessionJsonl(file, stored('dirsync-hdr', 'body'))
        restore = failDirSync()
        let beforeReplace = 0
        await expect(rewriteSessionHeader(file, { projectId: 'p' }, () => { beforeReplace++ })).resolves.toBe(true)
        expect(JSON.parse(readFileSync(file, 'utf-8').split('\n')[0]!).projectId).toBe('p')
        expect(textIn(file)).toBe('body')
        expect(tempFilesOf('dirsync-hdr')).toHaveLength(0)
        expect(beforeReplace).toBe(1)
      } finally {
        warn.mockRestore()
      }
    })
  })
})
