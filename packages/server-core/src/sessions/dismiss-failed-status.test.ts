/**
 * SessionManager.dismissFailedStatus: the user dismisses a session's "failed" status (an error as the
 * last message, and/or a failed delegation). The dismissal is keyed to the failure it covered,
 * persists with the session header, is pushed to every client, and shows failed again for a new error.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getSessionFilePath, readSessionHeader, isSessionFailed, canDismissFailedStatus } from '@craft-agent/shared/sessions'
import { SESSION_TOOL_REGISTRY } from '@craft-agent/session-tools-core'
import type { SessionToolContext, TeamsCapability } from '@craft-agent/session-tools-core'
import type { SessionEvent } from '@craft-agent/shared/protocol'
import { SessionManager, createManagedSession } from './SessionManager'

type Managed = ReturnType<typeof createManagedSession>
type Internals = {
  sessions: Map<string, Managed>
  persistSession(session: Managed): void
  buildTeamsFns(session: Managed): TeamsCapability
}

describe('SessionManager.dismissFailedStatus', () => {
  let root: string
  let manager: SessionManager
  let runtime: Internals
  let events: SessionEvent[]
  let session: Managed
  const workspace = () => ({ id: 'fixture', slug: 'fixture', name: 'Fixture', rootPath: root, createdAt: 1 })

  const headerOf = (id = session.id) => readSessionHeader(getSessionFilePath(root, id))!
  async function save(target: Managed = session) {
    runtime.persistSession(target)
    await manager.flushAllSessions()
  }
  async function addError(id: string) {
    session.messages.push({ id, role: 'error', content: `boom ${id}`, timestamp: Date.now() } as never)
    ;(manager as unknown as { noteErrorMessage(m: Managed, msg: unknown): void }).noteErrorMessage(session, session.messages.at(-1))
    await save()
  }

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'dismiss-failed-'))
    writeFileSync(join(root, 'config.json'), JSON.stringify({ id: 'fixture', name: 'Fixture', privateSessions: {} }))
    events = []
    manager = new SessionManager()
    manager.setEventSink(((_channel: string, _target: unknown, event: SessionEvent) => { events.push(event) }) as never)
    runtime = manager as unknown as Internals
    session = createManagedSession({ id: 'work', name: 'Work' }, workspace(), { messagesLoaded: true })
    session.messages.push({ id: 'u1', role: 'user', content: 'do it', timestamp: 1 } as never)
    runtime.sessions.set(session.id, session)
    await save()
  })

  afterEach(async () => {
    await manager.flushAllSessions()
    rmSync(root, { recursive: true, force: true })
  })

  it('is a no-op when nothing is failing', async () => {
    expect(await manager.dismissFailedStatus('work')).toEqual({ dismissed: false })
    expect(session.failedDismissal).toBeUndefined()
    expect(headerOf().failedDismissal).toBeUndefined()
    expect(events.filter(e => e.type === 'session_metadata_changed')).toEqual([])
    // An unknown session is refused cleanly too
    expect(await manager.dismissFailedStatus('nope')).toEqual({ dismissed: false })
  })

  it('dismisses the error, persists it with the header and pushes it to clients', async () => {
    await addError('e1')
    expect(headerOf()).toMatchObject({ lastMessageRole: 'error', lastErrorMessageId: 'e1' })
    expect(isSessionFailed(headerOf())).toBe(true)

    expect(await manager.dismissFailedStatus('work')).toEqual({ dismissed: true })

    expect(session.failedDismissal).toMatchObject({ errorMessageId: 'e1' })
    const persisted = headerOf()
    expect(persisted.failedDismissal).toMatchObject({ errorMessageId: 'e1' })
    expect(typeof persisted.failedDismissal!.dismissedAt).toBe('number')
    expect(isSessionFailed(persisted)).toBe(false)
    expect(canDismissFailedStatus(persisted)).toBe(false)
    const pushed = events.filter(e => e.type === 'session_metadata_changed')
    expect(pushed).toHaveLength(1)
    // Both: a client's live error message has a local id and must adopt the id the dismissal is keyed to
    expect(pushed[0]).toMatchObject({ sessionId: 'work', changes: { failedDismissal: { errorMessageId: 'e1' }, lastErrorMessageId: 'e1' } })
  })

  it('keys to the server id, not the local id of the error the client shows, and pushes the server id', async () => {
    await addError('server-e1')
    // The renderer made its own local message for the live error event; the server never sees that id
    expect(await manager.dismissFailedStatus('work')).toEqual({ dismissed: true })
    expect(session.failedDismissal).toMatchObject({ errorMessageId: 'server-e1' })
    expect(headerOf().failedDismissal).toMatchObject({ errorMessageId: 'server-e1' })
    const pushed = events.find(e => e.type === 'session_metadata_changed') as { changes: Record<string, unknown> }
    expect(pushed.changes.lastErrorMessageId).toBe('server-e1')
    // A client that applies the event's changes to its meta sees the session as dismissed, not failed again
    const clientMeta = { lastMessageRole: 'error', lastErrorMessageId: 'renderer-local-id', ...pushed.changes }
    expect(isSessionFailed(clientMeta)).toBe(false)
  })

  it('survives a restart: a reloaded manager still has the session dismissed', async () => {
    await addError('e1')
    await manager.dismissFailedStatus('work')
    const reloaded = createManagedSession({ ...headerOf() } as never, workspace())
    expect(reloaded.failedDismissal).toMatchObject({ errorMessageId: 'e1' })
    expect(isSessionFailed(reloaded)).toBe(false)
  })

  it('a second dismissal of the same error is a no-op', async () => {
    await addError('e1')
    await manager.dismissFailedStatus('work')
    events.length = 0
    expect(await manager.dismissFailedStatus('work')).toEqual({ dismissed: false })
    expect(events).toEqual([])
  })

  it('a new error after the dismissal shows as failed again, and can be dismissed again', async () => {
    await addError('e1')
    await manager.dismissFailedStatus('work')
    session.messages.push({ id: 'u2', role: 'user', content: 'again', timestamp: 2 } as never)
    await addError('e2')
    const header = headerOf()
    expect(header.lastErrorMessageId).toBe('e2')
    expect(isSessionFailed(header)).toBe(true)
    expect(canDismissFailedStatus(header)).toBe(true)

    expect(await manager.dismissFailedStatus('work')).toEqual({ dismissed: true })
    expect(headerOf().failedDismissal).toMatchObject({ errorMessageId: 'e2' })
    expect(isSessionFailed(headerOf())).toBe(false)
  })

  it('a session that failed before lastErrorMessageId existed: the id is derived from its messages', async () => {
    // As loaded from an old header: the role says error, the id is unknown, the messages are not loaded
    session.messages.push({ id: 'old-e', role: 'error', content: 'boom', timestamp: 2 } as never)
    await save()
    const legacy = createManagedSession({ id: 'legacy', lastMessageRole: 'error' } as never, workspace())
    legacy.messages = [...session.messages]
    legacy.messagesLoaded = true
    runtime.sessions.set('legacy', legacy)
    expect(legacy.lastErrorMessageId).toBeUndefined()

    expect(await manager.dismissFailedStatus('legacy')).toEqual({ dismissed: true })
    expect(legacy.lastErrorMessageId).toBe('old-e')
    expect(legacy.failedDismissal).toMatchObject({ errorMessageId: 'old-e' })
    expect(events.find(e => e.type === 'session_metadata_changed')).toMatchObject({
      changes: { failedDismissal: { errorMessageId: 'old-e' }, lastErrorMessageId: 'old-e' },
    })
  })

  it('is a no-op for an error the server never persisted, and ignores any extra arguments', async () => {
    // e.g. a failed queued-message replay: only displayed, so the last persisted message is the user's.
    // The server keys only on its own persisted error, never on an id a caller supplies.
    const dismiss = manager.dismissFailedStatus.bind(manager) as (id: string, ...extra: unknown[]) => Promise<{ dismissed: boolean }>
    expect(await dismiss('work', 'client-local-id')).toEqual({ dismissed: false })
    expect(session.failedDismissal).toBeUndefined()
    expect(session.lastErrorMessageId).toBeUndefined()
    expect(headerOf().failedDismissal).toBeUndefined()
    expect(events.filter(e => e.type === 'session_metadata_changed')).toEqual([])
    // With a persisted error, a caller-supplied id (even a hostile one) is ignored: the key is the server's
    await addError('server-e1')
    expect(await dismiss('work', 'bad\u0000id\n'.repeat(50))).toEqual({ dismissed: true })
    expect(session.failedDismissal).toMatchObject({ errorMessageId: 'server-e1' })
    expect(headerOf().failedDismissal).toMatchObject({ errorMessageId: 'server-e1' })
    expect(JSON.stringify(headerOf())).not.toContain('bad')
  })

  describe('failed delegation', () => {
    let chief: Managed
    const fail = (updatedAt: number) => {
      session.delegation = { kind: 'member', status: 'failed', task: 't', title: 'Fixture task', startedAt: 1, updatedAt, summary: 'timed out' }
    }
    beforeEach(() => {
      chief = createManagedSession({ id: 'chief', name: 'Chief' }, workspace(), { messagesLoaded: true })
      session.parentSessionId = chief.id
      session.team = { teamSlug: 'fixture-team', profileId: 'dev' }
      runtime.sessions.set(chief.id, chief)
    })

    async function report() {
      const teams = runtime.buildTeamsFns(chief)
      const output = JSON.stringify(await SESSION_TOOL_REGISTRY.get('check_delegations')!.handler!({ teams } as SessionToolContext, {}))
      return { teams, output }
    }

    it('dismisses a failed delegation keyed to its updatedAt, and a later failure shows again', async () => {
      fail(100)
      expect(await manager.dismissFailedStatus('work')).toEqual({ dismissed: true })
      expect(session.failedDismissal).toMatchObject({ delegationFailedAt: 100 })
      expect(session.failedDismissal?.errorMessageId).toBeUndefined()
      // No error in this session, so there is no error id to push
      const pushed = events.find(e => e.type === 'session_metadata_changed') as { changes: Record<string, unknown> }
      expect(pushed.changes.failedDismissal).toMatchObject({ delegationFailedAt: 100 })
      expect(pushed.changes).not.toHaveProperty('lastErrorMessageId')
      expect(canDismissFailedStatus(headerOf())).toBe(false)
      expect(await manager.dismissFailedStatus('work')).toEqual({ dismissed: false })

      fail(300) // retried and failed again
      expect(canDismissFailedStatus({ delegation: session.delegation, failedDismissal: session.failedDismissal })).toBe(true)
      expect(await manager.dismissFailedStatus('work')).toEqual({ dismissed: true })
      expect(session.failedDismissal).toMatchObject({ delegationFailedAt: 300 })
    })

    it('check_delegations still reports a dismissed failure as failed, marked as dismissed', async () => {
      fail(100)
      let { teams, output } = await report()
      expect(output).toContain('1 failed')
      expect(output).toContain('FAILED, started')
      expect(output).not.toContain('dismissed by user')
      expect((await teams.checkDelegations())[0]).not.toHaveProperty('dismissed')

      await manager.dismissFailedStatus('work')
      ;({ teams, output } = await report())
      expect(output).toContain('FAILED (dismissed by user)')
      expect(output).toContain('1 failed (1 dismissed by the user)')
      expect(output).toContain('Failed work will not deliver anything')
      expect(await teams.checkDelegations()).toEqual([expect.objectContaining({ status: 'failed', dismissed: true })])

      // Failing again clears the mark
      fail(300)
      ;({ output } = await report())
      expect(output).not.toContain('dismissed by user')
    })

    it('dismisses both kinds at once when both are failing', async () => {
      fail(100)
      await addError('e1')
      expect(await manager.dismissFailedStatus('work')).toEqual({ dismissed: true })
      expect(session.failedDismissal).toMatchObject({ errorMessageId: 'e1', delegationFailedAt: 100 })
    })
  })
})
