import { describe, expect, it } from 'bun:test'
import { SessionManager, createManagedSession } from './SessionManager.ts'

describe('browser pane manager lookup', () => {
  it('only creates a remote manager for a published session and prefers local', () => {
    const sm = new SessionManager()
    sm.setRpcServer({} as never)
    expect(sm.getBrowserPaneManagerForSession('candidate')).toBeNull()
    expect((sm as any).remoteBpms.size).toBe(0)

    const managed = createManagedSession({ id: 'candidate' }, {
      id: 'ws-test', name: 'Test', rootPath: '/example', createdAt: 0,
    } as never, { messagesLoaded: true })
    ;(sm as any).sessions.set('candidate', managed)
    const remote = sm.getBrowserPaneManagerForSession('candidate')
    expect(remote).not.toBeNull()
    expect(sm.getBrowserPaneManagerForSession('candidate')).toBe(remote)

    const local = { setSessionPathResolver: () => {} } as never
    sm.setBrowserPaneManager(local)
    expect(sm.getBrowserPaneManagerForSession('candidate')).toBe(local)
  })
})
