import { describe, it, expect } from 'bun:test'
import { createInstance } from 'i18next'
import en from '../../../../../../packages/shared/src/i18n/locales/en.json'
import pl from '../../../../../../packages/shared/src/i18n/locales/pl.json'
import { formatLockoutTime, isLockout, isServerBusy, lockoutRemainingMs, pinErrorMessage, type Translate } from '../private-pin-errors'

async function translator(lng: 'en' | 'pl'): Promise<Translate> {
  const i18n = createInstance()
  await i18n.init({
    lng,
    resources: { en: { translation: en }, pl: { translation: pl } },
    interpolation: { escapeValue: false },
  })
  return (key, options) => i18n.t(key, options) as string
}

describe('pinErrorMessage', () => {
  it('translates each server code', async () => {
    const t = await translator('en')
    expect(pinErrorMessage({ error: 'x', code: 'invalid_format' }, t)).toBe('The PIN must be exactly 6 digits.')
    expect(pinErrorMessage({ error: 'x', code: 'already_enabled' }, t)).toBe('Private sessions are already on.')
    expect(pinErrorMessage({ error: 'x', code: 'not_enabled' }, t)).toBe('Private sessions are not turned on.')
  })

  it('wrong_pin uses attemptsLeft with plurals', async () => {
    const t = await translator('en')
    expect(pinErrorMessage({ error: 'x', code: 'wrong_pin', attemptsLeft: 1 }, t)).toBe('Wrong PIN. 1 attempt left.')
    expect(pinErrorMessage({ error: 'x', code: 'wrong_pin', attemptsLeft: 4 }, t)).toBe('Wrong PIN. 4 attempts left.')
    expect(pinErrorMessage({ error: 'x', code: 'wrong_pin' }, t)).toBe('Wrong PIN.')
    const pt = await translator('pl')
    expect(pinErrorMessage({ error: 'x', code: 'wrong_pin', attemptsLeft: 3 }, pt)).toContain('3 próby')
  })

  it('locked_out shows the live remaining time, not the original one', async () => {
    const t = await translator('en')
    const failure = { error: 'x', code: 'locked_out' as const, retryAfterMs: 30_000 }
    expect(pinErrorMessage(failure, t)).toBe('Too many attempts. Try again in 0:30.')
    expect(pinErrorMessage(failure, t, 12_100)).toBe('Too many attempts. Try again in 0:13.')
  })

  it('a short locked_out (server busy hashing, 3 s) is not shown as a lockout countdown', async () => {
    const t = await translator('en')
    const busy = { error: 'x', code: 'locked_out' as const, retryAfterMs: 3000 }
    expect(isServerBusy(busy)).toBe(true)
    expect(pinErrorMessage(busy, t)).toBe('The server is busy. Try again in a moment.')
    // The message stays the same while the short wait counts down
    expect(pinErrorMessage(busy, t, 1000)).toBe('The server is busy. Try again in a moment.')
    // A real lockout starts at 30 s
    const real = { error: 'x', code: 'locked_out' as const, retryAfterMs: 30_000 }
    expect(isServerBusy(real)).toBe(false)
    expect(pinErrorMessage(real, t)).toBe('Too many attempts. Try again in 0:30.')
    expect(isServerBusy({ error: 'x', code: 'locked_out' })).toBe(false)
    expect(isServerBusy({ error: 'x', retryAfterMs: 3000 })).toBe(false)
  })

  it('without a code (older server) shows the server text as it is', async () => {
    const t = await translator('en')
    expect(pinErrorMessage({ error: 'Incorrect PIN' }, t)).toBe('Incorrect PIN')
    expect(pinErrorMessage({ error: 'Too many attempts', retryAfterMs: 30_000 }, t)).toBe('Too many attempts (30s)')
  })

  it('an unknown code falls back to the server text', async () => {
    const t = await translator('en')
    expect(pinErrorMessage({ error: 'Something new', code: 'future_code' }, t)).toBe('Something new')
  })
})

describe('lockout helpers', () => {
  it('formats m:ss and h:mm:ss, rounding up', () => {
    expect(formatLockoutTime(0)).toBe('0:00')
    expect(formatLockoutTime(1)).toBe('0:01')
    expect(formatLockoutTime(59_000)).toBe('0:59')
    expect(formatLockoutTime(15 * 60_000)).toBe('15:00')
    expect(formatLockoutTime(3_600_000)).toBe('1:00:00')
    expect(formatLockoutTime(-5)).toBe('0:00')
  })

  it('counts down from when the failure arrived and stops at 0', () => {
    const failure = { retryAfterMs: 10_000 }
    expect(lockoutRemainingMs(failure, 1_000, 1_000)).toBe(10_000)
    expect(lockoutRemainingMs(failure, 1_000, 4_000)).toBe(7_000)
    expect(lockoutRemainingMs(failure, 1_000, 99_000)).toBe(0)
    expect(lockoutRemainingMs({}, 1_000, 1_000)).toBe(0)
  })

  it('recognises a lockout by code, or by retryAfterMs when there is no code', () => {
    expect(isLockout({ error: 'x', code: 'locked_out' })).toBe(true)
    expect(isLockout({ error: 'x', retryAfterMs: 5 })).toBe(true)
    expect(isLockout({ error: 'x', code: 'wrong_pin', attemptsLeft: 2 })).toBe(false)
    expect(isLockout({ error: 'x' })).toBe(false)
  })
})
