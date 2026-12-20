import * as React from 'react'
import { useAtomValue } from 'jotai'
import { useTranslation } from 'react-i18next'
import { privateUnlockedWorkspacesAtom } from '@/atoms/private-sessions'
import { SettingsSection, SettingsCard, SettingsRow } from '@/components/settings'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { navigate, routes } from '@/lib/navigate'
import { RecoveryDialog } from './RecoveryDialog'

export function RecoveryList({ workspaceId }: { workspaceId: string }) {
  const unlocked = useAtomValue(privateUnlockedWorkspacesAtom).has(workspaceId)
  return <RecoveryListForContext key={`${workspaceId}:${unlocked}`} />
}

function RecoveryListForContext() {
  const { t, i18n } = useTranslation()
  const [open, setOpen] = React.useState(false)
  const [source, setSource] = React.useState<string>()
  const [rows, setRows] = React.useState<{ id: string }[]>()
  const [error, setError] = React.useState(false)
  const [attempt, setAttempt] = React.useState(0)
  React.useEffect(() => {
    if (!open) return
    let active = true
    setRows(undefined)
    setError(false)
    Promise.resolve().then(() => window.electronAPI.listSdkRecovery()).then(result => { if (active) setRows(result) }).catch(() => { if (active) setError(true) })
    return () => { active = false }
  }, [open, attempt])
  return <>
    <SettingsSection title={t('sdkRecovery.section')}><SettingsCard><SettingsRow
      label={t('sdkRecovery.label')} description={t('sdkRecovery.description')}
      action={<Button variant="secondary" onClick={() => setOpen(true)}>{t('sdkRecovery.open')}</Button>}
    /></SettingsCard></SettingsSection>
    {open && !source && <Dialog open onOpenChange={setOpen}><DialogContent aria-describedby={undefined}>
      <DialogHeader><DialogTitle>{t('sdkRecovery.title')}</DialogTitle></DialogHeader>
      {error ? <div role="alert">{t('sdkRecovery.listError')} <Button variant="secondary" onClick={() => setAttempt(x => x + 1)}>{t('projectSpace.recovery.retry')}</Button></div>
        : !rows ? <p aria-live="polite">{t('projectSpace.recovery.loading')}</p>
        : rows.length === 0 ? <p>{t('sdkRecovery.empty')}</p>
        : <ul className="space-y-2">{rows.map(row => <li key={row.id} className="flex items-center justify-between gap-3"><span className="break-all">{row.id}</span><Button variant="secondary" onClick={() => setSource(row.id)}>{t('projectSpace.recovery.recover')}</Button></li>)}</ul>}
    </DialogContent></Dialog>}
    {open && source && <RecoveryDialog sourceId={source} onClose={() => setSource(undefined)} onRecovered={id => { setOpen(false); setSource(undefined); navigate(routes.view.allSessions(id)) }} copy={{
      title: t('sdkRecovery.recoverTitle'), loading: t('projectSpace.recovery.loading'),
      preview: (count, lastActivity) => t('sdkRecovery.preview', { count, date: lastActivity ? new Date(lastActivity).toLocaleString(i18n.resolvedLanguage) : t('projectSpace.recovery.unknownDate') }),
      incompleteTail: t('projectSpace.recovery.incompleteTail'), explanation: t('projectSpace.recovery.explanation'),
      recover: t('projectSpace.recovery.recover'), retry: t('projectSpace.recovery.retry'), cancel: t('projectSpace.recovery.cancel'), error: t('projectSpace.recovery.error'), unsupportedLineage: t('projectSpace.recovery.unsupportedLineage'), success: t('sdkRecovery.banner'),
      adoptionTitle: t('projectSpace.recovery.adoptionTitle'), adoptionDescription: t('projectSpace.recovery.adoptionDescription'), adopt: t('projectSpace.recovery.adopt'), decline: t('projectSpace.recovery.decline'), adoptionError: t('projectSpace.recovery.adoptionError'),
    }} />}
  </>
}
