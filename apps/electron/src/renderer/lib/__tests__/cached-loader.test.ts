import { describe, expect, it } from 'bun:test'
import { createCachedLoader } from '../cached-loader'

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
const tick = () => new Promise(r => setTimeout(r, 0))

describe('createCachedLoader', () => {
  it('serves repeated loads from the cache', async () => {
    let reads = 0
    const loader = createCachedLoader(async (k) => { reads++; return `data:${k}` })
    expect(await loader.load('a')).toBe('data:a')
    expect(await loader.load('a')).toBe('data:a')
    expect(reads).toBe(1)
  })

  it('shares one read between concurrent callers', async () => {
    const d = deferred<string>()
    let reads = 0
    const loader = createCachedLoader(() => { reads++; return d.promise })
    const a = loader.load('a')
    const b = loader.load('a')
    d.resolve('x')
    expect(await Promise.all([a, b])).toEqual(['x', 'x'])
    expect(reads).toBe(1)
  })

  it('limits reads in flight and starts queued ones as slots free', async () => {
    const gates = new Map<string, ReturnType<typeof deferred<string>>>()
    const started: string[] = []
    const loader = createCachedLoader((k) => {
      started.push(k)
      const d = deferred<string>()
      gates.set(k, d)
      return d.promise
    }, { concurrency: 2 })
    const all = ['a', 'b', 'c', 'd'].map(k => loader.load(k))
    expect(started).toEqual(['a', 'b'])
    expect(loader.stats()).toMatchObject({ inFlight: 4, queued: 2 })
    gates.get('a')!.resolve('A')
    await tick()
    expect(started).toEqual(['a', 'b', 'c'])
    gates.get('b')!.resolve('B'); gates.get('c')!.resolve('C')
    await tick()
    gates.get('d')!.resolve('D')
    expect(await Promise.all(all)).toEqual(['A', 'B', 'C', 'D'])
  })

  it('does not cache failures, so the next load retries', async () => {
    let reads = 0
    const loader = createCachedLoader(async () => {
      if (++reads === 1) throw new Error('Request timeout')
      return 'ok'
    })
    await expect(loader.load('a')).rejects.toThrow('Request timeout')
    expect(await loader.load('a')).toBe('ok')
    expect(reads).toBe(2)
  })

  it('a failed read frees its slot', async () => {
    const loader = createCachedLoader(async (k) => { if (k === 'bad') throw new Error('x'); return k }, { concurrency: 1 })
    const bad = loader.load('bad')
    const good = loader.load('good')
    await expect(bad).rejects.toThrow('x')
    expect(await good).toBe('good')
  })

  it('expires entries after the ttl', async () => {
    let t = 0
    let reads = 0
    const loader = createCachedLoader(async () => `v${++reads}`, { ttlMs: 1000, now: () => t })
    expect(await loader.load('a')).toBe('v1')
    t = 999
    expect(await loader.load('a')).toBe('v1')
    t = 1000
    expect(await loader.load('a')).toBe('v2')
  })

  it('evicts the least recently used entry over the budget', async () => {
    let reads = 0
    const loader = createCachedLoader(async (k) => { reads++; return k.repeat(4) }, { maxCacheChars: 8 })
    await loader.load('a'); await loader.load('b')
    await loader.load('a') // refresh a
    await loader.load('c') // evicts b
    expect(loader.stats().cachedChars).toBe(8)
    reads = 0
    await loader.load('a')
    expect(reads).toBe(0)
    await loader.load('b')
    expect(reads).toBe(1)
  })

  it('does not cache a value bigger than the whole budget', async () => {
    let reads = 0
    const loader = createCachedLoader(async () => { reads++; return 'x'.repeat(20) }, { maxCacheChars: 10 })
    await loader.load('a'); await loader.load('a')
    expect(reads).toBe(2)
  })

  it('PRIVATE_LOCKED clears the cache, notifies once per refused read and is not cached', async () => {
    let locked = 0
    let mode: 'ok' | 'locked' = 'ok'
    const loader = createCachedLoader(async (k) => {
      if (mode === 'locked') {
        throw Object.assign(new Error('PRIVATE_LOCKED: This session is private.'), { code: 'PRIVATE_LOCKED' })
      }
      return k
    }, { onPrivateLocked: () => { locked++ } })
    await loader.load('a')
    mode = 'locked'
    await expect(loader.load('b')).rejects.toThrow('PRIVATE_LOCKED')
    expect(locked).toBe(1)
    expect(loader.stats().cached).toBe(0)
    mode = 'ok'
    expect(await loader.load('b')).toBe('b') // after unlock it loads again
  })

  it('recognises PRIVATE_LOCKED by message when the code was dropped (contextBridge)', async () => {
    let locked = 0
    const loader = createCachedLoader(async () => { throw new Error('PRIVATE_LOCKED: nope') }, { onPrivateLocked: () => { locked++ } })
    await expect(loader.load('a')).rejects.toThrow()
    expect(locked).toBe(1)
  })

  it('a read that finishes after clear() is discarded, not returned or cached (#176)', async () => {
    const d = deferred<string>()
    let reads = 0
    const loader = createCachedLoader(() => { reads++; return reads === 1 ? d.promise : Promise.resolve('second') })
    const first = loader.load('a')
    loader.clear() // Private locked while the read was in flight
    d.resolve('private-bytes')
    await expect(first).rejects.toThrow('LOAD_DISCARDED')
    expect(loader.stats().cached).toBe(0)
    expect(await loader.load('a')).toBe('second')
  })

  it('treats a synchronous throw from read as a failed read', async () => {
    const loader = createCachedLoader(() => { throw new Error('boom') })
    await expect(loader.load('a')).rejects.toThrow('boom')
    expect(loader.stats().inFlight).toBe(0)
  })
})
