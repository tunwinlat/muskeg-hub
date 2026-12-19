/**
 * Settings → App → Chromium sandbox (#117), Linux desktop app only.
 *
 * Shows whether this run of the app is sandboxed and why, whether "Always continue without the sandbox"
 * (the choice from the startup dialog, #89) is saved, and a Revoke button that deletes it. The change
 * applies at the next launch: this process's sandbox state is fixed when it starts.
 *
 * Everything comes from two fixed, argument-free calls to main (`getLinuxSandboxStatus`,
 * `revokeLinuxSandboxAlways`). The renderer can't pass a path or save the choice. The section renders
 * nothing on other platforms, in the Web UI, in a dev run, or when main reports it doesn't apply.
 */

import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { SettingsCard, SettingsRow, SettingsSection } from '@/components/settings'
import { isLinux, isWebUI } from '@/lib/platform'
import type { LinuxSandboxStatus, SandboxStatusCode } from '../../../shared/linux-sandbox'
import type { ElectronAPI } from '../../../shared/types'

/** Static keys (not built from the code) so `lint:i18n:coverage` can see each one. */
export const SANDBOX_REASON_KEYS: Record<SandboxStatusCode, string | null> = {
  'not-applicable': null,
  'sandbox-enabled': 'settings.linuxSandbox.reasonSandboxEnabled',
  'env-disabled': 'settings.linuxSandbox.reasonEnvDisabled',
  'always-saved': 'settings.linuxSandbox.reasonAlwaysSaved',
  'flag-allowed-host': 'settings.linuxSandbox.reasonFlagAllowedHost',
  'chose-this-time': 'settings.linuxSandbox.reasonChoseThisTime',
  'chose-always': 'settings.linuxSandbox.reasonChoseAlways',
}

export const ENV_ELECTRON_DISABLE_SANDBOX = 'ELECTRON_DISABLE_SANDBOX'

export type LinuxSandboxApi = Pick<ElectronAPI, 'getLinuxSandboxStatus' | 'revokeLinuxSandboxAlways'>

/** The status, or null when the section should stay hidden (not applicable, or main didn't answer). Never throws. */
export async function loadLinuxSandboxStatus(api: Partial<LinuxSandboxApi>): Promise<LinuxSandboxStatus | null> {
  if (typeof api.getLinuxSandboxStatus !== 'function') return null
  try {
    const status = await api.getLinuxSandboxStatus()
    return status && status.applicable === true ? status : null
  } catch {
    return null
  }
}

export type RevokeOutcome = 'revoked' | 'nothing-saved' | 'failed'

/** Ask main to delete the saved choice. Never throws; anything but a clean answer is 'failed'. */
export async function revokeLinuxSandboxChoice(api: Partial<LinuxSandboxApi>): Promise<RevokeOutcome> {
  if (typeof api.revokeLinuxSandboxAlways !== 'function') return 'failed'
  try {
    const result = await api.revokeLinuxSandboxAlways()
    if (!result || result.ok !== true) return 'failed'
    return result.removed === true ? 'revoked' : 'nothing-saved'
  } catch {
    return 'failed'
  }
}

interface LinuxSandboxRowsProps {
  status: LinuxSandboxStatus
  revoking: boolean
  /** Result of the last Revoke, shown as a note under the rows. */
  outcome: RevokeOutcome | null
  onRevoke: () => void
}

/** The rows, without state, so a test can render them. */
export function LinuxSandboxRows({ status, revoking, outcome, onRevoke }: LinuxSandboxRowsProps) {
  const { t } = useTranslation()
  const reasonKey = SANDBOX_REASON_KEYS[status.code]
  const reason = reasonKey ? t(reasonKey, { envVar: ENV_ELECTRON_DISABLE_SANDBOX }) : undefined

  return (
    <SettingsCard>
      <SettingsRow label={t('settings.linuxSandbox.status')} description={reason}>
        <span
          data-testid="linux-sandbox-status"
          className={status.sandboxed ? 'text-label-sm text-success' : 'text-label-sm text-destructive'}
        >
          {status.sandboxed ? t('settings.linuxSandbox.statusOn') : t('settings.linuxSandbox.statusOff')}
        </span>
      </SettingsRow>
      <SettingsRow label={t('settings.linuxSandbox.always')} description={t('settings.linuxSandbox.alwaysDesc')}>
        <div className="flex items-center gap-2">
          <span data-testid="linux-sandbox-always" className="text-label-sm text-secondary">
            {status.alwaysSaved ? t('settings.linuxSandbox.alwaysSaved') : t('settings.linuxSandbox.alwaysNotSaved')}
          </span>
          {status.alwaysSaved && (
            <Button variant="outline" size="sm" onClick={onRevoke} disabled={revoking}>
              {t('settings.linuxSandbox.revoke')}
            </Button>
          )}
        </div>
      </SettingsRow>
      {outcome && (
        <SettingsRow
          label={
            <span role="status" className={outcome === 'failed' ? 'text-destructive' : undefined}>
              {outcome === 'failed' ? t('settings.linuxSandbox.revokeFailed') : t('settings.linuxSandbox.revoked')}
            </span>
          }
        />
      )}
    </SettingsCard>
  )
}

export function LinuxSandboxSettingsSection() {
  const { t } = useTranslation()
  const [status, setStatus] = useState<LinuxSandboxStatus | null>(null)
  const [revoking, setRevoking] = useState(false)
  const [outcome, setOutcome] = useState<RevokeOutcome | null>(null)
  const visible = isLinux && !isWebUI

  useEffect(() => {
    if (!visible) return
    let cancelled = false
    void loadLinuxSandboxStatus(window.electronAPI).then((next) => {
      if (!cancelled) setStatus(next)
    })
    return () => { cancelled = true }
  }, [visible])

  const onRevoke = useCallback(async () => {
    setRevoking(true)
    try {
      setOutcome(await revokeLinuxSandboxChoice(window.electronAPI))
      // Re-read, so the row shows "Not saved" and the button goes away
      const next = await loadLinuxSandboxStatus(window.electronAPI)
      if (next) setStatus(next)
    } finally {
      setRevoking(false)
    }
  }, [])

  if (!visible || !status) return null

  return (
    <SettingsSection title={t('settings.linuxSandbox.title')} description={t('settings.linuxSandbox.description')}>
      <LinuxSandboxRows status={status} revoking={revoking} outcome={outcome} onRevoke={onRevoke} />
    </SettingsSection>
  )
}
