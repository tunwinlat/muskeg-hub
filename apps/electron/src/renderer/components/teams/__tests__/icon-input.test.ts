import { describe, expect, it } from 'bun:test'
import { clampIcon, graphemeCount, ICON_MAX_CODE_UNITS, ICON_MAX_GRAPHEMES } from '../icon-input'

describe('icon input', () => {
  it('counts a ZWJ family and a flag as one cluster each, not by code units', () => {
    const family = '👨‍👩‍👧‍👦' // 11 code units
    const rainbow = '🏳️‍🌈'
    expect(family.length).toBeGreaterThan(8)
    expect(graphemeCount(family)).toBe(1)
    expect(graphemeCount(rainbow)).toBe(1)
    expect(graphemeCount('🇨🇦')).toBe(1)
    expect(graphemeCount('🛡️')).toBe(1)
  })

  it('keeps a long ZWJ emoji whole (maxLength={8} used to cut it)', () => {
    const family = '👨‍👩‍👧‍👦'
    expect(clampIcon(family)).toBe(family)
    expect(clampIcon(`${family}${family}`)).toBe(`${family}${family}`)
  })

  it('cuts at a cluster boundary past the limit, never inside a cluster', () => {
    const family = '👨‍👩‍👧‍👦'
    const input = family.repeat(ICON_MAX_GRAPHEMES + 3)
    const out = clampIcon(input)
    expect(graphemeCount(out)).toBe(ICON_MAX_GRAPHEMES)
    expect(out).toBe(family.repeat(ICON_MAX_GRAPHEMES))
    expect(clampIcon('abcdefgh')).toBe('abcd')
  })

  it('refuses an endless cluster (combining marks) past the code-unit cap', () => {
    const out = clampIcon('a' + '́'.repeat(500))
    expect(out.length).toBeLessThanOrEqual(ICON_MAX_CODE_UNITS)
    expect(clampIcon('')).toBe('')
  })
})
