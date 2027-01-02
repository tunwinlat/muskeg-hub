import { useTranslation } from 'react-i18next'
import { SettingsRow } from '@/components/settings/SettingsRow'
import type { PrivateMode, WorkspacePrivacyPolicy } from '../../../shared/privacy-policy'

/** Preference is independent of provider readiness; admission is checked at use time. */
export function PrivacyDefaultControls({ policy, busy, setDefault }: { policy: WorkspacePrivacyPolicy; busy: boolean; setDefault: (mode: PrivateMode) => void }) {
  const { t } = useTranslation()
  return <SettingsRow label={t('settings.privacy.defaultLabel')} description={t('settings.privacy.defaultDescription')} action={
    <select aria-label={t('settings.privacy.defaultLabel')} disabled={busy} value={policy.defaultPrivateMode} onChange={event => setDefault(event.target.value as PrivateMode)} className="max-w-full rounded border bg-background p-2">
      <option value="standard">{t('settings.privacy.standard')}</option>
      <option value="strict">{t('settings.privacy.strict')}</option>
    </select>
  } />
}

export function StrictProviderEmptyState({ policy }: { policy: WorkspacePrivacyPolicy }) {
  const { t } = useTranslation()
  return policy.providers.some(provider => provider.availability === 'verified') ? null : <SettingsRow label={t('settings.privacy.noVerifiedProviders')} description={t('settings.privacy.noVerifiedProvidersDescription')} />
}
