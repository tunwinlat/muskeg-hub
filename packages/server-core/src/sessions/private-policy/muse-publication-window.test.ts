import { expect, it } from 'bun:test'
import { beginMusePublication, musePublicationPending, musePublicationRevision } from './muse-publication-window'

it('keeps PIN disable fenced until all same-workspace publications release', () => {
  const revision = musePublicationRevision('workspace')
  const one = beginMusePublication('workspace')
  const two = beginMusePublication('workspace')
  expect(musePublicationPending('workspace')).toBe(true)
  expect(musePublicationPending('other')).toBe(false)
  one(); one()
  expect(musePublicationPending('workspace')).toBe(true)
  two()
  expect(musePublicationPending('workspace')).toBe(false)
  expect(musePublicationRevision('workspace')).toBeGreaterThan(revision)
  expect(() => beginMusePublication('')).toThrow()
})
