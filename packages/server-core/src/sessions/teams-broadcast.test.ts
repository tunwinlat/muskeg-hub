import { beforeEach, describe, expect, it } from 'bun:test'
import { recordTeamsPush, shouldSkipWatcherTeamsPush, TEAMS_PUSH_DEDUP_WINDOW_MS } from './teams-broadcast'

const teams = [{ slug: 'a', name: 'A' }]

describe('teams:changed dedup (#39)', () => {
  beforeEach(() => {
    // Drain any record left by another test
    shouldSkipWatcherTeamsPush('ws', null, 0)
    shouldSkipWatcherTeamsPush('ws-2', null, 0)
  })

  it('skips the watcher push that follows an RPC push with the same teams', () => {
    recordTeamsPush('ws', teams, 1000)
    expect(shouldSkipWatcherTeamsPush('ws', structuredClone(teams), 1150)).toBe(true)
  })

  it('skips only one watcher push per RPC push', () => {
    recordTeamsPush('ws', teams, 1000)
    expect(shouldSkipWatcherTeamsPush('ws', teams, 1100)).toBe(true)
    expect(shouldSkipWatcherTeamsPush('ws', teams, 1200)).toBe(false)
  })

  it('pushes when nothing was pushed by an RPC (an edit from outside)', () => {
    expect(shouldSkipWatcherTeamsPush('ws', teams, 1000)).toBe(false)
  })

  it('pushes when the teams differ from what the RPC pushed (an outside edit raced the write)', () => {
    recordTeamsPush('ws', teams, 1000)
    expect(shouldSkipWatcherTeamsPush('ws', [{ slug: 'a', name: 'Edited' }], 1100)).toBe(false)
  })

  it('pushes when the watcher event comes after the window', () => {
    recordTeamsPush('ws', teams, 1000)
    expect(shouldSkipWatcherTeamsPush('ws', teams, 1000 + TEAMS_PUSH_DEDUP_WINDOW_MS + 1)).toBe(false)
  })

  it('keeps workspaces apart', () => {
    recordTeamsPush('ws', teams, 1000)
    expect(shouldSkipWatcherTeamsPush('ws-2', teams, 1100)).toBe(false)
    expect(shouldSkipWatcherTeamsPush('ws', teams, 1100)).toBe(true)
  })
})
