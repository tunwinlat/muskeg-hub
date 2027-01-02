import { expect, it } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createSession, loadSession } from './storage'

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
