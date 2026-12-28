import * as React from 'react'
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
  return <section aria-labelledby="coordination-activity-title" className="space-y-3">
    <h2 id="coordination-activity-title" className="text-label font-medium">Cross-project activity</h2>
    {items.length === 0 ? <p className="text-label text-tertiary">No coordination activity.</p> :
      <ul className="space-y-3">{items.map(item => <li key={item.id} className="rounded-lg border border-separator p-3">
        <div className="flex flex-wrap items-start gap-2">
          <h3 className="min-w-0 flex-1 break-words text-label font-medium">{item.title}</h3>
          <span className="text-label-sm">{item.status}</span>
        </div>
        <dl className="mt-2 space-y-1 text-label-sm">
          <div><dt className="inline font-medium">Recipients: </dt><dd className="inline break-words">{item.recipients.join(', ') || 'None'}</dd></div>
          <div><dt className="inline font-medium">Budget: </dt><dd className="inline">{item.budget}</dd></div>
          <div><dt className="inline font-medium">Deadline: </dt><dd className="inline">{item.deadline}</dd></div>
          {item.busyReason && <div><dt className="inline font-medium">Waiting for: </dt><dd className="inline break-words">{item.busyReason}</dd></div>}
        </dl>
        {item.manualEscalation && <p className="mt-2 break-words text-label-sm" role="status">Manual action needed: {item.manualEscalation} A regular, user-authorized local work turn may be needed for files, tools, or implementation.</p>}
        {item.canStop && <Button className="mt-3" variant="secondary" disabled={stoppingId !== null} onClick={() => onStop(item.id)} aria-label={`Stop ${item.title}`}>
          {stoppingId === item.id ? 'Stopping…' : 'Stop'}
        </Button>}
      </li>)}</ul>}
  </section>
}
