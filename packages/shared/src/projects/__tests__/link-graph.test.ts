import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readProjectLinkGraph, removeProjectFromLinkGraph, setProjectLinkGraph } from '../link-graph.ts'

const dirs: string[] = []
function temporaryDirectory(): string {
  const dir = mkdtempSync(join(tmpdir(), 'project-link-test-'))
  dirs.push(dir)
  return dir
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

describe('project link graph', () => {
  it('stores a symmetric edge once and removes it idempotently', () => {
    const dir = temporaryDirectory()
    expect(readProjectLinkGraph(dir)).toEqual([])
    setProjectLinkGraph(dir, 'b', 'a', true)
    const original = readProjectLinkGraph(dir)[0]![2]
    setProjectLinkGraph(dir, 'a', 'b', true)
    expect(readProjectLinkGraph(dir)).toEqual([['a', 'b', expect.any(String)]])
    expect(readProjectLinkGraph(dir)[0]![2]).toBe(original)
    setProjectLinkGraph(dir, 'b', 'a', false)
    setProjectLinkGraph(dir, 'a', 'b', false)
    expect(readProjectLinkGraph(dir)).toEqual([])
    setProjectLinkGraph(dir, 'a', 'b', true)
    expect(readProjectLinkGraph(dir)[0]![2]).not.toBe(original)
  })

  it('refuses invalid pairs and corrupt or linked storage', () => {
    const dir = temporaryDirectory()
    expect(() => setProjectLinkGraph(dir, 'a', 'a', true)).toThrow('PROJECT_LINK_INVALID')
    expect(() => setProjectLinkGraph(dir, '', 'b', true)).toThrow('PROJECT_LINK_INVALID')
    const path = join(dir, 'project-links.json')
    writeFileSync(path, '{')
    expect(() => readProjectLinkGraph(dir)).toThrow('PROJECT_LINK_UNAVAILABLE')
    const other = temporaryDirectory()
    symlinkSync(path, join(other, 'project-links.json'))
    expect(() => readProjectLinkGraph(other)).toThrow('PROJECT_LINK_UNAVAILABLE')
  })

  it('removes only edges incident to a deleted project', () => {
    const dir = temporaryDirectory()
    setProjectLinkGraph(dir, 'a', 'b', true)
    setProjectLinkGraph(dir, 'c', 'b', true)
    setProjectLinkGraph(dir, 'c', 'd', true)
    removeProjectFromLinkGraph(dir, 'b')
    expect(readProjectLinkGraph(dir)).toEqual([['c', 'd', expect.any(String)]])
  })
})
