import { describe, expect, test } from 'bun:test'
import { mapRefreshIsCurrent, selectProjectMapRows } from './project-map-refresh'

describe('project Map refresh scope and races', () => {
  test('rejects an unmounted, switched workspace or reconnected request', () => {
    expect(mapRefreshIsCurrent(true, 1, 1, 2, 2)).toBe(true)
    expect(mapRefreshIsCurrent(false, 1, 1, 2, 2)).toBe(false)
    expect(mapRefreshIsCurrent(true, 1, 2, 2, 2)).toBe(false)
    expect(mapRefreshIsCurrent(true, 1, 1, 2, 3)).toBe(false)
  })
  test('accepts moves in and out and redacted rows only in the attached workspace', () => {
    const before = new Map([
      ['out', { id: 'out', workspaceId: 'w', projectId: 'p' }],
      ['private', { id: 'private', workspaceId: 'w', projectId: 'p' }],
    ])
    const rows = [
      { id: 'in', workspaceId: 'w', projectId: 'p' },
      { id: 'out', workspaceId: 'w', projectId: 'other' },
      { id: 'private', workspaceId: 'w', projectId: undefined },
      { id: 'unrelated', workspaceId: 'w', projectId: 'other' },
      { id: 'foreign', workspaceId: 'other', projectId: 'p' },
    ]
    expect(selectProjectMapRows(rows, 'w', 'p', before, before, new Set()).map(r => r.id)).toEqual(['in', 'out', 'private'])
  })

  test('skips live events, deletes, and local or competing refresh changes', () => {
    const old = { id: 'changed', workspaceId: 'w', projectId: 'p' }
    const before = new Map([['changed', old], ['deleted', { ...old, id: 'deleted' }]])
    const current = new Map([['changed', { ...old }]])
    const rows = [old, { ...old, id: 'deleted' }, { ...old, id: 'created' }, { ...old, id: 'untouched' }]
    expect(selectProjectMapRows(rows, 'w', 'p', before, current, new Set(['created'])).map(r => r.id)).toEqual(['untouched'])
  })
})
