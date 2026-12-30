import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { SettingsCard, SettingsRow, SettingsSection } from '@/components/settings'

export interface LinkPermission {
  serverKey: string
  serverLabel: string | null
  scheme: string
}

export interface LinkPermissionsApi {
  listAllowedLinkSchemes(): Promise<LinkPermission[]>
  revokeAllowedLinkScheme(serverKey: string, scheme: string): Promise<LinkPermission[]>
  clearAllowedLinkSchemes(): Promise<LinkPermission[]>
}

export function hasLinkPermissionsApi(api: Partial<LinkPermissionsApi> | undefined): api is LinkPermissionsApi {
  return typeof api?.listAllowedLinkSchemes === 'function'
    && typeof api.revokeAllowedLinkScheme === 'function'
    && typeof api.clearAllowedLinkSchemes === 'function'
}

export function LinkPermissionRows({ entries, busy, error, onRemove, onRemoveAll, onRetry }: {
  entries: LinkPermission[] | null
  busy: boolean
  error: boolean
  onRemove: (entry: LinkPermission) => void
  onRemoveAll: () => void
  onRetry: () => void
}) {
  const { t } = useTranslation()
  return (
    <SettingsCard>
      {entries === null && !error && <SettingsRow label={<span role="status">{t('common.loading')}</span>} />}
      {entries?.length === 0 && <SettingsRow label={t('settings.linkPermissions.empty')} />}
      {entries?.map(entry => {
        const server = entry.serverLabel ?? t('settings.linkPermissions.localServer')
        return (
          <SettingsRow key={JSON.stringify([entry.serverKey, entry.scheme])} label={<bdi>{entry.scheme}:</bdi>} description={<bdi>{server}</bdi>}>
            <Button variant="outline" size="sm" disabled={busy} aria-label={t('settings.linkPermissions.removeLabel', { scheme: entry.scheme, server })} onClick={() => onRemove(entry)}>
              {t('common.remove')}
            </Button>
          </SettingsRow>
        )
      })}
      {entries && entries.length > 0 && (
        <SettingsRow label={t('settings.linkPermissions.removeAllDesc')}>
          <Button variant="outline" size="sm" disabled={busy} onClick={onRemoveAll}>
            {t('settings.linkPermissions.removeAll')}
          </Button>
        </SettingsRow>
      )}
      {error && (
        <SettingsRow label={<span role="alert" className="text-destructive">{t('settings.linkPermissions.error')}</span>}>
          <Button variant="outline" size="sm" disabled={busy} onClick={onRetry}>{t('common.retry')}</Button>
        </SettingsRow>
      )}
    </SettingsCard>
  )
}

export function LinkPermissionsSettingsSection() {
  const { t } = useTranslation()
  const api = window.electronAPI as typeof window.electronAPI & Partial<LinkPermissionsApi>
  const available = hasLinkPermissionsApi(api)
  const [entries, setEntries] = useState<LinkPermission[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const inFlight = useRef(false)
  const mounted = useRef(false)

  const run = useCallback(async (operation: () => Promise<LinkPermission[]>) => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setError(false)
    try {
      const result = await operation()
      if (mounted.current) setEntries(result)
    } catch {
      if (mounted.current) setError(true)
    } finally {
      inFlight.current = false
      if (mounted.current) setBusy(false)
    }
  }, [])

  useEffect(() => {
    mounted.current = true
    if (available) void run(() => api.listAllowedLinkSchemes())
    return () => { mounted.current = false }
  }, [api, available, run])

  if (!available) return null

  return (
    <SettingsSection title={t('settings.linkPermissions.title')} description={t('settings.linkPermissions.description')}>
      <LinkPermissionRows entries={entries} busy={busy} error={error}
        onRemove={entry => void run(() => api.revokeAllowedLinkScheme(entry.serverKey, entry.scheme))}
        onRemoveAll={() => void run(() => api.clearAllowedLinkSchemes())}
        onRetry={() => void run(() => api.listAllowedLinkSchemes())} />
    </SettingsSection>
  )
}
