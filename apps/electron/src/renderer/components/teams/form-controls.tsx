/**
 * Small form controls shared by the team, profile and worker editors: a labelled row whose label is
 * linked to its control, the "why is Save disabled" hint, the setup-load failure notice and the
 * chip picker (a labelled group of toggle buttons). Kept free of dialogs so tests can render them.
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, Check } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { cn } from '@/lib/utils'

/** What a `Field` hands to its control so the label, the control and the hint are linked. */
export interface FieldIds {
  /** The control's `id` (the label's `htmlFor`) */
  id: string
  /** The label's `id`, for a control that is a group (`aria-labelledby`) */
  labelId: string
  /** The hint's `id` when there is one (`aria-describedby`) */
  describedBy: string | undefined
}

/**
 * A labelled form row. Pass a function as the child to receive the ids that tie the label (and the
 * hint) to the control; a plain child is rendered as is (unlinked). `required` marks the label with
 * an asterisk (the control carries `aria-required`).
 */
export function Field({ label, hint, required, group, children }: {
  label: string
  hint?: string
  required?: boolean
  /** The control is a group (`role="group"` named through `labelId`), not a labelable element: no `htmlFor` */
  group?: boolean
  children: React.ReactNode | ((ids: FieldIds) => React.ReactNode)
}) {
  const base = React.useId()
  const ids: FieldIds = { id: `${base}-control`, labelId: `${base}-label`, describedBy: hint ? `${base}-hint` : undefined }
  return (
    <div className="space-y-1.5">
      <Label id={ids.labelId} htmlFor={typeof children === 'function' && !group ? ids.id : undefined} className="text-label-sm font-medium text-secondary">
        {label}
        {required && <span aria-hidden="true" className="text-destructive">*</span>}
      </Label>
      {typeof children === 'function' ? children(ids) : children}
      {hint && <p id={ids.describedBy} className="text-label-sm text-tertiary">{hint}</p>}
    </div>
  )
}

/** Why Save is disabled: which required fields are empty. */
export function requiredHint(t: ReturnType<typeof useTranslation>['t'], problems: ReadonlyArray<'name' | 'role'>): string {
  if (problems.includes('name') && problems.includes('role')) return t('teams.required.nameAndRole', 'Enter a name and a role to continue.')
  if (problems.includes('role')) return t('teams.required.role', 'Enter a role to continue.')
  return t('teams.required.name', 'Enter a name to continue.')
}

/** The connections, sources and skills didn't load: say so (empty lists would read as "none exist"). */
export function SetupLoadError({ error, onRetry, className = 'mx-5 mb-3' }: { error: string; onRetry: () => void; className?: string }) {
  const { t } = useTranslation()
  return (
    <div role="alert" className={cn('flex flex-wrap items-center gap-2 text-label-sm text-destructive', className)}>
      <AlertTriangle aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="min-w-0 break-words">{t('teams.setupLoadFailed', 'Could not load connections, sources and skills: {{error}}', { error })}</span>
      <Button type="button" variant="secondary" size="sm" onClick={onRetry}>{t('teams.retry', 'Retry')}</Button>
    </div>
  )
}

/** Tap-to-toggle chips. Selected values that no longer exist stay visible so they can be removed. */
export function ChipPicker({
  options,
  selected,
  onChange,
  emptyText,
  labelledBy,
  describedBy,
}: {
  options: Array<{ value: string; label: string }>
  selected: string[]
  onChange: (value: string[]) => void
  emptyText: string
  /** Id of the element naming the group (the `Field` label) */
  labelledBy?: string
  /** Id of the element describing the group (the `Field` hint) */
  describedBy?: string
}) {
  const { t } = useTranslation()
  const known = new Set(options.map(o => o.value))
  const all = [
    ...options,
    ...selected.filter(v => !known.has(v)).map(v => ({ value: v, label: `${v} (${t('teams.missing', 'missing')})` })),
  ]
  if (all.length === 0) return <p className="text-label-sm text-tertiary">{emptyText}</p>

  const toggle = (value: string) =>
    onChange(selected.includes(value) ? selected.filter(v => v !== value) : [...selected, value])

  return (
    <div role="group" aria-labelledby={labelledBy} aria-describedby={describedBy} className="flex flex-wrap gap-1.5">
      {all.map(option => {
        const on = selected.includes(option.value)
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={on}
            onClick={() => toggle(option.value)}
            className={cn(
              'motion-press inline-flex min-h-8 items-center gap-1 rounded-full px-3 text-label-sm',
              on
                ? 'bg-info-tint text-info font-medium'
                : 'bg-fill-hover text-secondary active:bg-fill-pressed',
              !known.has(option.value) && 'text-destructive',
            )}
          >
            {on && <Check className="size-3.5" />}
            {option.label}
          </button>
        )
      })}
    </div>
  )
}
