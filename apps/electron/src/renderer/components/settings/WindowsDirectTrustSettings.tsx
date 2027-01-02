import { useEffect, useState } from 'react'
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

  useEffect(() => {
    let live = true
    void window.electronAPI.windowsDirectTrust?.(attachment, 'list')
      .then(value => { if (live) setStatuses(value) })
      .catch(() => { if (live) setError(true) })
    return () => { live = false }
  }, [attachment])

  const update = async (provider: WindowsDirectProvider, action: 'select' | 'revoke') => {
    if (!window.electronAPI.windowsDirectTrust || working) return
    setWorking(true)
    setError(false)
    try {
      setStatuses(await window.electronAPI.windowsDirectTrust(attachment, action, provider))
    } catch {
      setError(true)
    } finally {
      setWorking(false)
    }
  }

  return (
    <SettingsSection title={t('windowsDirectTrust.title')} description={t('windowsDirectTrust.description')}>
      <SettingsCard>
        {(Object.keys(PROVIDERS) as WindowsDirectProvider[]).map(provider => {
          const executable = statuses?.find(status => status.provider === provider)?.executable
          return (
            <div key={provider} className="flex flex-wrap items-center justify-between gap-2 border-b border-border/40 px-3.5 py-3 last:border-b-0">
              <div className="min-w-0 space-y-1">
                <div className="text-label font-medium">{PROVIDERS[provider]}</div>
                <div className="break-all text-xs text-muted-foreground" dir="auto">
                  {executable ?? (statuses ? t('windowsDirectTrust.unapproved') : t('windowsDirectTrust.pending'))}
                </div>
              </div>
              <div className="flex shrink-0 gap-2">
                {executable && (
                  <Button size="sm" variant="secondary" disabled={working} onClick={() => openAccount(provider)}>
                    {t('windowsDirectTrust.setupAccount')}
                  </Button>
                )}
                <Button size="sm" variant="secondary" disabled={working || !statuses} onClick={() => void update(provider, 'select')}>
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
