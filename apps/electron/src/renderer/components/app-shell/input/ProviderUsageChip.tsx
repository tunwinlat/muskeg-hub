import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Gauge } from 'lucide-react'
import type { ProviderUsage, ProviderUsageWindow } from '@craft-agent/shared/agent/provider-usage'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { createEpochGuard, formatClock, formatResetsIn, usageChipVisible, usageWindowLabelKey, usagePushConcerns, visibleUsage } from './provider-usage-format'

/** Re-render this often so "resets in" and expired windows stay right (no server call). */
const CLOCK_TICK_MS = 60_000
/** Coalesce a burst of push events into one refetch. */
const PUSH_DEBOUNCE_MS = 500

function tone(usage: ProviderUsage, top: ProviderUsageWindow): string {
  if (usage.limited || top.usedPercent >= 90) return 'bg-destructive-tint text-destructive'
  if (top.usedPercent >= 75 || usage.overage?.inUse) return 'bg-fill-hover text-warning'
  return 'bg-fill-hover text-secondary'
}

function barTone(percent: number): string {
  if (percent >= 90) return 'bg-destructive'
  if (percent >= 75) return 'bg-warning'
  return 'bg-accent'
}

/**
 * Load the session provider's plan usage. The server pushes a change event when the provider
 * reports new usage, so there is no polling: fetch on mount, when a turn ends, on a push event,
 * and (with `allowSpawn`) when the popover opens. Push events missed while disconnected are not
 * replayed, so a reconnect refetches too; a connection switch starts over (the old provider's
 * windows must not linger).
 */
export function useProviderUsage(sessionId: string | undefined, isProcessing: boolean, connectionSlug?: string) {
  const [usage, setUsage] = React.useState<ProviderUsage | null>(null)
  const [loading, setLoading] = React.useState(false)
  // A reply for the session/connection the chip has since left must not overwrite the new one.
  const guard = React.useRef(createEpochGuard()).current
  const refresh = React.useCallback(async (allowSpawn = false) => {
    if (!sessionId || typeof window.electronAPI?.getProviderUsage !== 'function') return
    const stillCurrent = guard.capture()
    if (allowSpawn) setLoading(true)
    try {
      const next = await window.electronAPI.getProviderUsage(sessionId, allowSpawn ? { allowSpawn: true } : undefined)
      if (stillCurrent()) setUsage(next)
    } catch {
      // Usage is informational; keep the last value.
    } finally {
      if (allowSpawn && stillCurrent()) setLoading(false)
    }
  }, [sessionId, guard])

  React.useEffect(() => {
    guard.bump()
    setUsage(null)
    setLoading(false)
    void refresh()
    return () => guard.bump()
  }, [refresh, connectionSlug, guard])

  React.useEffect(() => {
    if (typeof window.electronAPI?.onProviderUsageChanged !== 'function') return
    let timer: ReturnType<typeof setTimeout> | undefined
    const off = window.electronAPI.onProviderUsageChanged((eventSlug) => {
      if (!usagePushConcerns(eventSlug, connectionSlug)) return
      clearTimeout(timer)
      timer = setTimeout(() => { void refresh() }, PUSH_DEBOUNCE_MS)
    })
    return () => { clearTimeout(timer); off?.() }
  }, [refresh, connectionSlug])

  React.useEffect(() => {
    if (typeof window.electronAPI?.onReconnected !== 'function') return
    return window.electronAPI.onReconnected(() => { void refresh() })
  }, [refresh])

  // A finished turn is when usage moves (the server answers from its cache; no provider call).
  const wasProcessing = React.useRef(isProcessing)
  React.useEffect(() => {
    if (wasProcessing.current && !isProcessing) void refresh()
    wasProcessing.current = isProcessing
  }, [isProcessing, refresh])

  return { usage, loading, refresh }
}

function useClock(): number {
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS)
    return () => clearInterval(timer)
  }, [])
  return now
}

interface ProviderUsageChipProps {
  sessionId?: string
  isProcessing?: boolean
  /** The session's LLM connection slug (undefined: the default connection). */
  connectionSlug?: string
  /** Icon + percent only (narrow composer). */
  compact?: boolean
}

/**
 * Plan usage of the session's provider (Claude 5-hour/weekly, Codex windows), shown left of the
 * permission mode. Shows the most-used window; tap for every window, its reset time and when the
 * data was last updated.
 */
export function ProviderUsageChip({ sessionId, isProcessing = false, connectionSlug, compact = false }: ProviderUsageChipProps) {
  const { t, i18n } = useTranslation()
  const { usage: reported, loading, refresh } = useProviderUsage(sessionId, isProcessing, connectionSlug)
  const [open, setOpen] = React.useState(false)
  const now = useClock()
  const usage = visibleUsage(reported, now)
  // Nothing current left (and no overage state) hides a Claude chip; Codex keeps it so the popover can load.
  if (!usageChipVisible(usage)) return null

  const locale = i18n.resolvedLanguage
  const labelOf = (window: ProviderUsageWindow) => {
    const { key, values } = usageWindowLabelKey(window)
    return t(key, values)
  }
  const providerName = usage.providerName
  const top = usage.windows.length > 0
    ? usage.windows.reduce((a, b) => (b.usedPercent > a.usedPercent ? b : a))
    : undefined
  const percentOf = (window: ProviderUsageWindow) => Math.round(window.usedPercent)

  return (
    <Popover open={open} onOpenChange={(next) => { setOpen(next); if (next) void refresh(true) }}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={t('chat.usage.aria', {
            provider: providerName,
            windows: usage.windows.map(w => `${labelOf(w)} ${percentOf(w)}%`).join(', '),
          })}
          className={cn(
            'input-toolbar-btn motion-press state-overlay inline-flex h-control shrink-0 items-center gap-1 rounded-full px-2',
            'text-label font-medium tabular-nums select-none',
            top ? tone(usage, top) : usage.overage?.inUse ? 'bg-fill-hover text-warning' : 'bg-fill-hover text-secondary',
          )}
        >
          <Gauge className="size-3.5 shrink-0" />
          {top && <span className={cn(compact ? 'hidden' : '@max-[28rem]/panel:hidden')}>{`${labelOf(top)} ${percentOf(top)}%`}</span>}
          {top && compact && <span>{percentOf(top)}%</span>}
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-64 p-3" align="end" side="top">
        <div className="mb-2 flex items-baseline justify-between gap-2">
          <span className="text-copy font-medium">{t('chat.usage.title', { provider: providerName })}</span>
          {usage.plan && <span className="text-label text-tertiary capitalize">{usage.plan}</span>}
        </div>
        {usage.windows.length === 0 && !usage.overage && (
          <p className="text-label text-tertiary">{loading ? t('chat.usage.loading') : t('chat.usage.unavailable')}</p>
        )}
        <div className="flex flex-col gap-2.5">
          {usage.windows.map(window => (
            <div key={window.id} className="flex flex-col gap-1">
              <div className="flex items-baseline justify-between gap-2 text-label">
                <span className="font-medium">{labelOf(window)}</span>
                <span className="tabular-nums text-secondary">{t('chat.usage.used', { percent: percentOf(window) })}</span>
              </div>
              <div className="h-1.5 overflow-hidden rounded-full bg-fill-hover">
                <div className={cn('h-full rounded-full', barTone(window.usedPercent))} style={{ width: `${Math.min(100, Math.max(2, window.usedPercent))}%` }} />
              </div>
              {window.resetsAt !== undefined && (
                <span className="text-label text-tertiary">
                  {t('chat.usage.resets', { when: formatResetsIn(window.resetsAt, now, locale) })}
                </span>
              )}
            </div>
          ))}
        </div>
        {usage.overage?.inUse && <p className="mt-2 text-label text-warning">{t('chat.usage.overageInUse')}</p>}
        {!usage.overage?.inUse && usage.overage?.status === 'allowed_warning' && (
          <p className="mt-2 text-label text-warning">{t('chat.usage.overageNearLimit')}</p>
        )}
        {usage.limited && <p className="mt-2 text-label text-destructive">{t('chat.usage.limitReached')}</p>}
        {usage.updatedAt > 0 && (
          <p className="mt-2 text-label text-tertiary">{t('chat.usage.asOf', { time: formatClock(usage.updatedAt, locale) })}</p>
        )}
      </PopoverContent>
    </Popover>
  )
}
