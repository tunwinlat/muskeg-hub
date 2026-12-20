/**
 * Tests for BindingStore persistence semantics.
 *
 * Specifically: a failed `save()` must NOT fire the change listener. The
 * listener drives UI events; firing it for writes that never landed on disk
 * causes the UI to show state that disappears on restart.
 */
import { describe, it, expect, afterEach } from 'bun:test'
import {
  mkdirSync,
  writeFileSync,
  rmSync,
  existsSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { BindingStore } from './binding-store'

const testRoots: string[] = []

function makeStorageDirWhereWritesFail(): string {
  // Create a plain file at the location we're about to pass as the
  // storageDir. BindingStore's `save()` calls `mkdirSync(dir, {recursive:true})`
  // which fails with ENOTDIR when a parent path element is a regular file.
  const root = join(tmpdir(), `bindstore-test-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  mkdirSync(root, { recursive: true })
  const blockingFile = join(root, 'not-a-dir')
  writeFileSync(blockingFile, 'blocker')
  testRoots.push(root)
  // Pass a path that nests INSIDE the regular file — mkdirSync will throw.
  return join(blockingFile, 'bindings')
}

afterEach(() => {
  for (const r of testRoots) {
    if (existsSync(r)) rmSync(r, { recursive: true, force: true })
  }
  testRoots.length = 0
})

describe('BindingStore.save() failure semantics', () => {
  it('reports a successful move when the change listener throws', () => {
    const root = join(tmpdir(), `bindstore-listener-${Date.now()}-${Math.random()}`)
    testRoots.push(root)
    const store = new BindingStore(root)
    store.bind('ws', 'old', 'telegram', 'channel')
    store.onChange(() => { throw new Error('listener failed') })
    expect(store.moveSession('old', 'new')).toEqual({ platforms: ['telegram'], saved: true })
    expect(new BindingStore(root).findBySession('new')).toHaveLength(1)
  })
  it('moves topic and disabled bindings with fresh ids and preserved settings', () => {
    const root = join(tmpdir(), `bindstore-move-${Date.now()}-${Math.random()}`)
    testRoots.push(root)
    const store = new BindingStore(root)
    const topic = store.bind('ws', 'old', 'telegram', 'channel', 'topic', { accessMode: 'allow-list', allowedSenderIds: ['user'] }, 42)
    const disabled = store.bind('ws', 'old', 'lark', 'channel2')
    disabled.enabled = false
    const result = store.moveSession('old', 'new')
    expect(result.saved).toBe(true)
    expect(store.getAll().filter(b => b.sessionId === 'old')).toEqual([])
    const next = store.findByChannel('telegram', 'channel', 42)!
    expect(next).toMatchObject({ workspaceId: 'ws', sessionId: 'new', channelName: 'topic', threadId: 42, config: topic.config })
    expect(next.id).not.toBe(topic.id)
    expect(store.getAll().find(b => b.platform === 'lark')).toMatchObject({ sessionId: 'new', enabled: false })
    expect(new BindingStore(root).getAll()).toEqual(store.getAll())
  })

  it('reports write failures while removing the old in-memory route', () => {
    const store = new BindingStore(makeStorageDirWhereWritesFail())
    store.bind('ws', 'old', 'telegram', 'channel')
    expect(store.moveSession('old', 'new')).toEqual({ platforms: ['telegram'], saved: false })
    expect(store.findBySession('old')).toEqual([])
  })

  it('evicts only the matching tuple when moving legacy duplicate bindings', () => {
    const root = join(tmpdir(), `bindstore-duplicates-${Date.now()}-${Math.random()}`)
    testRoots.push(root)
    const store = new BindingStore(root)
    store.bind('ws', 'other', 'telegram', 'group', undefined, undefined, 1)
    store.bind('ws', 'other', 'telegram', 'group', undefined, undefined, 2)
    const old = store.bind('ws', 'old', 'telegram', 'different', undefined, undefined, 1)
    old.channelId = 'group' // Legacy data can contain duplicate tuples.
    expect(store.moveSession('old', 'new').saved).toBe(true)
    expect(store.findByChannel('telegram', 'group', 1)?.sessionId).toBe('new')
    expect(store.findByChannel('telegram', 'group', 2)?.sessionId).toBe('other')
    expect(store.getAll()).toHaveLength(2)
  })
  it('does not fire changeListener when the write fails', () => {
    const storageDir = makeStorageDirWhereWritesFail()
    const store = new BindingStore(storageDir)

    let fired = 0
    store.onChange(() => { fired += 1 })

    // Trigger a save through `bind()`. The write must fail because
    // storageDir cannot be created (ENOTDIR on a path nested under a file).
    store.bind('ws-1', 'sess-1', 'telegram', 'chan-1')

    expect(fired).toBe(0)
  })

  it('fires changeListener when the write succeeds', () => {
    const root = join(tmpdir(), `bindstore-ok-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    testRoots.push(root)
    const store = new BindingStore(root)

    let fired = 0
    store.onChange(() => { fired += 1 })

    store.bind('ws-1', 'sess-1', 'telegram', 'chan-1')

    expect(fired).toBe(1)
  })
})
