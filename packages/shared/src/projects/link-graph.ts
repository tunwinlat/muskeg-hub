/** Durable undirected project links. Callers serialize mutations with lifecycle changes. */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { atomicWriteFileSync } from '../utils/files.ts'
import { readTextNoFollow } from './safe-file.ts'

export type ProjectLink = readonly [string, string, string]
const MAX_LINKS = 10000
const MAX_BYTES = 2 * 1024 * 1024

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\u0000-\u001f\u007f]/.test(value)
}

function pair(a: string, b: string): readonly [string, string] {
  if (!validId(a) || !validId(b) || a === b) throw new Error('PROJECT_LINK_INVALID')
  return a < b ? [a, b] : [b, a]
}

/** Missing is an empty graph; corrupt, oversized, linked or unreadable files fail closed. */
export function readProjectLinkGraph(directory: string): ProjectLink[] {
  const read = readTextNoFollow(join(directory, 'project-links.json'), MAX_BYTES)
  if (read.problem || read.truncated) throw new Error('PROJECT_LINK_UNAVAILABLE')
  if (read.text === null) return []
  try {
    const data: unknown = JSON.parse(read.text)
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error()
    const record = data as { version?: unknown; links?: unknown }
    if (record.version !== 2 || !Array.isArray(record.links) || record.links.length > MAX_LINKS) throw new Error()
    const links: ProjectLink[] = []
    const seen = new Set<string>()
    for (const raw of record.links) {
      if (!Array.isArray(raw) || raw.length !== 3 || !validId(raw[0]) || !validId(raw[1]) || !validId(raw[2])) throw new Error()
      const [a, b] = pair(raw[0], raw[1])
      const edge: ProjectLink = [a, b, raw[2]]
      const key = JSON.stringify([a, b])
      if (seen.has(key)) throw new Error()
      seen.add(key)
      links.push(edge)
    }
    return links
  } catch {
    throw new Error('PROJECT_LINK_UNAVAILABLE')
  }
}

/** Idempotently change one undirected edge. This function does not authorize the change. */
export function setProjectLinkGraph(directory: string, first: string, second: string, linked: boolean): ProjectLink[] {
  if (typeof linked !== 'boolean') throw new Error('PROJECT_LINK_INVALID')
  const edge = pair(first, second)
  const old = readProjectLinkGraph(directory)
  const next = old.filter(([a, b]) => a !== edge[0] || b !== edge[1])
  if (linked) next.push(old.find(([a, b]) => a === edge[0] && b === edge[1]) ?? [edge[0], edge[1], randomUUID()])
  if (next.length > MAX_LINKS) throw new Error('PROJECT_LINK_UNAVAILABLE')
  next.sort(([a, b], [c, d]) => a < c ? -1 : a > c ? 1 : b < d ? -1 : b > d ? 1 : 0)
  if (JSON.stringify(old) !== JSON.stringify(next)) {
    const data = JSON.stringify({ version: 2, links: next })
    if (Buffer.byteLength(data) > MAX_BYTES) throw new Error('PROJECT_LINK_UNAVAILABLE')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    atomicWriteFileSync(join(directory, 'project-links.json'), data, { mode: 0o600 })
  }
  return next
}

/** Remove all edges incident to a deleted project. The caller owns deletion serialization. */
export function removeProjectFromLinkGraph(directory: string, projectId: string): void {
  if (!validId(projectId)) throw new Error('PROJECT_LINK_INVALID')
  const old = readProjectLinkGraph(directory)
  const next = old.filter(([a, b]) => a !== projectId && b !== projectId)
  if (next.length !== old.length) {
    atomicWriteFileSync(join(directory, 'project-links.json'), JSON.stringify({ version: 2, links: next }), { mode: 0o600 })
  }
}
