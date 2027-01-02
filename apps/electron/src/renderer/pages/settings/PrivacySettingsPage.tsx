import { useTranslation } from 'react-i18next'
import { SettingsPage, SettingsSection, SettingsCard, SettingsRow } from '@/components/settings'
import { useAppShellContext } from '@/context/AppShellContext'
import { useAtomValue, useSetAtom } from 'jotai'
import { privateEnabledWorkspacesAtom, privatePinPromptAtom, privateUnlockedWorkspacesAtom } from '@/atoms/private-sessions'
import { Button } from '@/components/ui/button'
import type { DetailsPageMeta } from '@/lib/navigation-registry'
import { ProviderRow } from './PrivacyProviderRow'
import { usePrivacyPolicy } from './usePrivacyPolicy'
import { useTransportConnectionState } from '@/hooks/useTransportConnectionState'
import { isWebUI, isWindows } from '@/lib/platform'
import { mayUseLegacyPrivateFallback } from '@/lib/private-policy-actions'
import { PrivacyDefaultControls, StrictProviderEmptyState } from './PrivacyDefaultControls'

export const meta: DetailsPageMeta = { navigator: 'settings', slug: 'privacy' }

/** Privacy controls apply to the active workspace; the Private PIN remains in Workspace settings. */
export default function PrivacySettingsPage() {
  const { t } = useTranslation()
  const { activeWorkspaceId } = useAppShellContext()
  const unlockedWorkspaces = useAtomValue(privateUnlockedWorkspacesAtom)
  const enabledWorkspaces = useAtomValue(privateEnabledWorkspacesAtom)
  const setPinPrompt = useSetAtom(privatePinPromptAtom)
  const unlocked = !!activeWorkspaceId && unlockedWorkspaces.has(activeWorkspaceId)
  const { policy, loading, busy, error, setDefault, acknowledge, acknowledgeDirect } = usePrivacyPolicy(activeWorkspaceId, unlocked)
  const transport = useTransportConnectionState()
  const directOffers = !isWebUI && isWindows && transport?.mode === 'local' ? policy?.windowsDirect?.filter(row => row.availability === 'limited' && row.acknowledged !== undefined) ?? [] : []
  return (
    <SettingsPage title={t('settings.privacy.title')} description={t('settings.privacy.description')}>
      <SettingsSection title={t('settings.privacy.policyTitle')}>
        <SettingsCard>
          {loading && <SettingsRow label={t('common.checking')} />}
          {error && <SettingsRow label={t('settings.privacy.unavailable')} description={t('settings.privacy.unavailableDescription')} />}
          {mayUseLegacyPrivateFallback(policy) && <SettingsRow label={t('settings.privacy.legacyFallback')} description={t('settings.privacy.legacyFallbackDescription')} />}
          {policy && !policy.admissionAvailable && policy.legacyPrivateFallbackAvailable === undefined && <SettingsRow label={t('settings.privacy.legacyUnknown')} description={t('settings.privacy.legacyUnknownDescription')} />}
          {policy && !policy.admissionAvailable && <SettingsRow label={t('settings.privacy.admissionUnavailable')} description={t('settings.privacy.admissionUnavailableDescription')} />}
          {policy && <PrivacyDefaultControls policy={policy} busy={busy} setDefault={mode => void setDefault(mode)} />}
        </SettingsCard>
      </SettingsSection>
      {policy && <SettingsSection title={t('settings.privacy.providersTitle')}>
        <SettingsCard>
          {policy.admissionAvailable && !unlocked && <SettingsRow label={t(activeWorkspaceId && enabledWorkspaces.has(activeWorkspaceId) ? 'settings.privacy.unlockForConsent' : 'settings.privacy.enableForConsent')} action={activeWorkspaceId && enabledWorkspaces.has(activeWorkspaceId) ? <Button variant="secondary" onClick={() => setPinPrompt({ workspaceId: activeWorkspaceId })}>{t('settings.privacy.unlockPrivate')}</Button> : undefined} />}
          <StrictProviderEmptyState policy={policy} />
          {policy.providers.length === 0 && <SettingsRow label={t('settings.privacy.noProviders')} />}
          {policy.providers.map(provider => <ProviderRow key={provider.connectionSlug} provider={provider} busy={busy} locked={!unlocked} admissionAvailable={policy.admissionAvailable} acknowledge={() => void acknowledge(provider.connectionSlug)} />)}
        </SettingsCard>
      </SettingsSection>}
      {directOffers.length > 0 && <SettingsSection title={t('windowsDirectChat.privateTitle')}>
        <SettingsCard>{!unlocked && <SettingsRow label={t(activeWorkspaceId && enabledWorkspaces.has(activeWorkspaceId) ? 'settings.privacy.unlockForConsent' : 'settings.privacy.enableForConsent')} action={activeWorkspaceId && enabledWorkspaces.has(activeWorkspaceId) ? <Button variant="secondary" onClick={() => setPinPrompt({ workspaceId: activeWorkspaceId })}>{t('settings.privacy.unlockPrivate')}</Button> : undefined} />}{directOffers.map((row, index) => <div key={JSON.stringify([row.provider, row.connectionSlug, row.model])} className="space-y-2 px-4 py-3">
          <p className="font-medium break-words">{row.provider} · {row.connectionSlug} · {row.model}</p>
          <p id={`direct-standard-disclosure-${index}`} className="text-label text-secondary">{t('windowsDirectChat.standardDisclosure')} {t('settings.privacy.consentDescription')} {t('settings.privacy.modelScope')} {t('settings.privacy.consentExpiry')}</p>
          {row.acknowledged ? <p className="text-label">{t('settings.privacy.acknowledged')}</p> : <button type="button" aria-describedby={`direct-standard-disclosure-${index}`} aria-label={`${t('settings.privacy.acknowledge')} — ${row.provider} · ${row.connectionSlug} · ${row.model}`} className="rounded border px-3 py-2 disabled:opacity-50" disabled={!unlocked || busy || !row.policyVersion || !row.acknowledgementToken} onClick={() => void acknowledgeDirect(row)}>{t('settings.privacy.acknowledge')}</button>}
        </div>)}</SettingsCard>
      </SettingsSection>}
      <SettingsSection title={t('settings.privacy.storageTitle')}>
        <SettingsCard>
          <SettingsRow label={t('settings.privacy.storageLabel')} description={t('settings.privacy.storageDescription')} />
          <SettingsRow label={t('settings.privacy.accessLabel')} description={t('settings.privacy.accessDescription')} />
          <SettingsRow label={t('settings.privacy.providerLabel')} description={t('settings.privacy.providerDescription')} />
          <SettingsRow label={t('settings.privacy.providerAccessLabel')} description={t('settings.privacy.providerAccessDescription')} />
        </SettingsCard>
      </SettingsSection>
    </SettingsPage>
  )
}
