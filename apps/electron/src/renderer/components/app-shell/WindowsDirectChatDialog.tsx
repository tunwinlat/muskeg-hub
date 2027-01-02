import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { WindowsDirectCapability } from '../../../shared/privacy-policy'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'

export function WindowsDirectChatDialog({ rows, mode = 'public', busy, close, create }: {
  rows: WindowsDirectCapability[]
  mode?: 'public' | 'standard'
  busy: boolean
  close: () => void
  create: (row: WindowsDirectCapability) => void
}) {
  const { t } = useTranslation()
  const [selected, setSelected] = useState('')
  const key = (row: WindowsDirectCapability) => JSON.stringify([row.connectionSlug, row.provider, row.model])
  const eligible = (row: WindowsDirectCapability) => row.availability === 'limited' && (mode === 'public' ? row.canCreatePublic : row.provider === 'muse' && row.acknowledged === true && row.canCreateStandard)
  const row = rows.find(item => key(item) === selected)
  return <Dialog open onOpenChange={open => { if (!open && !busy) close() }}>
    <DialogContent>
      <DialogHeader><DialogTitle>{t(mode === 'standard' ? 'windowsDirectChat.privateTitle' : 'windowsDirectChat.title')}</DialogTitle><DialogDescription>{t(mode === 'standard' ? 'windowsDirectChat.privateDescription' : 'windowsDirectChat.description')}</DialogDescription></DialogHeader>
      <label className="grid gap-2 text-sm">{t('windowsDirectChat.provider')}
        <select className="rounded border bg-background p-2" value={selected} disabled={busy} onChange={event => setSelected(event.target.value)}>
          <option value="">{t('windowsDirectChat.select')}</option>
          {rows.map(item => <option key={key(item)} value={key(item)} disabled={!eligible(item)}>{item.provider} · {item.connectionSlug} · {item.model}{!eligible(item) ? ` (${t('windowsDirectChat.unavailable')})` : ''}</option>)}
        </select>
      </label>
      <ul className="space-y-1 text-sm text-muted-foreground" aria-live="polite">
        {rows.map(item => <li key={key(item)} className="break-words">{item.provider} · {item.connectionSlug} · {item.model}: {eligible(item) ? t('settings.privacy.status.limited') : t('windowsDirectChat.unavailable')}{item.reason ? ` — ${item.reason}` : ''}</li>)}
      </ul>
      <p className="text-sm">{t('windowsDirectChat.warning')}</p>
      <p className="text-sm">{t('windowsDirectChat.permissions')}</p>
      <details className="text-sm"><summary className="cursor-pointer" title={`${t('settings.privacy.historyRisk')} ${t('settings.privacy.outsideRisk')}`}>{t('windowsDirectChat.details')}</summary><p>{t('settings.privacy.historyRisk')} {t('settings.privacy.outsideRisk')}</p></details>
      <DialogFooter><Button variant="ghost" disabled={busy} onClick={close}>{t('common.cancel')}</Button><Button disabled={busy || !row || !eligible(row)} onClick={() => { if (row) create(row) }}>{t('windowsDirectChat.create')}</Button></DialogFooter>
    </DialogContent>
  </Dialog>
}
