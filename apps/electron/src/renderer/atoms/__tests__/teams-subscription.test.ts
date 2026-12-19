import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { AgentTeam } from '@craft-agent/shared/teams/types'
import { acquireTeamsSubscription, teamsSubscriptionCount } from '../teams'

type Listener = (workspaceId: string, teams: AgentTeam[]) => void

describe('teams:changed subscription', () => {
  let listeners: Listener[]
  let unsubscribed: number
  const g = globalThis as unknown as { window?: unknown }
  const original = g.window

  beforeEach(() => {
    listeners = []
    unsubscribed = 0
    g.window = {
      electronAPI: {
        onTeamsChanged: (cb: Listener) => { listeners.push(cb); return () => { unsubscribed++; listeners = listeners.filter(l => l !== cb) } },
      },
    }
  })
  afterEach(() => { g.window = original })

  it('opens one subscription however many readers mount, and closes it with the last one', () => {
    const applied: string[] = []
    const releaseA = acquireTeamsSubscription(id => applied.push(`a:${id}`))
    const releaseB = acquireTeamsSubscription(id => applied.push(`b:${id}`))
    const releaseC = acquireTeamsSubscription(id => applied.push(`c:${id}`))
    expect(listeners).toHaveLength(1)
    expect(teamsSubscriptionCount()).toBe(1)

    // A push reaches the readers' shared atom once (not once per reader)
    listeners[0]!('ws1', [])
    expect(applied).toHaveLength(1)

    releaseA(); releaseB()
    expect(unsubscribed).toBe(0)
    expect(listeners).toHaveLength(1)
    releaseC()
    expect(unsubscribed).toBe(1)
    expect(teamsSubscriptionCount()).toBe(0)
  })

  it('subscribes again after everyone left', () => {
    acquireTeamsSubscription(() => {})()
    const release = acquireTeamsSubscription(() => {})
    expect(listeners).toHaveLength(1)
    release()
    expect(unsubscribed).toBe(2)
  })

  it("a second release of the same reader is ignored and cannot close another reader's subscription", () => {
    const releaseA = acquireTeamsSubscription(() => {})
    const releaseB = acquireTeamsSubscription(() => {})
    releaseA()
    releaseA()
    releaseA()
    expect(unsubscribed).toBe(0)
    expect(teamsSubscriptionCount()).toBe(1)
    releaseB()
    expect(unsubscribed).toBe(1)
    // A later reader starts a fresh subscription (the count did not go negative)
    const releaseC = acquireTeamsSubscription(() => {})
    expect(listeners).toHaveLength(1)
    releaseC()
    expect(unsubscribed).toBe(2)
  })

  it('subscribes on a later acquire when the bridge was not ready at the first one', () => {
    const api = (g.window as { electronAPI: { onTeamsChanged?: unknown } }).electronAPI
    const real = api.onTeamsChanged
    api.onTeamsChanged = undefined
    const releaseA = acquireTeamsSubscription(() => {})
    expect(teamsSubscriptionCount()).toBe(0)
    api.onTeamsChanged = real
    const releaseB = acquireTeamsSubscription(() => {})
    expect(teamsSubscriptionCount()).toBe(1)
    expect(listeners).toHaveLength(1)
    releaseA()
    expect(teamsSubscriptionCount()).toBe(1)
    releaseB()
    expect(teamsSubscriptionCount()).toBe(0)
  })
})
