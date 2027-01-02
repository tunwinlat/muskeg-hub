import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { WindowsDirectProvider } from '@craft-agent/shared/agent/windows-direct-trust'
import { Button } from '@/components/ui/button'
import { SettingsCard, SettingsSection } from '@/components/settings'
import type { WindowsDirectTrustStatus } from '../../../shared/renderer-transport'

const PROVIDERS: Record<WindowsDirectProvider, string> = {
  codex: 'Native Codex', antigravity: 'Antigravity', muse: 'Muse Code',
}

export function WindowsDirectTrustSettings({ attachment, openAccount }: {
  attachment: string
  openAccount(provider: WindowsDirectProvider): void
}) {
  const { t } = useTranslation()
  const [statuses, setStatuses] = useState<WindowsDirectTrustStatus[]>()
  const [working, setWorking] = useState(false)
  const [error, setError] = useState(false)
  const target = useRef<{ attachment: string; busy: boolean } | null>(null)

  useEffect(() => {
    const current = { attachment, busy: false }
    target.current = current
    setStatuses(undefined)
    setWorking(false)
    setError(false)
    void window.electronAPI.windowsDirectTrust?.(attachment, 'list')
      .then(value => { if (target.current === current) setStatuses(value) })
      .catch(() => { if (target.current === current) setError(true) })
    return () => { if (target.current === current) target.current = null }
  }, [attachment])

  const update = async (provider: WindowsDirectProvider, action: 'select' | 'revoke') => {
    const current = target.current
    if (!window.electronAPI.windowsDirectTrust || !current || current.attachment !== attachment || current.busy) return
    current.busy = true
    setWorking(true)
    setError(false)
    try {
      const statuses = await window.electronAPI.windowsDirectTrust(attachment, action, provider)
      if (target.current === current) setStatuses(statuses)
    } catch {
      if (target.current === current) setError(true)
    } finally {
      current.busy = false
      if (target.current === current) setWorking(false)
    }
  }
  const visibleStatuses = target.current?.attachment === attachment ? statuses : undefined

  return (
    <SettingsSection title={t('windowsDirectTrust.title')} description={t('windowsDirectTrust.description')}>
      <SettingsCard>
        {(Object.keys(PROVIDERS) as WindowsDirectProvider[]).map(provider => {
          const executable = visibleStatuses?.find(status => status.provider === provider)?.executable
          return (
            <div key={provider} className="flex flex-wrap items-center justify-between gap-2 border-b border-border/40 px-3.5 py-3 last:border-b-0">
              <div className="min-w-0 space-y-1">
                <div className="text-label font-medium">{PROVIDERS[provider]}</div>
                <div className="break-all text-xs text-muted-foreground" dir="auto">
                  {executable ?? (visibleStatuses ? t('windowsDirectTrust.unapproved') : t('windowsDirectTrust.pending'))}
                </div>
              </div>
              <div className="flex shrink-0 gap-2">
                {executable && (
                  <Button size="sm" variant="secondary" disabled={working} onClick={() => openAccount(provider)}>
                    {t('windowsDirectTrust.setupAccount')}
                  </Button>
                )}
                <Button size="sm" variant="secondary" disabled={working || !visibleStatuses} onClick={() => void update(provider, 'select')}>
                  {executable ? t('windowsDirectTrust.review') : t('windowsDirectTrust.select')}
                </Button>
                {executable && (
                  <Button size="sm" variant="ghost" disabled={working} onClick={() => void update(provider, 'revoke')}>
                    {t('windowsDirectTrust.revoke')}
                  </Button>
                )}
              </div>
            </div>
          )
        })}
        {error && <p role="alert" className="px-3.5 py-2 text-xs text-destructive">{t('windowsDirectTrust.error')}</p>}
      </SettingsCard>
    </SettingsSection>
  )
}
