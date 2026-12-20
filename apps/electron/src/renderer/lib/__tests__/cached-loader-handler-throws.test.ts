import { describe, expect, it } from 'bun:test'
import { createCachedLoader } from '../cached-loader'
const locked = () => Object.assign(new Error('PRIVATE_LOCKED: This session is private.'), { code: 'PRIVATE_LOCKED' })

// FAILS on 11a2fd99: cached-loader.ts:134 calls options.onPrivateLocked() before settle(); a throw there skips
// settle()/reject()/pump(), leaking the slot and the inFlight key forever (the load never settles).
describe('PRIVATE_LOCKED handler robustness', () => {
  it('a handler that throws does not leak the slot', async () => {
    const loader = createCachedLoader(async (k) => { if (k === 'x') throw locked(); return k }, {
      concurrency: 1,
      onPrivateLocked: () => { throw new Error('handler bug') },
    })
    const x = loader.load('x').catch(() => 'rejected')
    // y was queued before the refusal, so the refusal's clear() discards it (#176); it must still settle.
    const y = loader.load('y').catch((e: Error) => e.message)
    await x
    expect(await Promise.race([y, new Promise(r => setTimeout(() => r('STUCK'), 200))])).toMatch(/^LOAD_DISCARDED/)
    // ...and the slot is free for a load after the refusal.
    const z = loader.load('z')
    expect(await Promise.race([z, new Promise(r => setTimeout(() => r('STUCK'), 200))])).toBe('z')
  })
})
