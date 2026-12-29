import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'

/** Display data supplied for the current project only; this component does not fetch peer data. */
export interface CoordinationActivityItem {
  id: string
  title: string
  status: string
  recipients: string[]
  budget: string
  deadline: string
  busyReason?: string
  manualEscalation?: string
  canStop: boolean
}

export function CoordinationActivity({ items, stoppingId, onStop }: {
  items: CoordinationActivityItem[]
  stoppingId: string | null
  onStop: (id: string) => void
}) {
  const { t } = useTranslation()
  return <section aria-labelledby="coordination-activity-title" className="space-y-3">
    <h2 id="coordination-activity-title" className="text-label font-medium">{t('projectCoordination.activity')}</h2>
    {items.length === 0 ? <p className="text-label text-tertiary">{t('projectCoordination.noActivity')}</p> :
      <ul className="space-y-3">{items.map(item => <li key={item.id} className="rounded-lg border border-separator p-3">
        <div className="flex flex-wrap items-start gap-2">
          <h3 className="min-w-0 flex-1 break-words text-label font-medium">{item.title}</h3>
          <span className="text-label-sm">{item.status}</span>
        </div>
        <dl className="mt-2 space-y-1 text-label-sm">
          <div><dt className="inline font-medium">{t('projectCoordination.recipients')}</dt><dd className="inline break-words">{item.recipients.join(', ') || t('projectCoordination.none')}</dd></div>
          <div><dt className="inline font-medium">{t('projectCoordination.budget')}</dt><dd className="inline">{item.budget}</dd></div>
          <div><dt className="inline font-medium">{t('projectCoordination.deadline')}</dt><dd className="inline">{item.deadline}</dd></div>
          {item.busyReason && <div><dt className="inline font-medium">{t('projectCoordination.waitingFor')}</dt><dd className="inline break-words">{item.busyReason}</dd></div>}
        </dl>
        {item.manualEscalation && <p className="mt-2 break-words text-label-sm" role="status">{t('projectCoordination.manual', { reason: item.manualEscalation })}</p>}
        {item.canStop && <Button className="mt-3" variant="secondary" disabled={stoppingId !== null} onClick={() => onStop(item.id)} aria-label={t('projectCoordination.stopNamed', { name: item.title })}>
          {stoppingId === item.id ? t('projectCoordination.stopping') : t('projectCoordination.stop')}
        </Button>}
      </li>)}</ul>}
  </section>
}
