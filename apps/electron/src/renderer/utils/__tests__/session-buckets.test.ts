import { expect, test } from 'bun:test'
import { inPrimaryFilter, partitionSessions, withPrivateOff, type PrimaryFilterKind } from '../session-buckets'

const KINDS: PrimaryFilterKind[] = ['allSessions', 'state', 'flagged', 'label', 'view', 'archived', 'automationRuns', 'private', 'project']
const where = (s: Parameters<typeof inPrimaryFilter>[0]) => KINDS.filter(k => inPrimaryFilter(s, k))

test('regular sessions: everywhere but Automation runs, Private and project spaces', () => {
  expect(where({})).toEqual(['allSessions', 'state', 'flagged', 'label', 'view'])
  expect(where({ isArchived: true })).toEqual(['archived'])
})

test('automation runs leave All Sessions and its statuses, but keep explicit lists', () => {
  const run = { triggeredBy: { automationName: 'Daily digest' } }
  expect(where(run)).toEqual(['flagged', 'label', 'view', 'automationRuns'])
  expect(where({ ...run, isArchived: true })).toEqual(['archived'])
})

test('private sessions appear only in Private, archived or not', () => {
  expect(where({ isPrivate: true })).toEqual(['private'])
  expect(where({ isPrivate: true, isArchived: true, triggeredBy: {} })).toEqual(['private'])
})

test('project sessions are in no main list, only in the project kind (archived included)', () => {
  expect(where({ projectId: 'p1' })).toEqual(['project'])
  expect(where({ projectId: 'p1', isArchived: true })).toEqual(['project'])
  expect(where({ projectId: 'p1', isArchived: false, triggeredBy: undefined })).toEqual(['project'])
})

test('private wins over a project binding', () => {
  expect(where({ projectId: 'p1', isPrivate: true })).toEqual(['private'])
  expect(where({ projectId: 'p1', isPrivate: true, isArchived: true })).toEqual(['private'])
})

test('an automation run bound to a project goes to the project, not to Automation runs', () => {
  const run = { projectId: 'p1', triggeredBy: { automationName: 'Nightly' } }
  expect(where(run)).toEqual(['project'])
  expect(inPrimaryFilter(run, 'automationRuns')).toBe(false)
})

test('an empty or null projectId means no project', () => {
  expect(where({ projectId: '' })).toEqual(['allSessions', 'state', 'flagged', 'label', 'view'])
  expect(where({ projectId: null })).toEqual(['allSessions', 'state', 'flagged', 'label', 'view'])
})

type M = { id: string; isArchived?: boolean; isPrivate?: boolean; isFlagged?: boolean; triggeredBy?: unknown; projectId?: string | null }
const ids = (list: M[]) => list.map(s => s.id)

test('partitionSessions: one pass fills every bucket and agrees with inPrimaryFilter', () => {
  const metas: M[] = [
    { id: 'a' },
    { id: 'b', isFlagged: true },
    { id: 'run', triggeredBy: {} },
    { id: 'old', isArchived: true },
    { id: 'p-active', isPrivate: true },
    { id: 'p-old', isPrivate: true, isArchived: true },
    { id: 'p-new', isPrivate: true },
    { id: 'proj', projectId: 'p1' },
    { id: 'proj-old', projectId: 'p1', isArchived: true },
    { id: 'flagged-run', triggeredBy: {}, isFlagged: true },
  ]
  const p = partitionSessions(metas)
  expect(ids(p.active)).toEqual(['a', 'b', 'run', 'flagged-run'])
  expect(ids(p.inbox)).toEqual(['a', 'b'])
  expect(ids(p.automationRuns)).toEqual(['run', 'flagged-run'])
  expect(ids(p.archived)).toEqual(['old'])
  expect(p.flaggedCount).toBe(2)
  // The same membership as the per-kind predicates
  expect(ids(p.active)).toEqual(ids(metas.filter(s => inPrimaryFilter(s, 'flagged'))))
  expect(ids(p.inbox)).toEqual(ids(metas.filter(s => inPrimaryFilter(s, 'allSessions'))))
  expect(ids(p.automationRuns)).toEqual(ids(metas.filter(s => inPrimaryFilter(s, 'automationRuns'))))
  expect(ids(p.archived)).toEqual(ids(metas.filter(s => inPrimaryFilter(s, 'archived'))))
})

test('partitionSessions: archived private sessions come after the active ones, order kept', () => {
  const p = partitionSessions<M>([
    { id: 'p-old', isPrivate: true, isArchived: true },
    { id: 'p1', isPrivate: true },
    { id: 'p-old2', isPrivate: true, isArchived: true },
    { id: 'p2', isPrivate: true },
  ])
  expect(ids(p.private)).toEqual(['p1', 'p2', 'p-old', 'p-old2'])
  // Private sessions never leak into the other buckets
  expect(p.active).toEqual([])
  expect(p.archived).toEqual([])
})

test('partitionSessions: empty input', () => {
  expect(partitionSessions<M>([])).toEqual({ active: [], inbox: [], automationRuns: [], private: [], archived: [], flaggedCount: 0 })
})

test('withPrivateOff: with Private off nothing stays hidden; loading or on changes nothing', () => {
  const metas: M[] = [{ id: 'a' }, { id: 'p', isPrivate: true, isArchived: true }]
  const off = withPrivateOff(metas, false)
  expect(off.map(s => s.isPrivate)).toEqual([undefined, false])
  expect(partitionSessions(off).archived.map(s => s.id)).toEqual(['p'])
  expect(partitionSessions(off).private).toEqual([])
  expect(withPrivateOff(metas, undefined)).toBe(metas)
  expect(withPrivateOff(metas, true)).toBe(metas)
  // No private session: the same array, no copy
  const plain: M[] = [{ id: 'a' }]
  expect(withPrivateOff(plain, false)).toBe(plain)
})
