/**
 * Turns a failed Private PIN result into the message the dialog shows. The server sends a `code`
 * (and `attemptsLeft` / `retryAfterMs`); the client translates it. A result without a code (an
 * older server) shows the server's own `error` text as it is.
 */

import type { PrivatePinErrorCode } from '@craft-agent/shared/protocol'

export type PinFailure = {
  error: string
  code?: PrivatePinErrorCode | string
  attemptsLeft?: number
  retryAfterMs?: number
}

export type Translate = (key: string, options?: Record<string, unknown>) => string

/** "0:30", "14:59", "1:05:00": a language-neutral countdown. */
export function formatLockoutTime(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const ss = String(s).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

/** Milliseconds of lockout left at `now`, given when the failure arrived. 0 once it is over. */
export function lockoutRemainingMs(failure: Pick<PinFailure, 'retryAfterMs'>, receivedAt: number, now: number): number {
  if (!failure.retryAfterMs || failure.retryAfterMs <= 0) return 0
  return Math.max(0, receivedAt + failure.retryAfterMs - now)
}

/**
 * A `locked_out` answer shorter than this is the server asking to retry while it is busy hashing
 * PINs, not a real lockout (those start at 30 s). It gets a plain "server is busy" message.
 */
export const PRIVATE_PIN_REAL_LOCKOUT_MIN_MS = 30_000

export function isServerBusy(failure: PinFailure): boolean {
  return failure.code === 'locked_out' && typeof failure.retryAfterMs === 'number' && failure.retryAfterMs < PRIVATE_PIN_REAL_LOCKOUT_MIN_MS
}

/** True when this failure starts or continues a lockout, so the dialog shows a live countdown. */
export function isLockout(failure: PinFailure): boolean {
  return failure.code === 'locked_out' || (failure.code === undefined && !!failure.retryAfterMs)
}

/**
 * The message for a failure. `remainingMs` is the live lockout time; omit it to use the server's
 * `retryAfterMs` as it arrived.
 */
export function pinErrorMessage(failure: PinFailure, t: Translate, remainingMs?: number): string {
  switch (failure.code) {
    case 'invalid_format': return t('private.pin.error.invalidFormat')
    case 'already_enabled': return t('private.pin.error.alreadyEnabled')
    case 'not_enabled': return t('private.pin.error.notEnabled')
    case 'wrong_pin':
      return typeof failure.attemptsLeft === 'number' && failure.attemptsLeft >= 0
        ? t('private.pin.error.wrongPinAttempts', { count: failure.attemptsLeft })
        : t('private.pin.error.wrongPin')
    case 'locked_out':
      if (isServerBusy(failure)) return t('private.pin.error.serverBusy')
      return t('private.pin.error.lockedOut', { time: formatLockoutTime(remainingMs ?? failure.retryAfterMs ?? 0) })
    default:
      // No code (older server) or one this client doesn't know: show the server's text
      return failure.retryAfterMs
        ? `${failure.error} (${Math.ceil((remainingMs ?? failure.retryAfterMs) / 1000)}s)`
        : failure.error
  }
}
