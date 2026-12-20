import { describe, expect, test } from 'bun:test'
import { createCounters, eventNames } from '../chat-diagnostics'

describe('chat diagnostics counters', () => {
  test('records only predefined event counts, with a bounded maximum and independent snapshots', () => {
    const counts = createCounters()
    for (let i = 0; i < 10010; i++) counts.increment('input')
    const snapshot = counts.snapshot()
    expect(snapshot.input).toBe(9999)
    expect(Object.keys(snapshot)).toEqual([...eventNames])
    snapshot.input = 0
    expect(counts.snapshot().input).toBe(9999)
    expect(counts.snapshot().pointerdown).toBe(0)
  })
})
