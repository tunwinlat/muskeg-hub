import { expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { saveConfig, addWorkspace } from '@craft-agent/shared/config'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { registerSessionsHandlers } from './sessions'

it('only confirms absence for an attached workspace with accessible storage after startup', async () => {
  const root = mkdtempSync(join(tmpdir(), 'absence-workspace-'))
  saveConfig({ workspaces: [], activeWorkspaceId: null, activeSessionId: null })
  const workspace = addWorkspace({ name: 'Synthetic', rootPath: root })
  mkdirSync(join(root, 'sessions', 'witness'))
  writeFileSync(join(root, 'sessions', 'witness', 'session.jsonl'), '{"id":"witness"}\n')
  let finish!: () => void
  let ready = new Promise<void>(resolve => { finish = resolve })
  let current: any = null
  let witness: any = { id: 'witness', workspaceId: workspace.id, isPrivate: false }
  let witnessReads = 0
  let changeWitness = false
  let witnessPath = join(root, 'sessions', 'witness')
  let failRead = false
  const manager = {
    getSessionSnapshot: (id: string) => id === 'witness' ? (++witnessReads > 1 && changeWitness ? { ...witness, isPrivate: true } : witness) : current,
    getSessionPath: () => witnessPath,
    getSession: async () => { if (failRead) throw new Error('read failed'); return current },
    waitForSessionsLoaded: () => ready,
  }
  const handlers = new Map<string, Function>()
  const server = { handle: (name: string, fn: Function) => handlers.set(name, fn) }
  const logger = { info() {}, warn() {}, error() {}, debug() {} }
  registerSessionsHandlers(server as never, { sessionManager: manager, platform: { logger } } as never)
  const call = (id: string, opt?: { recoveryAbsence?: boolean; witnessId?: string }, workspaceId: string | null = workspace.id) => handlers.get(RPC_CHANNELS.sessions.GET_MESSAGES)!({ clientId: 'client', workspaceId }, id, opt?.recoveryAbsence ? { witnessId: 'witness', ...opt } : opt)
  failRead = true
  await expect(call('missing', { recoveryAbsence: true })).rejects.toThrow('read failed')
  failRead = false
  expect(await call('missing')).toBeNull()
  expect(await call('missing', { recoveryAbsence: true }, null)).toBeNull()
  let settled = false
  const pending = call('missing', { recoveryAbsence: true }).then((value: unknown) => { settled = true; return value })
  await Promise.resolve()
  expect(settled).toBe(false)
  finish()
  expect(await pending).toEqual({ recoveryStatus: 'absent' })
  witnessPath = join(root, 'other', 'witness')
  mkdirSync(witnessPath, { recursive: true })
  expect(await call('missing', { recoveryAbsence: true })).toBeNull()
  witnessPath = join(root, 'sessions', 'witness')
  if (process.platform !== 'win32') {
    renameSync(join(root, 'sessions', 'witness'), join(root, 'sessions', 'witness-original'))
    symlinkSync(join(root, 'sessions', 'witness-original'), join(root, 'sessions', 'witness'))
    expect(await call('missing', { recoveryAbsence: true })).toBeNull()
    renameSync(join(root, 'sessions', 'witness'), join(root, 'sessions', 'witness-link'))
    renameSync(join(root, 'sessions', 'witness-original'), join(root, 'sessions', 'witness'))
  }
  expect(await call('missing', { recoveryAbsence: true, witnessId: '' })).toBeNull()
  writeFileSync(join(root, 'sessions', 'witness', 'session.jsonl'), '{"id":"witness","isPrivate":true}\n')
  expect(await call('missing', { recoveryAbsence: true })).toBeNull()
  writeFileSync(join(root, 'sessions', 'witness', 'session.jsonl'), '{"id":"other"}\n')
  expect(await call('missing', { recoveryAbsence: true })).toBeNull()
  writeFileSync(join(root, 'sessions', 'witness', 'session.jsonl'), '{"id":"witness","isPrivate":"true"}\n')
  expect(await call('missing', { recoveryAbsence: true })).toBeNull()
  writeFileSync(join(root, 'sessions', 'witness', 'session.jsonl'), '{"id":"witness"}\n')
  witness = { ...witness, workspaceId: 'foreign' }
  expect(await call('missing', { recoveryAbsence: true })).toBeNull()
  witness = { ...witness, workspaceId: workspace.id, isPrivate: true }
  expect(await call('missing', { recoveryAbsence: true })).toBeNull()
  witness = { ...witness, isPrivate: false }
  witnessReads = 0
  changeWitness = true
  expect(await call('missing', { recoveryAbsence: true })).toBeNull()
  changeWitness = false
  expect(await call('../invalid', { recoveryAbsence: true })).toBeNull()
  mkdirSync(join(root, 'sessions', 'present'))
  expect(await call('present', { recoveryAbsence: true })).toBeNull()
  current = { id: 'present', workspaceId: workspace.id, messages: [] }
  expect(await call('present', { recoveryAbsence: true })).toEqual(current)
  current = null
  ready = new Promise<void>(resolve => { finish = resolve })
  const racing = call('late', { recoveryAbsence: true })
  current = { id: 'late', workspaceId: workspace.id, isPrivate: true, messages: [] }
  finish()
  await expect(racing).rejects.toThrow('PRIVATE_LOCKED')
  current = null
  ready = Promise.reject(new Error('startup failed'))
  expect(await call('missing', { recoveryAbsence: true })).toBeNull()
  ready = Promise.resolve()
  renameSync(join(root, 'sessions'), join(root, 'sessions-unavailable'))
  expect(await call('missing', { recoveryAbsence: true })).toBeNull()
  mkdirSync(join(root, 'sessions'))
  mkdirSync(join(root, 'sessions', 'newly-created'))
  writeFileSync(join(root, 'sessions', 'newly-created', 'session.jsonl'), '{"id":"newly-created"}\n')
  expect(await call('missing', { recoveryAbsence: true })).toBeNull()
  writeFileSync(join(root, 'sessions', 'missing'), 'uncertain')
  expect(await call('missing', { recoveryAbsence: true })).toBeNull()
  writeFileSync(join(root, 'config.json'), '{invalid')
  expect(await call('other', { recoveryAbsence: true })).toBeNull()
  renameSync(root, `${root}-unmounted`)
  expect(await call('other', { recoveryAbsence: true })).toBeNull()
  expect(existsSync(root)).toBe(false)
})
