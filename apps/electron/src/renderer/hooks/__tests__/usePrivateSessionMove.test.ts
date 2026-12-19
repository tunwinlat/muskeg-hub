import { describe, it, expect, beforeAll } from 'bun:test'
import i18n from 'i18next'
import en from '../../../../../../packages/shared/src/i18n/locales/en.json'
import { canMovePrivateSession, runPrivateMove } from '../usePrivateSessionMove'

beforeAll(async () => {
  if (!i18n.isInitialized) await i18n.init({ lng: 'en', resources: { en: { translation: en } }, interpolation: { escapeValue: false } })
})

const enabled = new Set(['ws-1'])
const unlocked = new Set(['ws-1'])
const none = new Set<string>()

describe('canMovePrivateSession (#13)', () => {
  it('does not offer "Move out of Private" while Private is locked', () => {
    expect(canMovePrivateSession({ id: 's', workspaceId: 'ws-1', isPrivate: true }, enabled, none)).toBe(false)
  })

  it('offers "Move out of Private" once the workspace is unlocked in this window', () => {
    expect(canMovePrivateSession({ id: 's', workspaceId: 'ws-1', isPrivate: true }, enabled, unlocked)).toBe(true)
  })

  it('does not count another workspace\'s unlock', () => {
    expect(canMovePrivateSession({ id: 's', workspaceId: 'ws-2', isPrivate: true }, enabled, unlocked)).toBe(false)
    expect(canMovePrivateSession({ id: 's', isPrivate: true }, enabled, unlocked)).toBe(false)
  })

  it('still offers "Move to Private" when Private sessions are on, locked or not', () => {
    expect(canMovePrivateSession({ id: 's', workspaceId: 'ws-1' }, enabled, none)).toBe(true)
    expect(canMovePrivateSession({ id: 's', workspaceId: 'ws-2' }, enabled, none)).toBe(false)
  })
})

describe('runPrivateMove', () => {
  function recorder() {
    const toasts: string[] = []
    return {
      toasts,
      notify: {
        success: ((msg: string) => { toasts.push(`ok:${msg}`) }) as never,
        error: ((msg: string) => { toasts.push(`err:${msg}`) }) as never,
      },
    }
  }

  it('moves out of Private with setPrivate:false', async () => {
    const calls: unknown[][] = []
    const api = { sessionCommand: async (...args: unknown[]) => { calls.push(args) } } as never
    const { notify, toasts } = recorder()
    expect(await runPrivateMove({ id: 's', workspaceId: 'ws-1', isPrivate: true }, api, notify)).toBe('moved')
    expect(calls).toEqual([['s', { type: 'setPrivate', isPrivate: false }]])
    expect(toasts).toEqual(['ok:Moved out of Private'])
  })

  it('reports PRIVATE_LOCKED (by code) as locked, without an error toast', async () => {
    const api = { sessionCommand: async () => { throw Object.assign(new Error('nope'), { code: 'PRIVATE_LOCKED' }) } } as never
    const { notify, toasts } = recorder()
    expect(await runPrivateMove({ id: 's', workspaceId: 'ws-1', isPrivate: true }, api, notify)).toBe('locked')
    expect(toasts).toEqual([])
  })

  it('reports PRIVATE_LOCKED that crossed the Electron contextBridge (message only) as locked', async () => {
    const api = { sessionCommand: async () => { throw new Error("Error invoking remote method: PRIVATE_LOCKED: Private sessions are locked") } } as never
    const { notify } = recorder()
    expect(await runPrivateMove({ id: 's', workspaceId: 'ws-1', isPrivate: true }, api, notify)).toBe('locked')
  })

  it('shows other failures as an error toast', async () => {
    const api = { sessionCommand: async () => { throw new Error('disk full') } } as never
    const { notify, toasts } = recorder()
    expect(await runPrivateMove({ id: 's', workspaceId: 'ws-1', isPrivate: true }, api, notify)).toBe('failed')
    expect(toasts).toEqual(['err:Could not move out of Private'])
  })
})
