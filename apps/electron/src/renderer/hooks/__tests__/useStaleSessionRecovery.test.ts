import { describe, expect, it } from 'bun:test'
import { checkForStaleSessions } from '../useStaleSessionRecovery'
import type { SessionRefreshResult } from '@/lib/reconnect-recovery'

const MIN = 60_000
/** Clock start: the hook treats a 0 timestamp as "not tracked", as Date.now() is never 0 */
const T0 = 1_000_000

function setup(options: { processing: string[]; onScreen?: string[]; offScreenResult?: SessionRefreshResult; fullResult?: SessionRefreshResult } = { processing: [] }) {
  const calls: Array<['full' | 'metadata', string]> = []
  const timestamps = new Map<string, number>()
  const refreshing = new Set<string>()
  const allMeta = new Map(options.processing.map(id => [id, { isProcessing: true }]))
  const run = (now: number) => checkForStaleSessions({
    now,
    allMeta,
    lastEventTimestamps: timestamps,
    refreshingSessionIds: refreshing,
    refreshSessionFromServer: async id => { calls.push(['full', id]); return options.fullResult ?? 'refreshed' },
    refreshOffScreenSession: async id => { calls.push(['metadata', id]); return options.offScreenResult ?? 'refreshed' },
    isSessionOnScreen: id => (options.onScreen ?? []).includes(id),
  })
  return { calls, timestamps, run }
}

describe('checkForStaleSessions', () => {
  it('fetches only metadata for a stuck session that no panel shows', async () => {
    const t = setup({ processing: ['hidden'] })
    await t.run(T0)            // starts tracking
    await t.run(T0 + 3 * MIN)      // past the 2 minute threshold
    expect(t.calls).toEqual([['metadata', 'hidden']])
  })

  it('still refreshes the transcript of a stuck session that a panel shows', async () => {
    const t = setup({ processing: ['open', 'hidden'], onScreen: ['open'] })
    await t.run(T0)
    await t.run(T0 + 3 * MIN)
    expect(t.calls).toEqual([['full', 'open'], ['metadata', 'hidden']])
  })

  it('does nothing before the threshold, and for sessions that are not processing', async () => {
    const t = setup({ processing: ['hidden'] })
    await t.run(T0)
    await t.run(T0 + MIN)
    expect(t.calls).toEqual([])
  })

  it('starts the 2 minute window over after a refresh, so a session is not asked about every 30 s', async () => {
    const t = setup({ processing: ['hidden'] })
    await t.run(T0)
    await t.run(T0 + 3 * MIN)
    await t.run(T0 + 3 * MIN + 30_000)  // re-tracks
    await t.run(T0 + 3 * MIN + 60_000)
    expect(t.calls).toEqual([['metadata', 'hidden']])
  })

  it('treats a Private-locked answer like a refresh (no retry every 30 s)', async () => {
    const t = setup({ processing: ['hidden'], offScreenResult: 'private_locked' })
    await t.run(T0)
    await t.run(T0 + 3 * MIN)
    await t.run(T0 + 3 * MIN + 30_000)
    expect(t.calls).toEqual([['metadata', 'hidden']])
  })

  it('retries on the next pass when the refresh failed', async () => {
    const t = setup({ processing: ['hidden'], offScreenResult: 'failed' })
    await t.run(T0)
    await t.run(T0 + 3 * MIN)
    await t.run(T0 + 3 * MIN + 30_000)
    expect(t.calls).toEqual([['metadata', 'hidden'], ['metadata', 'hidden']])
  })

  it('does not start a second refresh while one is in flight', async () => {
    const t = setup({ processing: ['hidden'] })
    await t.run(T0)
    const first = t.run(T0 + 3 * MIN)
    const second = t.run(T0 + 3 * MIN)
    await Promise.all([first, second])
    expect(t.calls).toEqual([['metadata', 'hidden']])
  })
})
