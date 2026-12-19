/**
 * A string-valued LRU cache bounded by approximate bytes as well as entry count.
 *
 * Shiki output is large and very uneven (a one-line snippet is ~1 KB of HTML, a 2,000-line file is
 * several MB), so counting entries alone either wastes memory or evicts everything useful.
 * JS strings are UTF-16, so the size estimate is 2 bytes per code unit plus the key and a small
 * per-entry overhead. `get` refreshes recency (a true LRU, unlike insertion-order eviction).
 */

export interface ByteLruCacheOptions {
  /** Evict least-recently-used entries until the estimated size is at or under this. */
  maxBytes: number
  /** Also cap the entry count. */
  maxEntries: number
}

/** Rough fixed cost of a Map entry plus two string headers. */
const ENTRY_OVERHEAD_BYTES = 64

export function estimateEntryBytes(key: string, value: string): number {
  return (key.length + value.length) * 2 + ENTRY_OVERHEAD_BYTES
}

export class ByteLruCache {
  private readonly map = new Map<string, { value: string; bytes: number }>()
  private totalBytes = 0

  constructor(private readonly options: ByteLruCacheOptions) {}

  get(key: string): string | undefined {
    const entry = this.map.get(key)
    if (!entry) return undefined
    // Re-insert to mark as most recently used (Map iterates in insertion order).
    this.map.delete(key)
    this.map.set(key, entry)
    return entry.value
  }

  set(key: string, value: string): void {
    const existing = this.map.get(key)
    if (existing) {
      this.totalBytes -= existing.bytes
      this.map.delete(key)
    }
    const bytes = estimateEntryBytes(key, value)
    // A single entry bigger than the whole budget is not worth caching (it would evict everything).
    if (bytes > this.options.maxBytes) return
    this.map.set(key, { value, bytes })
    this.totalBytes += bytes
    this.evict()
  }

  clear(): void {
    this.map.clear()
    this.totalBytes = 0
  }

  get size(): number {
    return this.map.size
  }

  /** Estimated bytes currently held. */
  get bytes(): number {
    return this.totalBytes
  }

  private evict(): void {
    for (const [key, entry] of this.map) {
      if (this.map.size <= this.options.maxEntries && this.totalBytes <= this.options.maxBytes) break
      this.map.delete(key)
      this.totalBytes -= entry.bytes
    }
  }
}
