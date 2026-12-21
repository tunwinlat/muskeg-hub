import { describe, it, expect } from 'bun:test'
import { canRetireAbsentSession, chooseRecoveryWitness, createStaleReconnectRecovery, getSessionsToRefreshAfterStaleReconnect, recoverReconnectSessions, refreshSessionWithRetry, type SessionRefreshResult } from '../reconnect-recovery'
import type { SessionMeta } from '@/atoms/sessions'

function meta(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: overrides.id ?? 'session',
    workspaceId: overrides.workspaceId ?? 'workspace',
    isProcessing: overrides.isProcessing ?? false,
    ...overrides,
  }
}

describe('getSessionsToRefreshAfterStaleReconnect', () => {
  it('includes the active session and loaded processing sessions, but not unopened ones', () => {
    const metaMap = new Map<string, SessionMeta>([
      ['active', meta({ id: 'active' })],
      ['processing', meta({ id: 'processing', isProcessing: true })],
      ['unopened', meta({ id: 'unopened', isProcessing: true })],
      ['other', meta({ id: 'other' })],
    ])

    expect(getSessionsToRefreshAfterStaleReconnect(metaMap, 'active', new Set(['processing']))).toEqual([
      'active',
      'processing',
    ])
  })

  it('includes the idle visible split sibling and leaves idle offscreen cache to lazy loading', () => {
    const metadata = new Map([
      ['focused', meta({ id: 'focused' })],
      ['sibling', meta({ id: 'sibling' })],
      ['offscreen', meta({ id: 'offscreen' })],
    ])
    const loaded = new Set(metadata.keys())
    const visible = new Set(['focused', 'sibling'])
    expect(getSessionsToRefreshAfterStaleReconnect(metadata, 'focused', loaded, metadata, visible)).toEqual(['focused', 'sibling'])
  })

  it('deduplicates the active session when it is already processing', () => {
    const metaMap = new Map<string, SessionMeta>([
      ['active', meta({ id: 'active', isProcessing: true })],
    ])

    expect(getSessionsToRefreshAfterStaleReconnect(metaMap, 'active', new Set(['active']))).toEqual(['active'])
  })

  it('refreshes a loaded run that finished while disconnected', () => {
    const previous = new Map([['finished', meta({ id: 'finished', isProcessing: true })]])
    const current = new Map([['finished', meta({ id: 'finished' })]])
    expect(getSessionsToRefreshAfterStaleReconnect(current, null, new Set(['finished']), previous)).toEqual(['finished'])
  })
})

describe('reconnect orchestration', () => {
  it('uses only a distinct public pre-reconnect session in the attached workspace as witness', () => {
    const prior = new Map([['old', meta({ id: 'old', workspaceId: 'ws' })], ['secret', meta({ id: 'secret', workspaceId: 'ws', isPrivate: true })]])
    const tracker = createStaleReconnectRecovery()
    const recovery = tracker.begin(true, 1, prior)!
    const current = new Map([...prior, ['new', meta({ id: 'new', workspaceId: 'ws' })]] as const)
    expect(chooseRecoveryWitness(recovery.witnesses, current, 'ws', 'deleted', new Set(['new', 'secret', 'old']))).toBe('old')
    expect(chooseRecoveryWitness(recovery.witnesses, current, 'ws', 'old', new Set())).toBeUndefined()
    expect(chooseRecoveryWitness(recovery.witnesses, current, 'other', 'deleted', new Set())).toBeUndefined()
    current.set('old', meta({ id: 'old', workspaceId: 'ws', isPrivate: true }))
    expect(chooseRecoveryWitness(recovery.witnesses, current, 'ws', 'deleted', new Set())).toBeUndefined()
    expect(tracker.begin(false, 1, new Map([['new', meta({ id: 'new', workspaceId: 'ws' })]]))?.witnesses.has('new')).toBe(false)
  })
  it('only accepts absence scoped to the target workspace', () => {
    expect(canRetireAbsentSession('ws-a', 'ws-a')).toBe(true)
    expect(canRetireAbsentSession('ws-b', 'ws-a')).toBe(false)
    expect(canRetireAbsentSession(undefined, null)).toBe(false)
    expect(canRetireAbsentSession(undefined, 'ws-a')).toBe(true)
  })
  it('refreshes visible targets first, retires confirmed absence and retains transient failures', async () => {
    const pending = new Set(['deleted', 'transient'])
    const calls: string[] = []
    await recoverReconnectSessions({
      stale: true, selected: 'visible', pendingTargets: pending,
      prepare: async () => ['visible'],
      refresh: id => refreshSessionWithRetry(async () => {
        calls.push(id)
        return id === 'deleted' ? 'deleted' : id === 'visible' ? 'refreshed' : 'failed'
      }, { delaysMs: [1, 2], sleep: async () => {} }),
    })
    expect(calls).toEqual(['visible', 'deleted', 'transient', 'transient', 'transient'])
    expect([...pending]).toEqual(['transient'])
  })

  it('carries the stale gap and unfinished targets across replay reconnects', async () => {
    const tracker = createStaleReconnectRecovery()
    const stale = tracker.begin(true, 0)!
    stale.targets.add('finished-while-disconnected')
    let finishMetadata!: () => void
    const metadata = new Promise<void>(resolve => { finishMetadata = resolve })
    const calls: string[] = []
    let current = true
    const oldPass = recoverReconnectSessions({
      stale: true,
      isCurrent: () => current,
      selected: null,
      pendingTargets: stale.targets,
      prepare: async () => { await metadata; return [] },
      refresh: async id => { calls.push(id); return 'refreshed' },
    })
    current = false
    const replay = tracker.begin(false, 0)!
    expect(replay).toBe(stale)
    finishMetadata()
    await oldPass
    tracker.complete(stale, () => current)
    expect(calls).toEqual([])
    expect(tracker.begin(false, 0)).toBe(replay)

    await recoverReconnectSessions({
      stale: true,
      selected: 'new-selection',
      pendingTargets: replay.targets,
      prepare: async () => { calls.push('metadata'); return ['new-selection'] },
      refresh: async id => { calls.push(id); return 'refreshed' },
    })
    tracker.complete(replay, () => true)
    expect(calls).toEqual(['metadata', 'new-selection', 'finished-while-disconnected'])
    expect(tracker.begin(false, 0)).toBeNull()
  })

  it('does not let an overtaken transcript reply retire pending recovery work', async () => {
    const tracker = createStaleReconnectRecovery()
    const stale = tracker.begin(true, 0)!
    let current = true
    let started!: () => void
    const refreshStarted = new Promise<void>(resolve => { started = resolve })
    let finish!: (result: SessionRefreshResult) => void
    const reply = new Promise<SessionRefreshResult>(resolve => { finish = resolve })
    const run = recoverReconnectSessions({
      stale: true,
      isCurrent: () => current,
      selected: null,
      pendingTargets: stale.targets,
      prepare: async () => ['already-refreshed', 'interrupted'],
      refresh: async id => {
        if (id === 'already-refreshed') return 'refreshed'
        started()
        return reply
      },
    })
    await refreshStarted
    current = false
    expect(tracker.begin(false, 0)?.targets).toEqual(new Set(['interrupted']))
    finish('refreshed')
    await run
    expect(stale.targets).toEqual(new Set(['interrupted']))
  })

  it('drops unfinished targets on a workspace generation change', () => {
    const tracker = createStaleReconnectRecovery()
    const stale = tracker.begin(true, 0)!
    stale.targets.add('old-workspace')
    expect(tracker.begin(false, 1)).toBeNull()
    const next = tracker.begin(true, 1)!
    tracker.complete(stale, () => true)
    expect(tracker.begin(false, 1)).toBe(next)
    expect(next.targets.size).toBe(0)
  })

  it('uses the selected session resolved after deferred metadata preparation', async () => {
    let selected = 'old'
    let finish!: () => void
    const metadata = new Promise<void>(resolve => { finish = resolve })
    const calls: string[] = []
    const recovery = recoverReconnectSessions({
      stale: true,
      selected: 'old',
      getSelected: () => selected,
      prepare: async () => { await metadata; return [selected] },
      refresh: async id => { calls.push(id); return 'private_locked' },
    })
    selected = 'new'
    finish()
    const result = await recovery
    expect(calls).toEqual(['new'])
    expect(result.activePrivateLocked).toBe(true)
  })
  it('reads metadata on stale reconnect and only selected or loaded processing transcripts', async () => {
    const calls: string[] = []
    const metaMap = new Map([
      ['active', meta({ id: 'active' })],
      ['opened', meta({ id: 'opened', isProcessing: true })],
      ['unopened', meta({ id: 'unopened', isProcessing: true })],
    ])
    const options = {
      stale: false, selected: 'active',
      prepare: async () => { calls.push('metadata'); return getSessionsToRefreshAfterStaleReconnect(metaMap, 'active', new Set(['opened'])) },
      refresh: async (id: string): Promise<SessionRefreshResult> => { calls.push(id); return 'refreshed' },
    }
    await recoverReconnectSessions(options)
    expect(calls).toEqual([])
    await recoverReconnectSessions({ ...options, stale: true })
    expect(calls).toEqual(['metadata', 'active', 'opened'])
  })

  it('reports an active Private refusal without retrying', async () => {
    const calls: string[] = []
    const result = await recoverReconnectSessions({
      stale: true, selected: 'private', prepare: async () => ['private'],
      refresh: id => refreshSessionWithRetry(async () => { calls.push(id); return 'private_locked' }, { sleep: async () => {} }),
    })
    expect(calls).toEqual(['private'])
    expect(result.activePrivateLocked).toBe(true)
  })
})

describe('refreshSessionWithRetry', () => {
  it('does not start a retry after a newer reconnect supersedes its sleep', async () => {
    let current = true
    let calls = 0
    await refreshSessionWithRetry(async () => { calls++; return 'failed' }, {
      isCurrent: () => current,
      sleep: async () => { current = false },
    })
    expect(calls).toBe(1)
  })
  function runner(results: SessionRefreshResult[]) {
    const slept: number[] = []
    let calls = 0
    return {
      slept,
      calls: () => calls,
      run: () => refreshSessionWithRetry(
        async () => results[Math.min(calls++, results.length - 1)],
        { sleep: async (ms) => { slept.push(ms) } },
      ),
    }
  }

  it('returns right away when the first refresh works', async () => {
    const r = runner(['refreshed'])
    expect(await r.run()).toBe('refreshed')
    expect(r.calls()).toBe(1)
    expect(r.slept).toEqual([])
  })

  it('retries after 2 s and 4 s while the refresh fails or keeps stale messages', async () => {
    const r = runner(['failed', 'preserved_stale_messages', 'refreshed'])
    expect(await r.run()).toBe('refreshed')
    expect(r.slept).toEqual([2000, 4000])
  })

  it('gives up after the last delay and reports the last result', async () => {
    const r = runner(['failed'])
    expect(await r.run()).toBe('failed')
    expect(r.calls()).toBe(3)
  })

  it('does not retry a PRIVATE_LOCKED refusal (a stale reconnect lost the unlock)', async () => {
    const r = runner(['private_locked', 'refreshed'])
    expect(await r.run()).toBe('private_locked')
    expect(r.calls()).toBe(1)
    expect(r.slept).toEqual([])
  })

  it('stops retrying when a retry is refused with PRIVATE_LOCKED', async () => {
    const r = runner(['failed', 'private_locked', 'refreshed'])
    expect(await r.run()).toBe('private_locked')
    expect(r.calls()).toBe(2)
    expect(r.slept).toEqual([2000])
  })
})
