import { beforeEach, describe, expect, it, mock } from 'bun:test'
import type { ProviderUsage } from '@craft-agent/shared/agent/provider-usage'

// #36 / #34: the composer usage chip's server side. mock.module replaces the Codex runtime host so
// "a process was started" is observable; this file must run in its own process.
const realCodex = await import('@craft-agent/shared/agent/codex')
let host: unknown = { profileDir: '/tmp/never-used' }
let spawns = 0
let spawnResult: ProviderUsage | null = null
let spawnDelay = 0
mock.module('@craft-agent/shared/agent/codex', () => ({
  ...realCodex,
  getNativeCodexHost: () => host,
  readNativeCodexUsage: async () => {
    spawns++
    if (spawnDelay) await new Promise(resolve => setTimeout(resolve, spawnDelay))
    return spawnResult
  },
}))
const { SessionManager, createManagedSession } = await import('./SessionManager.ts')
const { RPC_CHANNELS } = await import('@craft-agent/shared/protocol')

const workspace = { id: 'ws-test', name: 'Test', rootPath: '/tmp/never-written', createdAt: 1 }
const HOUR = 3_600_000

function usage(overrides: Partial<ProviderUsage> = {}): ProviderUsage {
  return {
    provider: 'anthropic', providerName: 'Claude', limited: false, updatedAt: Date.now(),
    windows: [{ id: 'five_hour', usedPercent: 30, resetsAt: Date.now() + HOUR }],
    ...overrides,
  }
}

interface FakeAgent {
  calls: Array<{ probe?: boolean } | undefined>
  getProviderUsage(options?: { probe?: boolean }): Promise<ProviderUsage | null>
  hasLiveProviderUsage?(): boolean
}

function fakeAgent(snapshot: () => ProviderUsage | null, opts: { live?: boolean; probe?: () => Promise<ProviderUsage | null> } = {}): FakeAgent {
  const agent: FakeAgent = {
    calls: [],
    async getProviderUsage(options) {
      agent.calls.push(options)
      if (options?.probe && opts.probe) return opts.probe()
      return snapshot()
    },
    ...(opts.live !== undefined && { hasLiveProviderUsage: () => opts.live! }),
  }
  return agent
}

function setup(providerType: 'anthropic' | 'codex', agents: FakeAgent[]) {
  const sm = new SessionManager()
  const internals = sm as unknown as {
    sessions: Map<string, ReturnType<typeof createManagedSession>>
    usageConnectionSlug: () => unknown
  }
  internals.usageConnectionSlug = () => ({ slug: 'conn', providerType })
  agents.forEach((agent, i) => {
    const managed = createManagedSession({ id: `s${i}`, name: `s${i}` }, workspace as never, { messagesLoaded: true })
    managed.llmConnection = 'conn'
    managed.agent = agent as never
    internals.sessions.set(`s${i}`, managed)
  })
  const events: Array<{ channel: string; args: unknown[] }> = []
  sm.setEventSink(((channel: string, _target: unknown, ...args: unknown[]) => { events.push({ channel, args }) }) as never)
  return { sm, events }
}

beforeEach(() => { spawns = 0; spawnResult = null; spawnDelay = 0; host = { profileDir: '/tmp/never-used' } })

describe('SessionManager.getProviderUsage: de-duplication (#36)', () => {
  it('shares one fetch between concurrent callers on the same connection', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const agent = fakeAgent(() => null, { live: true, probe: async () => { await gate; return usage() } })
    const { sm } = setup('anthropic', [agent])
    const calls = Array.from({ length: 8 }, () => sm.getProviderUsage('s0'))
    await new Promise(resolve => setTimeout(resolve, 5))
    release()
    const results = await Promise.all(calls)
    expect(results.every(r => r?.windows[0]?.usedPercent === 30)).toBe(true)
    expect(agent.calls.filter(c => c?.probe)).toHaveLength(1)
    expect(agent.calls.filter(c => !c)).toHaveLength(1) // one snapshot read, not one per caller
  })

  it('probes only one live source and skips agents without a live query', async () => {
    const idle = fakeAgent(() => null, { live: false })
    const live = fakeAgent(() => null, { live: true, probe: async () => usage() })
    const other = fakeAgent(() => null, { live: true, probe: async () => usage({ windows: [{ id: 'seven_day', usedPercent: 1 }] }) })
    const { sm } = setup('anthropic', [idle, live, other])
    const result = await sm.getProviderUsage('s0')
    expect(result?.windows[0]?.id).toBe('five_hour')
    expect(idle.calls.filter(c => c?.probe)).toHaveLength(0)
    expect(live.calls.filter(c => c?.probe)).toHaveLength(1)
    expect(other.calls.filter(c => c?.probe)).toHaveLength(0)
  })

  it('caches a failed or timed-out probe: later requests do not ask the agent again', async () => {
    const agent = fakeAgent(() => null, { live: true, probe: async () => null })
    const { sm } = setup('anthropic', [agent])
    expect(await sm.getProviderUsage('s0')).toBeNull()
    expect(await sm.getProviderUsage('s0')).toBeNull()
    expect(await sm.getProviderUsage('s0')).toBeNull()
    expect(agent.calls.filter(c => c?.probe)).toHaveLength(1)
  })
})

describe('SessionManager.getProviderUsage: stale data (#34)', () => {
  it('does not serve a limit whose window has already reset', async () => {
    const stale = usage({
      limited: true, updatedAt: Date.now() - 6 * HOUR,
      windows: [
        { id: 'five_hour', usedPercent: 100, limited: true, resetsAt: Date.now() - HOUR },
        { id: 'seven_day', usedPercent: 40, resetsAt: Date.now() + 24 * HOUR },
      ],
    })
    const { sm } = setup('anthropic', [fakeAgent(() => stale)])
    const result = await sm.getProviderUsage('s0')
    expect(result?.windows.map(w => w.id)).toEqual(['seven_day'])
    expect(result?.limited).toBe(false)
  })

  it('a fallback to the cached value keeps the provider\'s own timestamp', async () => {
    const reported = usage({ updatedAt: Date.now() - 10 * 60_000 })
    let current: ProviderUsage | null = reported
    const agent = fakeAgent(() => current, { live: false })
    const { sm } = setup('anthropic', [agent])
    expect((await sm.getProviderUsage('s0'))?.updatedAt).toBe(reported.updatedAt)
    current = null // nothing can answer any more
    ;(sm as unknown as { providerUsageCache: Map<string, { checkedAt: number }> }).providerUsageCache.get('conn')!.checkedAt = 0
    const again = await sm.getProviderUsage('s0')
    expect(again?.updatedAt).toBe(reported.updatedAt)
  })
})

describe('SessionManager.getProviderUsage: recency (#34)', () => {
  it('an older snapshot from another session never overwrites a newer cached one', async () => {
    const newer = usage({ updatedAt: Date.now() - 1000, windows: [{ id: 'five_hour', usedPercent: 60, resetsAt: Date.now() + HOUR }] })
    const older = usage({ updatedAt: Date.now() - 20 * 60_000, windows: [{ id: 'five_hour', usedPercent: 10, resetsAt: Date.now() + HOUR }] })
    const { sm } = setup('anthropic', [fakeAgent(() => older, { live: false })])
    ;(sm as unknown as { noteProviderUsage(s: string, u: ProviderUsage): void }).noteProviderUsage('conn', newer)
    ;(sm as unknown as { providerUsageCache: Map<string, { checkedAt: number }> }).providerUsageCache.get('conn')!.checkedAt = 0 // force a fetch
    const served = await sm.getProviderUsage('s0')
    expect(served?.windows[0]?.usedPercent).toBe(60)
    expect(served?.updatedAt).toBe(newer.updatedAt)
  })
})

describe('SessionManager.getProviderUsage: Codex never spawns for passive reads (#36, #38 O2)', () => {
  const pushed = (): ProviderUsage => usage({ provider: 'codex', providerName: 'Codex', windows: [{ id: 'primary', usedPercent: 12, windowMins: 300, resetsAt: Date.now() + HOUR }] })

  it('idle agents without a snapshot: no process, and the chip gets an empty placeholder', async () => {
    const { sm } = setup('codex', [fakeAgent(() => null, { live: false }), fakeAgent(() => null, { live: false })])
    const result = await sm.getProviderUsage('s0')
    expect(spawns).toBe(0)
    expect(result).toMatchObject({ provider: 'codex', windows: [] })
  })

  it('an explicit request starts one reader, shared by concurrent callers, throttled afterwards', async () => {
    spawnDelay = 10
    spawnResult = pushed()
    const { sm } = setup('codex', [fakeAgent(() => null, { live: false })])
    const results = await Promise.all([1, 2, 3, 4].map(() => sm.getProviderUsage('s0', { allowSpawn: true })))
    expect(spawns).toBe(1)
    expect(results.every(r => r?.windows[0]?.usedPercent === 12)).toBe(true)
    await sm.getProviderUsage('s0', { allowSpawn: true })
    expect(spawns).toBe(1) // a recent snapshot is enough
  })

  it('an explicit request does not spawn while a recent pushed snapshot exists', async () => {
    const { sm } = setup('codex', [fakeAgent(pushed, { live: false })])
    const result = await sm.getProviderUsage('s0', { allowSpawn: true })
    expect(result?.windows[0]?.usedPercent).toBe(12)
    expect(spawns).toBe(0)
  })

  it('an explicit request that finds nothing is throttled: no spawn on every popover open', async () => {
    const { sm } = setup('codex', [fakeAgent(() => null, { live: false })])
    await sm.getProviderUsage('s0', { allowSpawn: true })
    await sm.getProviderUsage('s0', { allowSpawn: true })
    await sm.getProviderUsage('s0', { allowSpawn: true })
    expect(spawns).toBe(1)
  })

  it('without a runtime host nothing is spawned', async () => {
    host = undefined
    const { sm } = setup('codex', [fakeAgent(() => null, { live: false })])
    await sm.getProviderUsage('s0', { allowSpawn: true })
    expect(spawns).toBe(0)
  })
})

describe('SessionManager provider usage push (#36)', () => {
  it('a reported change is cached, merged by window and broadcast once', async () => {
    const { sm, events } = setup('anthropic', [fakeAgent(() => null, { live: false })])
    const note = (slug: string, u: ProviderUsage) => (sm as unknown as { noteProviderUsage(s: string, u: ProviderUsage): void }).noteProviderUsage(slug, u)
    const fiveHourReset = Date.now() + HOUR
    note('conn', usage({ windows: [{ id: 'five_hour', usedPercent: 28, resetsAt: fiveHourReset }] }))
    note('conn', usage({ windows: [{ id: 'five_hour', usedPercent: 28, resetsAt: fiveHourReset }], updatedAt: Date.now() + 5 })) // unchanged: no event
    note('conn', usage({ partial: true, windows: [{ id: 'seven_day', usedPercent: 11, resetsAt: Date.now() + 24 * HOUR }] })) // a single-window event merges
    const pushes = events.filter(e => e.channel === RPC_CHANNELS.sessions.PROVIDER_USAGE_CHANGED)
    expect(pushes).toHaveLength(2)
    expect(pushes[0]!.args).toEqual(['conn'])
    const served = await sm.getProviderUsage('s0')
    expect(served?.windows.map(w => w.id)).toEqual(['five_hour', 'seven_day'])
    // A complete snapshot replaces it: the week window it no longer lists is gone.
    note('conn', usage({ windows: [{ id: 'five_hour', usedPercent: 50, resetsAt: Date.now() + HOUR }] }))
    expect((await sm.getProviderUsage('s0'))?.windows.map(w => w.id)).toEqual(['five_hour'])
  })
})
