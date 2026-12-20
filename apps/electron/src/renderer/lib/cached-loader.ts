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
 * Private content must not outlive the unlock. Callers `clear()` the loader whenever Private locks,
 * and `clear()` starts a new epoch: it drops every cached entry, and every load requested before it
 * fails with `LOAD_DISCARDED` instead of delivering its value. A load still waiting for a slot is
 * rejected at once and never reaches the server; a read already on the wire is rejected when its
 * answer arrives, and its value is never cached (#176). A later load of the same key starts a fresh
 * read in the new epoch, so the server's lock check runs again.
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
  /** A current-epoch read was refused with PRIVATE_LOCKED. Called after the cache was cleared. */
  onPrivateLocked?: () => void
}

export interface CachedLoader<T = string> {
  load(key: string): Promise<T>
  /**
   * Drop every cached entry and start a new epoch: loads requested before this call reject with
   * `LOAD_DISCARDED` (queued ones at once, ones in flight when their read settles) and are never cached.
   */
  clear(): void
  /** For tests and diagnostics. `inFlight` counts current-epoch keys; `running` counts dispatched reads of any epoch. */
  stats(): { cached: number; cachedChars: number; inFlight: number; queued: number; running: number }
}

/** Code of the error a load rejects with when `clear()` ran (Private locked) before it delivered. */
export const LOAD_DISCARDED = 'LOAD_DISCARDED'

export class LoadDiscardedError extends Error {
  readonly code = LOAD_DISCARDED
  constructor() {
    super(`${LOAD_DISCARDED}: the image cache was cleared while this read was pending`)
    this.name = 'LoadDiscardedError'
  }
}

/** True for the rejection of a load that `clear()` discarded. Callers treat it as a failed load. */
export function isLoadDiscardedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  if ((error as { code?: unknown }).code === LOAD_DISCARDED) return true
  const message = (error as { message?: unknown }).message
  return typeof message === 'string' && message.startsWith(`${LOAD_DISCARDED}:`)
}

interface CacheEntry<T> {
  value: T
  expiresAt: number
}

interface QueuedLoad {
  start(): void
  /** clear() ran before this load got a slot: reject it without reading. */
  discard(): void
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
  /** Loads of the current epoch, for dedupe. clear() empties it, so a later load never joins an older read. */
  const inFlight = new Map<string, Promise<T>>()
  let queue: QueuedLoad[] = []
  let running = 0
  /** Bumped by clear(). A load only delivers (and caches) if the epoch it was requested in is still current. */
  let epoch = 0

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
      queue.shift()!.start()
    }
  }

  function clear(): void {
    epoch += 1
    cache.clear()
    cachedChars = 0
    inFlight.clear()
    // Loads still waiting for a slot never reach the server.
    const discarded = queue
    queue = []
    for (const job of discarded) job.discard()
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

    const requestedIn = epoch
    let promise!: Promise<T>
    promise = new Promise<T>((resolve, reject) => {
      queue.push({
        discard: () => reject(new LoadDiscardedError()),
        start: () => {
          let request: Promise<T>
          try {
            request = Promise.resolve(read(key))
          } catch (error) {
            request = Promise.reject(error)
          }
          // Free the key and the slot before settling, so a caller that continues right away
          // starts a fresh read instead of getting this (possibly failed) one back. The key is only
          // freed if it is still ours: after clear() it may belong to a newer load.
          const settle = () => {
            if (inFlight.get(key) === promise) inFlight.delete(key)
            running -= 1
          }
          // Nothing below may skip settle()/resolve()/reject()/pump(): a throw would leak the slot
          // and the key and the load would never settle (with 2 slots, two throws stall the loader).
          request.then(
            (value) => {
              settle()
              if (requestedIn !== epoch) {
                // clear() ran while this read was on the wire: its value must not reach anyone.
                reject(new LoadDiscardedError())
              } else {
                try {
                  store(key, value)
                } catch (error) {
                  console.warn('[cached-loader] Could not cache a loaded value:', error)
                }
                resolve(value)
              }
              pump()
            },
            (error: unknown) => {
              settle()
              // A refusal of a read from before clear() is old news: the lock that cleared us is
              // already known, and clearing again would discard loads of the current epoch.
              if (requestedIn === epoch && isPrivateLockedError(error)) {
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
        },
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
    stats: () => ({ cached: cache.size, cachedChars, inFlight: inFlight.size, queued: queue.length, running }),
  }
}
