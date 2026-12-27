import type { SessionDelegation } from '@craft-agent/shared/teams/types'
import { Button } from '@/components/ui/button'

export function isManualContinuation(delegation: SessionDelegation): boolean {
  return delegation.kind === 'team' && delegation.status === 'running' && delegation.childReportWait === 'manual'
}

export function ManualContinuation({ delegation, hint, openLabel, onOpen }: {
  delegation: SessionDelegation
  hint: string
  openLabel: string
  onOpen: () => void
}) {
  if (!isManualContinuation(delegation)) return null
  return (
    <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-label-sm text-info">
      <span>{hint}</span>
      <Button type="button" size="sm" variant="secondary" onClick={onOpen}>{openLabel}</Button>
    </div>
  )
}
