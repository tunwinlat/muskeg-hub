import { describe, expect, it } from 'bun:test'
import { reconcileQueueDuringLoad } from '../live-transcript'
import type { Message } from '../../../shared/types'

const user = (id: string, extra: Partial<Message> = {}): Message => ({ id, role: 'user', content: 'same text', timestamp: 10, ...extra })

describe('queue reconciliation for direct visible refresh', () => {
  it('removes a stopped queued snapshot row but preserves other identical prompts', () => {
    const before = [user('local', { serverMessageId: 'server', isQueued: true })]
    const history = [user('server', { isQueued: true }), user('other', { isQueued: true })]
    expect(reconcileQueueDuringLoad(history, before, []).map(m => m.id)).toEqual(['other'])
  })

  it('retains a delivered row even if its queued local bubble disappeared', () => {
    const before = [user('local', { serverMessageId: 'server', isQueued: true })]
    const history = [user('server', { isQueued: false, timestamp: 20 })]
    expect(reconcileQueueDuringLoad(history, before, [])).toEqual(history)
  })

  it('matches the canonical ID acquired after the request and preserves processing', () => {
    const before = [user('local', { isPending: true })]
    const live = [user('local', { serverMessageId: 'server', isPending: false, isQueued: false, timestamp: 20 })]
    const history = [user('server', { isQueued: true })]
    expect(reconcileQueueDuringLoad(history, before, live)).toEqual([live[0]])
  })

  it('retains a new queued submission and uses unchanged snapshot data', () => {
    const before = [user('existing', { isQueued: true })]
    const fresh = [user('existing', { isQueued: false })]
    const live = [...before, user('new', { isQueued: true })]
    expect(reconcileQueueDuringLoad(fresh, before, live)).toEqual([...fresh, live[1]])
  })

  it('uses a later promoted snapshot but preserves an equal-time recovery queue event', () => {
    const before = [user('local', { serverMessageId: 'server', isQueued: false })]
    const live = [user('local', { serverMessageId: 'server', isQueued: true })]
    const promoted = [user('server', { isQueued: false, timestamp: 20 })]
    expect(reconcileQueueDuringLoad(promoted, before, live)[0]).toMatchObject({ id: 'local', isQueued: false, timestamp: 20 })
    const sameTime = [user('server', { isQueued: false, timestamp: 10 })]
    expect(reconcileQueueDuringLoad(sameTime, before, live)[0]).toMatchObject({ id: 'local', isQueued: true, timestamp: 10 })
  })
})
