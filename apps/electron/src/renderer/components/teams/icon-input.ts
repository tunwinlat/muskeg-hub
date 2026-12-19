/**
 * The team and profile icon inputs hold a short emoji. `maxLength` counts UTF-16 code units, which
 * cuts ZWJ sequences (👨‍👩‍👧 is 8, 🏳️‍🌈 is 6, a keycap or flag more) in half, so the limit is counted in
 * grapheme clusters instead. Pure, unit-tested in __tests__/icon-input.test.ts.
 */

/** Icons are one emoji; a few clusters leave room for a pair without allowing a sentence. */
export const ICON_MAX_GRAPHEMES = 4

/** Hard cap in code units, so a pathological cluster (endless combining marks) can't be pasted in. */
export const ICON_MAX_CODE_UNITS = 64

function segment(value: string): string[] {
  const Segmenter = (Intl as { Segmenter?: new (locale?: string, options?: { granularity: 'grapheme' }) => { segment(input: string): Iterable<{ segment: string }> } }).Segmenter
  if (Segmenter) return Array.from(new Segmenter(undefined, { granularity: 'grapheme' }).segment(value), s => s.segment)
  // No Intl.Segmenter: code points still never split a surrogate pair
  return Array.from(value)
}

export function graphemeCount(value: string): number {
  return segment(value).length
}

/** `value` cut to `maxGraphemes` clusters (and `ICON_MAX_CODE_UNITS` code units), never inside one. */
export function clampIcon(value: string, maxGraphemes: number = ICON_MAX_GRAPHEMES): string {
  let out = ''
  let count = 0
  for (const cluster of segment(value)) {
    if (count >= maxGraphemes || out.length + cluster.length > ICON_MAX_CODE_UNITS) break
    out += cluster
    count++
  }
  return out
}
