import { expireProviderUsage, type ProviderUsage, type ProviderUsageWindow } from '@craft-agent/shared/agent/provider-usage'

/** i18n key (and interpolation values) for a window's label; resolve with `t()` in the component. */
export function usageWindowLabelKey(window: Pick<ProviderUsageWindow, 'id' | 'windowMins'>): { key: string; values?: { value: number } } {
  const mins = window.windowMins
  if (mins && mins > 0) {
    if (mins === 10080) return { key: 'chat.usage.window.week' }
    if (mins % 10080 === 0) return { key: 'chat.usage.window.weeks', values: { value: mins / 10080 } }
    if (mins % 1440 === 0) return { key: 'chat.usage.window.days', values: { value: mins / 1440 } }
    if (mins % 60 === 0) return { key: 'chat.usage.window.hours', values: { value: mins / 60 } }
    return { key: 'chat.usage.window.minutes', values: { value: mins } }
  }
  return { key: `chat.usage.window.${window.id}` }
}

/**
 * Defensive client-side expiry: windows whose reset time has passed no longer describe the current
 * period (the server drops them too, but a snapshot can sit in the chip while time passes).
 */
export function visibleUsage(usage: ProviderUsage | null, now: number): ProviderUsage | null {
  if (!usage) return null
  const current = expireProviderUsage(usage, now)
  if (current) return current
  // Nothing current left: Codex keeps an empty chip so the popover can load it, Claude hides.
  return usage.provider === 'codex' ? { provider: 'codex', providerName: usage.providerName, windows: [], updatedAt: usage.updatedAt } : null
}

/** Whether the chip has anything to show: windows, overage state, or (Codex) a chip to open and load. */
export function usageChipVisible(usage: ProviderUsage | null): usage is ProviderUsage {
  if (!usage) return false
  return usage.windows.length > 0 || !!usage.overage || usage.provider === 'codex'
}

/**
 * Drops replies that belong to an earlier session or connection: `bump()` when the chip's
 * session/connection changes, `capture()` before a request, and the returned function says whether
 * the reply may still be applied. Replies to the same session/connection stay valid, in any order.
 */
export function createEpochGuard(): { bump(): void; capture(): () => boolean } {
  let epoch = 0
  return { bump: () => { epoch++ }, capture: () => { const at = epoch; return () => at === epoch } }
}

/**
 * Whether a `providerUsageChanged` push (carrying the connection slug) concerns this chip. A chip
 * that does not know its connection (a session on the default one) refetches on any event.
 */
export function usagePushConcerns(eventSlug: unknown, chipConnection: string | undefined): boolean {
  return !chipConnection || typeof eventSlug !== 'string' || eventSlug === chipConnection
}

/** "in 3 hours" / "in 2 days" in the user's language, from the time left until a reset. */
export function formatResetsIn(resetsAt: number, now: number, locale: string | undefined): string {
  const mins = Math.max(1, Math.round((resetsAt - now) / 60_000))
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'always', style: 'long' })
  if (mins < 60) return rtf.format(mins, 'minute')
  const hours = Math.round(mins / 60)
  if (hours < 48) return rtf.format(hours, 'hour')
  return rtf.format(Math.round(hours / 24), 'day')
}

/** Local "HH:MM" in the user's language. */
export function formatClock(timestamp: number, locale: string | undefined): string {
  return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(timestamp)
}
