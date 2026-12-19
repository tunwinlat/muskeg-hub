/**
 * In-memory cache of generated image previews/thumbnails.
 *
 * A preview request decodes the whole source image (a generated 3-4 MB PNG takes ~150 ms of sharp
 * time) and the renderer asks again every time a session is opened or a list re-renders, so an
 * image-heavy session (private or not) paid that cost on every open. Entries are keyed by path,
 * variant and the file's identity (dev, inode, ctime, mtime, size), so an edited, replaced or
 * re-pointed file is never served stale, and bounded by total bytes
 * (least recently used goes first). Concurrent requests for one entry share a single decode.
 *
 * The cache holds derived pixels only and lives in server memory. It is not an access check: callers
 * must authorize the path (`assertPathReadable`) BEFORE asking the cache, as the file handlers do.
 */

import type { BigIntStats } from 'node:fs'
import { stat } from 'node:fs/promises'

/** Default cap on cached bytes (base64 strings count as one byte per character). */
export const THUMBNAIL_CACHE_MAX_BYTES = 48 * 1024 * 1024

/** Entries larger than this are generated but not kept (one huge preview must not evict everything). */
const MAX_ENTRY_BYTES = 4 * 1024 * 1024

export class ThumbnailCache {
  private readonly entries = new Map<string, string>()
  private readonly inflight = new Map<string, Promise<string>>()
  private bytes = 0

  constructor(private readonly maxBytes: number = THUMBNAIL_CACHE_MAX_BYTES) {}

  /**
   * The cached value for (path, variant) at the file's current mtime and size, or `produce()`'s result,
   * which is then cached. A failing `produce` is not cached and rejects every waiter.
   */
  async get(path: string, variant: string, produce: () => Promise<string>, verifiedStats?: BigIntStats): Promise<string> {
    let key: string
    try {
      const info = verifiedStats ?? await stat(path, { bigint: true })
      // dev/ino follow a symlink to its target and change when a file is replaced by rename; ctime
      // changes on any metadata/content change and can't be set back like mtime
      key = `${variant}\0${info.dev}\0${info.ino}\0${info.ctimeNs}\0${info.mtimeNs}\0${info.size}\0${path}`
    } catch {
      return produce() // Not statable: let the producer report the real error
    }

    const hit = this.entries.get(key)
    if (hit !== undefined) {
      // Re-insert to mark as most recently used
      this.entries.delete(key)
      this.entries.set(key, hit)
      return hit
    }

    const pending = this.inflight.get(key)
    if (pending) return pending

    const run = produce().then(
      (value) => {
        this.inflight.delete(key)
        this.store(key, value)
        return value
      },
      (error) => {
        this.inflight.delete(key)
        throw error
      },
    )
    this.inflight.set(key, run)
    return run
  }

  private store(key: string, value: string): void {
    if (value.length > MAX_ENTRY_BYTES || value.length > this.maxBytes) return
    const previous = this.entries.get(key)
    if (previous !== undefined) {
      this.entries.delete(key)
      this.bytes -= previous.length
    }
    this.entries.set(key, value)
    this.bytes += value.length
    for (const [oldest, oldValue] of this.entries) {
      if (this.bytes <= this.maxBytes) break
      this.entries.delete(oldest)
      this.bytes -= oldValue.length
    }
  }

  /** For tests and diagnostics. */
  get size(): number { return this.entries.size }
  get totalBytes(): number { return this.bytes }

  clear(): void {
    this.entries.clear()
    this.bytes = 0
  }
}

/** The process-wide cache the file RPC handlers use. */
export const thumbnailCache = new ThumbnailCache()
