/**
 * A keyed loader for image reads that go to the server over the transport (`readFileDataUrl`,
 * `readFilePreviewDataUrl`). Every call used to be a fresh, full-size read:
 *
 * - no cache, so a message that re-mounted (scrolling, switching sessions, a panel re-render)
 *   fetched the same multi-MB base64 payload again;
 * - no concurrency limit, so a session with dozens of images put them all on one WebSocket at
 *   once, and the later ones sat behind the earlier ones until the 30 s request timeout fired;
 * - a `PRIVATE_LOCKED` refusal looked like any other failure ("Failed to load image files") and
 *   the window never learned that its Private unlock had expired on the server (#101).
 *
 * This loader dedupes in-flight reads, keeps a small byte-bounded LRU of results, runs a few
 * reads at a time (the request timeout only starts when a read is dispatched), never caches a
 * failure, and reports `PRIVATE_LOCKED` once so the window can lock Private and ask for the PIN.
 *
 * Private content must not outlive the unlock: `clear()` drops every entry and keeps reads that
 * were already in flight from repopulating the cache. Callers clear it whenever Private locks.
 */

import { isPrivateLockedError } from '../atoms/private-sessions'

export interface CachedLoaderOptions<T = string> {
  /** Reads dispatched at the same time. Default 2 (one WebSocket carries them all, see above). */
  concurrency?: number
  /** Cache budget in characters of the loaded values (a data URL is ~1 byte per character). Default 64M. */
  maxCacheChars?: number
  /** Size of one loaded value, in the same unit as `maxCacheChars`. Default: a string's length (0 otherwise). */
  sizeOf?: (value: T) => number
  /** How long a cached entry is served. Default 5 minutes (an agent may overwrite an image in place). */
  ttlMs?: number
  now?: () => number
  /** A read was refused with PRIVATE_LOCKED. Called after the cache was cleared. */
  onPrivateLocked?: () => void
}

export interface CachedLoader<T = string> {
  load(key: string): Promise<T>
  /** Drop every cached entry; reads in flight finish but are not cached. */
  clear(): void
  /** For tests and diagnostics. */
  stats(): { cached: number; cachedChars: number; inFlight: number; queued: number }
}

interface CacheEntry<T> {
  value: T
  expiresAt: number
}

export function createCachedLoader<T = string>(
  read: (key: string) => Promise<T>,
  options: CachedLoaderOptions<T> = {},
): CachedLoader<T> {
  const concurrency = Math.max(1, options.concurrency ?? 2)
  const maxCacheChars = options.maxCacheChars ?? 64 * 1024 * 1024
  const ttlMs = options.ttlMs ?? 5 * 60_000
  const now = options.now ?? Date.now
  const sizeOf = options.sizeOf ?? ((value: T) => (typeof value === 'string' ? value.length : 0))

  /** Insertion order is recency order (a hit re-inserts). */
  const cache = new Map<string, CacheEntry<T>>()
  let cachedChars = 0
  const inFlight = new Map<string, Promise<T>>()
  const queue: Array<() => void> = []
  let running = 0
  let generation = 0

  function drop(key: string): void {
    const entry = cache.get(key)
    if (!entry) return
    cache.delete(key)
    cachedChars -= sizeOf(entry.value)
  }

  function store(key: string, value: T): void {
    const size = sizeOf(value)
    if (size > maxCacheChars) return
    drop(key)
    cache.set(key, { value, expiresAt: now() + ttlMs })
    cachedChars += size
    for (const oldest of cache.keys()) {
      if (cachedChars <= maxCacheChars) break
      drop(oldest)
    }
  }

  function pump(): void {
    while (running < concurrency && queue.length > 0) {
      running += 1
      queue.shift()!()
    }
  }

  function clear(): void {
    generation += 1
    cache.clear()
    cachedChars = 0
  }

  function load(key: string): Promise<T> {
    const hit = cache.get(key)
    if (hit) {
      if (hit.expiresAt > now()) {
        cache.delete(key)
        cache.set(key, hit)
        return Promise.resolve(hit.value)
      }
      drop(key)
    }

    const pending = inFlight.get(key)
    if (pending) return pending

    const promise = new Promise<T>((resolve, reject) => {
      queue.push(() => {
        const startedIn = generation
        let request: Promise<T>
        try {
          request = Promise.resolve(read(key))
        } catch (error) {
          request = Promise.reject(error)
        }
        // Free the key and the slot before settling, so a caller that continues right away
        // starts a fresh read instead of getting this (possibly failed) one back.
        const settle = () => {
          inFlight.delete(key)
          running -= 1
        }
        // Nothing below may skip settle()/resolve()/reject()/pump(): a throw would leak the slot
        // and the key and the load would never settle (with 2 slots, two throws stall the loader).
        request.then(
          (value) => {
            try {
              if (startedIn === generation) store(key, value)
            } catch (error) {
              console.warn('[cached-loader] Could not cache a loaded value:', error)
            }
            settle()
            resolve(value)
            pump()
          },
          (error: unknown) => {
            settle()
            if (isPrivateLockedError(error)) {
              clear()
              try {
                options.onPrivateLocked?.()
              } catch (handlerError) {
                console.error('[cached-loader] onPrivateLocked handler threw:', handlerError)
              }
            }
            reject(error)
            pump()
          },
        )
      })
    })
    inFlight.set(key, promise)
    // Callers handle the rejection; don't surface a second, unhandled one from the shared promise.
    promise.catch(() => {})
    pump()
    return promise
  }

  return {
    load,
    clear,
    stats: () => ({ cached: cache.size, cachedChars, inFlight: inFlight.size, queued: queue.length }),
  }
}
