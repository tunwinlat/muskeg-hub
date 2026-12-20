/**
 * Independent verification of cached-loader.ts for #101: slot starvation, failure/slot release,
 * clear() vs reads in flight, and PRIVATE_LOCKED notification counts. The last block drives the
 * loader through the real WsRpcServer/WsRpcClient pair, because a hung read is only survivable if
 * the transport settles every request (30 s timeout, connection loss).
 */
import { afterEach, describe, expect, it } from 'bun:test'
import { WsRpcServer, WsRpcClient } from '@craft-agent/server-core/transport'
import { createCachedLoader, isLoadDiscardedError } from '../cached-loader'

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
const tick = () => new Promise(r => setTimeout(r, 0))
const locked = () => Object.assign(new Error('PRIVATE_LOCKED: This session is private.'), { code: 'PRIVATE_LOCKED' })

describe('concurrency-slot starvation', () => {
  it('characterisation: the loader has no timeout of its own, a read that never settles holds its slot', async () => {
    const started: string[] = []
    const loader = createCachedLoader((k) => { started.push(k); return new Promise<string>(() => {}) }, { concurrency: 2 })
    void loader.load('hang1'); void loader.load('hang2')
    const third = loader.load('ok')
    let settled = false
    void third.then(() => { settled = true }, () => { settled = true })
    await new Promise(r => setTimeout(r, 50))
    expect(started).toEqual(['hang1', 'hang2'])
    expect(settled).toBe(false)
    expect(loader.stats()).toMatchObject({ inFlight: 3, queued: 1 })
  })

  it('timed-out reads release their slots so queued loads run (what the transport timeout provides)', async () => {
    const read = (k: string) => k.startsWith('hang')
      ? new Promise<string>((_, reject) => setTimeout(() => reject(new Error('Request timeout: file:readDataUrl (30000ms)')), 30))
      : Promise.resolve(`data:${k}`)
    const loader = createCachedLoader(read, { concurrency: 2 })
    const h1 = loader.load('hang1'); const h2 = loader.load('hang2')
    const ok = loader.load('ok')
    await expect(h1).rejects.toThrow('Request timeout')
    await expect(h2).rejects.toThrow('Request timeout')
    expect(await ok).toBe('data:ok')
    expect(loader.stats()).toMatchObject({ inFlight: 0, queued: 0, cached: 1 })
    // the timed-out key was not cached and can be retried
    await expect(loader.load('hang1')).rejects.toThrow('Request timeout')
  })
})

describe('failure handling', () => {
  it('releases the slot on rejection and never caches the failure, for every concurrency slot', async () => {
    let n = 0
    const loader = createCachedLoader(async (k) => { if (k.startsWith('bad')) { n++; throw new Error('nope') } return k }, { concurrency: 2 })
    const results = await Promise.allSettled(['bad1', 'bad2', 'bad3', 'bad4', 'good'].map(k => loader.load(k)))
    expect(results.map(r => r.status)).toEqual(['rejected', 'rejected', 'rejected', 'rejected', 'fulfilled'])
    expect(loader.stats()).toMatchObject({ inFlight: 0, queued: 0, cached: 1 })
    await expect(loader.load('bad1')).rejects.toThrow('nope')
    expect(n).toBe(5) // bad1 was read again, not served from a cached failure
  })

  it('callers sharing a failed in-flight read all see the rejection, with no unhandled rejection', async () => {
    const d = deferred<string>()
    const loader = createCachedLoader(() => d.promise)
    const a = loader.load('k'); const b = loader.load('k')
    d.reject(new Error('boom'))
    const [ra, rb] = await Promise.allSettled([a, b])
    expect(ra.status).toBe('rejected'); expect(rb.status).toBe('rejected')
  })
})

describe('clear() and reads in flight (#176: a lock epoch)', () => {
  it('a read in flight at clear() rejects with LOAD_DISCARDED and never lands in the cache', async () => {
    const d = deferred<string>()
    const loader = createCachedLoader(() => d.promise)
    const a = loader.load('a')
    loader.clear()
    d.resolve('A-private')
    const err = await a.then(() => null, (e: unknown) => e)
    expect(isLoadDiscardedError(err)).toBe(true)
    expect((err as { code?: string }).code).toBe('LOAD_DISCARDED')
    expect(loader.stats()).toMatchObject({ cached: 0, inFlight: 0, running: 0 })
  })

  it('every caller sharing an in-flight read is refused, not only the first', async () => {
    const d = deferred<string>()
    const loader = createCachedLoader(() => d.promise)
    const a = loader.load('a'); const b = loader.load('a')
    loader.clear()
    d.resolve('A-private')
    const results = await Promise.allSettled([a, b])
    expect(results.map(r => r.status)).toEqual(['rejected', 'rejected'])
  })

  it('a load queued before clear() is rejected at once and never reaches read()', async () => {
    const gates: Array<ReturnType<typeof deferred<string>>> = []
    const started: string[] = []
    const loader = createCachedLoader((k) => { started.push(k); const d = deferred<string>(); gates.push(d); return d.promise }, { concurrency: 1 })
    const a = loader.load('a')
    const b = loader.load('b') // waiting for the only slot
    expect(loader.stats().queued).toBe(1)
    loader.clear()
    expect(loader.stats().queued).toBe(0)
    await expect(b).rejects.toThrow('LOAD_DISCARDED') // settles before a's read answers
    gates[0]!.resolve('A-private')
    await expect(a).rejects.toThrow('LOAD_DISCARDED')
    await tick()
    expect(started).toEqual(['a']) // b was never dispatched across the lock
    expect(loader.stats()).toMatchObject({ cached: 0, inFlight: 0, queued: 0, running: 0 })
  })

  it('a load after clear() starts a fresh read instead of joining the pre-clear one', async () => {
    const gates: Array<ReturnType<typeof deferred<string>>> = []
    const loader = createCachedLoader(() => { const d = deferred<string>(); gates.push(d); return d.promise })
    const first = loader.load('a')
    loader.clear()
    const second = loader.load('a')
    expect(gates.length).toBe(2)
    gates[0]!.resolve('before-lock')
    await expect(first).rejects.toThrow('LOAD_DISCARDED')
    expect(loader.stats().inFlight).toBe(1) // the old read settling did not free the new read's key
    gates[1]!.resolve('after-unlock')
    expect(await second).toBe('after-unlock')
    expect(loader.stats().cached).toBe(1)
    expect(await loader.load('a')).toBe('after-unlock') // served from the cache, no third read
    expect(gates.length).toBe(2)
  })

  it('a stale read that resolves late does not overwrite the new epoch\'s cached value', async () => {
    const gates: Array<ReturnType<typeof deferred<string>>> = []
    const loader = createCachedLoader(() => { const d = deferred<string>(); gates.push(d); return d.promise })
    const first = loader.load('a')
    loader.clear()
    const second = loader.load('a')
    gates[1]!.resolve('fresh')
    expect(await second).toBe('fresh')
    gates[0]!.resolve('stale-private')
    await expect(first).rejects.toThrow('LOAD_DISCARDED')
    expect(await loader.load('a')).toBe('fresh')
  })

  it('a pre-clear read failing after clear() keeps its error, frees its slot, and does not clear the new epoch', async () => {
    const gates: Array<ReturnType<typeof deferred<string>>> = []
    let locks = 0
    const loader = createCachedLoader(() => { const d = deferred<string>(); gates.push(d); return d.promise }, {
      concurrency: 2,
      onPrivateLocked: () => { locks++ },
    })
    const old = loader.load('old')
    loader.clear()
    const fresh = loader.load('fresh')
    gates[0]!.reject(locked()) // the stale read's refusal is old news
    await expect(old).rejects.toThrow('PRIVATE_LOCKED')
    expect(locks).toBe(0)
    gates[1]!.resolve('F')
    expect(await fresh).toBe('F')
    expect(loader.stats()).toMatchObject({ cached: 1, running: 0 })
  })

  it('slots held by pre-clear reads are released when they settle, so post-clear loads still run', async () => {
    const gates = new Map<string, ReturnType<typeof deferred<string>>>()
    const started: string[] = []
    const loader = createCachedLoader((k) => { started.push(k); const d = deferred<string>(); gates.set(k, d); return d.promise }, { concurrency: 1 })
    const a = loader.load('a')
    loader.clear()
    const b = loader.load('b') // waits behind the stale read's slot
    expect(started).toEqual(['a'])
    gates.get('a')!.resolve('A')
    await expect(a).rejects.toThrow('LOAD_DISCARDED')
    await tick()
    expect(started).toEqual(['a', 'b'])
    gates.get('b')!.resolve('B')
    expect(await b).toBe('B')
  })
})

describe('PRIVATE_LOCKED', () => {
  it('a refusal discards the queued loads: 6 loads against a locked server make 2 reads and notify once, not in a loop', async () => {
    let calls = 0
    let locks = 0
    const loader = createCachedLoader(async () => { calls++; throw locked() }, { concurrency: 2, onPrivateLocked: () => { locks++ } })
    const r = await Promise.allSettled(['1', '2', '3', '4', '5', '6'].map(k => loader.load(k)))
    expect(r.every(x => x.status === 'rejected')).toBe(true)
    await new Promise(res => setTimeout(res, 50))
    // The first refusal clears the loader (#176): the second read was already on the wire and fails with
    // its own PRIVATE_LOCKED (old news, not reported again); the four queued loads never reach the server.
    expect(calls).toBe(2)
    expect(locks).toBe(1)
    const reasons = r.map(x => (x as PromiseRejectedResult).reason as Error)
    expect(reasons.slice(0, 2).every(e => /PRIVATE_LOCKED/.test(e.message))).toBe(true)
    expect(reasons.slice(2).every(e => isLoadDiscardedError(e))).toBe(true)
  })
})

describe('over the real transport', () => {
  const TOKEN = 'test-token-with-enough-entropy-to-pass'
  const teardown: Array<() => void | Promise<void>> = []
  afterEach(async () => {
    for (const fn of teardown.splice(0).reverse()) { try { await fn() } catch { /* best effort */ } }
  })

  async function setup(requestTimeout: number) {
    const server = new WsRpcServer({ host: '127.0.0.1', port: 0, requireAuth: true, validateToken: async t => t === TOKEN, serverId: 'test' })
    server.handle('test:read', async (_ctx, key: string) => {
      if (key.startsWith('hang')) return new Promise(() => {}) // never answers
      return `data:${key}`
    })
    await server.listen()
    teardown.push(() => server.close())
    const client = new WsRpcClient(`ws://127.0.0.1:${server.port}`, { token: TOKEN, workspaceId: 'ws', autoReconnect: false, requestTimeout })
    client.connect()
    teardown.push(() => client.destroy())
    const start = Date.now()
    while (!client.isConnected) {
      if (Date.now() - start > 3000) throw new Error('not connected')
      await new Promise(r => setTimeout(r, 10))
    }
    return { server, client }
  }

  it('two hung RPCs do not block later image loads past the request timeout', async () => {
    const { client } = await setup(300)
    const loader = createCachedLoader((k) => client.invoke('test:read', k), { concurrency: 2 })
    const t0 = Date.now()
    const h1 = loader.load('hang1').catch((e: Error) => e.message)
    const h2 = loader.load('hang2').catch((e: Error) => e.message)
    const ok = await loader.load('img')
    expect(ok).toBe('data:img')
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250) // it had to wait for the timeout...
    expect(Date.now() - t0).toBeLessThan(2000)          // ...but not forever
    expect(await h1).toMatch(/Request timeout/)
    expect(await h2).toMatch(/Request timeout/)
    expect(loader.stats()).toMatchObject({ inFlight: 0, queued: 0 })
  })

  it('a connection lost with reads in flight rejects them and frees the slots', async () => {
    const { client } = await setup(30_000)
    const loader = createCachedLoader((k) => client.invoke('test:read', k), { concurrency: 2 })
    const h1 = loader.load('hang1').catch((e: Error) => e.message)
    const h2 = loader.load('hang2').catch((e: Error) => e.message)
    const queued = loader.load('img').catch((e: Error) => e.message)
    await new Promise(r => setTimeout(r, 100))
    client.destroy() // stands in for the socket dropping
    expect(await h1).toMatch(/Client destroyed|Connection lost/)
    expect(await h2).toMatch(/Client destroyed|Connection lost/)
    expect(await queued).toMatch(/destroyed|Not connected|Connection lost/) // fails fast instead of waiting
    expect(loader.stats()).toMatchObject({ inFlight: 0, queued: 0 })
  })
})
