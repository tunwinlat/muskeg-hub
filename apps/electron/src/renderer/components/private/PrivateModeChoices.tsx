import { useTranslation } from 'react-i18next'
import type { WorkspacePrivacyPolicy } from '../../../shared/privacy-policy'

export type PrivateModeChoice = 'default' | 'standard' | 'strict'

/** Only render new-mode actions when the current host explicitly admits them. */
export function PrivateModeChoices({ policy, disabled, onChoose }: { policy?: WorkspacePrivacyPolicy; disabled?: boolean; onChoose: (mode: PrivateModeChoice) => void }) {
  const { t } = useTranslation()
  if (!policy?.admissionAvailable) return null
  return <div className="flex flex-wrap gap-2">
    {(['default', 'standard', 'strict'] as const).map(mode => <button key={mode} type="button" className="rounded border px-3 py-2 disabled:opacity-50" disabled={disabled || ((mode === 'strict' || (mode === 'default' && policy.defaultPrivateMode === 'strict')) && !policy.strictAvailable)} onClick={() => onChoose(mode)}>
      {t(mode === 'default' ? 'settings.privacy.useDefault' : `settings.privacy.${mode}`)}
    </button>)}
  </div>
}
