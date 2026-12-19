import { describe, it, expect } from 'bun:test'
import { createPrivateRelockController, PRIVATE_HIDDEN_GRACE_MS, PRIVATE_IDLE_TIMEOUT_MS } from '../private-relock'

/** A fake clock whose timers fire when it is advanced. */
function harness(options: { frozenTimers?: boolean } = {}) {
  let time = 0
  let nextId = 1
  const timers = new Map<number, { at: number; fn: () => void }>()
  let relocks = 0
  const controller = createPrivateRelockController({
    onRelock: () => { relocks++ },
    now: () => time,
    setTimer: (fn, ms) => { const id = nextId++; timers.set(id, { at: time + ms, fn }); return id },
    clearTimer: (id) => { timers.delete(id as number) },
  })
  return {
    controller,
    get relocks() { return relocks },
    /** Move the clock; timers due on the way fire in order (none when the page's timers are frozen). */
    advance(ms: number) {
      const target = time + ms
      while (!options.frozenTimers) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        timers.delete(due[0])
        time = due[1].at
        due[1].fn()
      }
      time = target
    },
  }
}

describe('private relock controller', () => {
  it('relocks after the idle timeout without input', () => {
    const h = harness()
    h.advance(PRIVATE_IDLE_TIMEOUT_MS - 1)
    expect(h.relocks).toBe(0)
    h.advance(1)
    expect(h.relocks).toBe(1)
  })

  it('input keeps it unlocked: the idle timer restarts', () => {
    const h = harness()
    h.advance(PRIVATE_IDLE_TIMEOUT_MS - 5_000)
    h.controller.activity()
    h.advance(PRIVATE_IDLE_TIMEOUT_MS - 5_000)
    expect(h.relocks).toBe(0)
    h.advance(5_000)
    expect(h.relocks).toBe(1)
  })

  it('does not relock on a quick app switch (hidden shorter than the grace)', () => {
    const h = harness()
    h.controller.hidden()
    h.advance(PRIVATE_HIDDEN_GRACE_MS - 1_000)
    h.controller.visible()
    h.advance(PRIVATE_HIDDEN_GRACE_MS * 2)
    expect(h.relocks).toBe(0)
  })

  it('relocks when the window stays hidden past the grace', () => {
    const h = harness()
    h.controller.hidden()
    h.advance(PRIVATE_HIDDEN_GRACE_MS)
    expect(h.relocks).toBe(1)
  })

  it('relocks on return when the hidden page\'s timers were frozen past the grace', () => {
    const h = harness({ frozenTimers: true })
    h.controller.hidden()
    h.advance(PRIVATE_HIDDEN_GRACE_MS + 5_000)
    expect(h.relocks).toBe(0)
    h.controller.visible()
    expect(h.relocks).toBe(1)
  })

  it('relocks on return when the idle time passed while the timers were frozen', () => {
    const h = harness({ frozenTimers: true })
    h.advance(PRIVATE_IDLE_TIMEOUT_MS + 1)
    h.controller.visible()
    expect(h.relocks).toBe(1)
  })

  it('relocks once, and nothing fires after dispose', () => {
    const h = harness()
    h.advance(PRIVATE_IDLE_TIMEOUT_MS)
    h.advance(PRIVATE_IDLE_TIMEOUT_MS * 3)
    expect(h.relocks).toBe(1)
    const h2 = harness()
    h2.controller.hidden()
    h2.controller.dispose()
    h2.advance(PRIVATE_IDLE_TIMEOUT_MS * 2)
    expect(h2.relocks).toBe(0)
  })

  it('ignores a second hidden() so the grace is not extended', () => {
    const h = harness()
    h.controller.hidden()
    h.advance(PRIVATE_HIDDEN_GRACE_MS - 1_000)
    h.controller.hidden()
    h.advance(1_000)
    expect(h.relocks).toBe(1)
  })
})
