import { describe, it, expect, beforeEach } from 'bun:test'
import {
  decideCompactBack,
  previousHistoryRoute,
  recordHistoryPush,
  recordHistoryReplace,
  resetHistoryRoutes,
} from '../history-routes'

describe('decideCompactBack', () => {
  it('goes back in history when the previous entry is the list', () => {
    expect(decideCompactBack('allSessions', 'allSessions')).toBe('history-back')
    expect(decideCompactBack('view/private', 'view/private')).toBe('history-back')
  })

  it('replaces the entry when the previous one is another list or a session', () => {
    expect(decideCompactBack('allSessions', 'flagged')).toBe('replace')
    expect(decideCompactBack('allSessions', 'allSessions/session/abc')).toBe('replace')
  })

  it('replaces the entry when the previous one is unknown or not a route', () => {
    expect(decideCompactBack('allSessions', undefined)).toBe('replace')
    expect(decideCompactBack('allSessions', '')).toBe('replace')
    expect(decideCompactBack('allSessions', 'not-a-route')).toBe('replace')
  })
})

describe('history entry routes', () => {
  beforeEach(() => resetHistoryRoutes())

  it('remembers the route of the entry before the current one', () => {
    recordHistoryReplace(0, 'allSessions')
    recordHistoryPush(0, 1, 'allSessions/session/a')
    expect(previousHistoryRoute(1)).toBe('allSessions')
    expect(previousHistoryRoute(0)).toBeUndefined()
  })

  it('a replace updates the entry in place', () => {
    recordHistoryReplace(0, 'allSessions')
    recordHistoryPush(0, 1, 'allSessions/session/a')
    recordHistoryReplace(1, 'allSessions/session/b')
    expect(previousHistoryRoute(1)).toBe('allSessions')
  })

  it('a push after going back drops the forward entries', () => {
    recordHistoryReplace(0, 'allSessions')
    recordHistoryPush(0, 1, 'flagged')
    recordHistoryPush(1, 2, 'allSessions/session/a')
    // back to seq 1, then push seq 3 from there
    recordHistoryPush(1, 3, 'allSessions/session/b')
    expect(previousHistoryRoute(3)).toBe('flagged')
    expect(previousHistoryRoute(2)).toBeUndefined()
  })

  it('an unknown position has no previous route (e.g. after a reload)', () => {
    expect(previousHistoryRoute(5)).toBeUndefined()
    recordHistoryPush(4, 5, 'allSessions/session/a')
    expect(previousHistoryRoute(5)).toBeUndefined()
  })
})
