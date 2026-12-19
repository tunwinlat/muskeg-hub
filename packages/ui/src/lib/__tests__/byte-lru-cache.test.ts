import { describe, it, expect } from 'bun:test'
import { ByteLruCache, estimateEntryBytes } from '../byte-lru-cache'

const big = (n: number) => 'x'.repeat(n)

describe('ByteLruCache', () => {
  it('stores and returns values', () => {
    const c = new ByteLruCache({ maxBytes: 10_000, maxEntries: 10 })
    c.set('a', '1')
    expect(c.get('a')).toBe('1')
    expect(c.get('missing')).toBeUndefined()
  })

  it('evicts least-recently-used entries when the byte budget is exceeded', () => {
    const entry = estimateEntryBytes('k1', big(1000))
    const c = new ByteLruCache({ maxBytes: entry * 3 + 10, maxEntries: 100 })
    c.set('k1', big(1000))
    c.set('k2', big(1000))
    c.set('k3', big(1000))
    expect(c.size).toBe(3)
    c.set('k4', big(1000))
    expect(c.get('k1')).toBeUndefined()
    expect(c.get('k4')).toBeDefined()
    expect(c.bytes).toBeLessThanOrEqual(entry * 3 + 10)
  })

  it('get refreshes recency so a hot entry survives', () => {
    const entry = estimateEntryBytes('k1', big(1000))
    const c = new ByteLruCache({ maxBytes: entry * 3 + 10, maxEntries: 100 })
    c.set('k1', big(1000))
    c.set('k2', big(1000))
    c.set('k3', big(1000))
    c.get('k1')
    c.set('k4', big(1000))
    expect(c.get('k1')).toBeDefined()
    expect(c.get('k2')).toBeUndefined()
  })

  it('evicts several small entries to fit one large one', () => {
    const c = new ByteLruCache({ maxBytes: 20_000, maxEntries: 1000 })
    for (let i = 0; i < 50; i++) c.set(`s${i}`, big(100))
    const before = c.size
    c.set('large', big(8_000))
    expect(c.get('large')).toBeDefined()
    expect(c.size).toBeLessThan(before + 1)
    expect(c.bytes).toBeLessThanOrEqual(20_000)
  })

  it('still honours the entry cap', () => {
    const c = new ByteLruCache({ maxBytes: 1_000_000, maxEntries: 3 })
    for (let i = 0; i < 10; i++) c.set(`k${i}`, 'v')
    expect(c.size).toBe(3)
    expect(c.get('k9')).toBe('v')
    expect(c.get('k6')).toBeUndefined()
  })

  it('does not cache a single entry larger than the whole budget (and keeps the rest)', () => {
    const c = new ByteLruCache({ maxBytes: 5_000, maxEntries: 10 })
    c.set('small', 'v')
    c.set('huge', big(50_000))
    expect(c.get('huge')).toBeUndefined()
    expect(c.get('small')).toBe('v')
  })

  it('replacing a key does not double count bytes', () => {
    const c = new ByteLruCache({ maxBytes: 100_000, maxEntries: 10 })
    c.set('k', big(1000))
    const once = c.bytes
    c.set('k', big(1000))
    expect(c.bytes).toBe(once)
    expect(c.size).toBe(1)
  })

  it('clear empties the cache and resets the byte count', () => {
    const c = new ByteLruCache({ maxBytes: 100_000, maxEntries: 10 })
    c.set('k', big(1000))
    c.clear()
    expect(c.size).toBe(0)
    expect(c.bytes).toBe(0)
    expect(c.get('k')).toBeUndefined()
  })
})
