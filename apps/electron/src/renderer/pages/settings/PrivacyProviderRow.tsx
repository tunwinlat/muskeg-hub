import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle } from 'lucide-react'
import type { PrivacyProvider } from '../../../shared/privacy-policy'

export function ProviderRow({ provider, busy, locked = false, admissionAvailable, acknowledge }: { provider: PrivacyProvider; busy: boolean; locked?: boolean; admissionAvailable: boolean; acknowledge: () => void }) {
  const { t } = useTranslation()
  const [pinned, setPinned] = useState(false)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const open = pinned || hovered || focused
  const id = `privacy-warning-${encodeURIComponent(provider.connectionSlug)}`
  return (
    <div className="px-4 py-3 space-y-2">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="font-medium">{provider.name}</span>
        {provider.model && <span className="text-secondary">{t('settings.privacy.modelLabel', { model: provider.model })}</span>}
        <span className="text-secondary">{t(`settings.privacy.status.${provider.availability}`)}</span>
        {provider.availability === 'limited' && (
          <span className="relative inline-flex" onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}>
            <button type="button" aria-label={t('settings.privacy.warningLabel', { name: provider.name })} aria-describedby={id} aria-expanded={open} onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} onClick={() => setPinned(value => !value)} onKeyDown={event => { if (event.key === 'Escape') { setPinned(false); setHovered(false); setFocused(false) } }} className="rounded p-1 focus-visible:outline focus-visible:outline-2">
              <AlertTriangle className="size-4" aria-hidden="true" />
            </button>
            <span id={id} role="tooltip" className={`absolute right-0 top-full z-20 w-64 rounded-md border bg-background p-3 text-label shadow-lg ${open ? 'block' : 'hidden'}`}>
              {provider.providerHistory ? t('settings.privacy.historyRisk') : t('settings.privacy.historyUnknown')}{' '}
              {provider.outsideWorkspace ? t('settings.privacy.outsideRisk') : t('settings.privacy.outsideUnknown')}
            </span>
          </span>
        )}
      </div>
      {provider.availability === 'limited' && (
        <>
          <p className="text-label text-secondary">{provider.providerHistory ? t('settings.privacy.historyRisk') : t('settings.privacy.historyUnknown')} {provider.outsideWorkspace ? t('settings.privacy.outsideRisk') : t('settings.privacy.outsideUnknown')}</p>
          {admissionAvailable ? <>
            <p className="text-label text-secondary">{t('settings.privacy.consentDescription')}</p>
            <p className="text-label text-secondary">{t('settings.privacy.modelScope')}</p>
            <p className="text-label text-secondary">{t('settings.privacy.consentExpiry')}</p>
            {locked && <p className="text-label text-secondary">{t('settings.privacy.unlockForConsent')}</p>}
            {provider.acknowledged ? <p className="text-label">{t('settings.privacy.acknowledged')}</p> : (
              <button type="button" className="rounded border px-3 py-2 disabled:opacity-50" disabled={busy || locked || !provider.acknowledgementToken} onClick={acknowledge}>
                {t('settings.privacy.acknowledge')}
              </button>
            )}
          </> : <p className="text-label text-secondary">{t('settings.privacy.admissionUnavailable')}</p>}
        </>
      )}
    </div>
  )
}
