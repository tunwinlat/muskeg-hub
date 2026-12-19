import { describe, it, expect } from 'bun:test'
import { nextRovingIndex } from '../roving-focus'

describe('nextRovingIndex', () => {
  it('moves down and up, wrapping at the ends', () => {
    expect(nextRovingIndex('ArrowDown', 0, 3)).toBe(1)
    expect(nextRovingIndex('ArrowDown', 2, 3)).toBe(0)
    expect(nextRovingIndex('ArrowUp', 2, 3)).toBe(1)
    expect(nextRovingIndex('ArrowUp', 0, 3)).toBe(2)
  })

  it('Home and End jump to the ends', () => {
    expect(nextRovingIndex('Home', 2, 5)).toBe(0)
    expect(nextRovingIndex('End', 1, 5)).toBe(4)
  })

  it('from outside the list, ArrowDown lands on the first and ArrowUp on the last', () => {
    expect(nextRovingIndex('ArrowDown', -1, 4)).toBe(0)
    expect(nextRovingIndex('ArrowUp', -1, 4)).toBe(3)
  })

  it('ignores other keys (Tab keeps its native behaviour) and empty lists', () => {
    expect(nextRovingIndex('Tab', 1, 3)).toBeNull()
    expect(nextRovingIndex('Enter', 1, 3)).toBeNull()
    expect(nextRovingIndex('ArrowDown', -1, 0)).toBeNull()
  })
})
