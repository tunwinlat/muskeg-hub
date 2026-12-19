import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Check, ImageIcon } from 'lucide-react'
import type { MediaModelChoice, MediaRole, MediaRoleChoices } from '@craft-agent/shared/media/types'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { mediaRoleLabel } from '@/lib/media-role-label'
import { COMPOSER_CHIP } from './composer-styles'
import { mediaRolesReducer, nextRadioIndex, optionLabel, sameChoice } from './media-chip-state'

interface MediaModelChipProps {
  sessionId?: string
  /** Icon only (narrow composer). */
  compact?: boolean
  disabled?: boolean
  /** Changes when connections change (their media models may have too). */
  refreshKey?: unknown
  /** The session's connection: "Automatic" resolves differently per connection, so a change reloads. */
  connection?: string
}

/**
 * Media model picker in the composer toolbar: per role (image, edit, text→video, image→video) the
 * model this chat uses. A picked model is always used for its role — the agent can't swap it — so
 * paid generation runs on the user's choice. "Automatic" uses the connection's default.
 * Shown only when some connection has media models.
 */
export function MediaModelChip({ sessionId, compact = false, disabled, refreshKey, connection }: MediaModelChipProps) {
  const { t } = useTranslation()
  const [roles, dispatch] = React.useReducer(mediaRolesReducer, [])
  const [open, setOpen] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  // Only the latest request may update the roles (a slow earlier load must not overwrite a newer one).
  const requestId = React.useRef(0)

  const load = React.useCallback(async () => {
    if (!sessionId || typeof window.electronAPI?.sessionCommand !== 'function') return
    const id = ++requestId.current
    try {
      const loaded = await window.electronAPI.sessionCommand(sessionId, { type: 'getMediaChoices' }) ?? []
      if (id === requestId.current) dispatch({ type: 'loaded', roles: loaded })
    } catch {
      // An older server without the media picker: keep the chip hidden.
      if (id === requestId.current) dispatch({ type: 'failed' })
    }
  }, [sessionId])

  // A different chat has different picks.
  React.useEffect(() => {
    dispatch({ type: 'reset' })
  }, [sessionId])

  // Refresh in place: the previous roles stay visible while reloading (no unmount/flicker).
  React.useEffect(() => {
    void load()
  }, [load, refreshKey, connection])

  React.useEffect(() => {
    if (open) {
      setError(null)
      void load()
    }
  }, [open, load])

  const pick = React.useCallback(async (role: MediaRole, choice: MediaModelChoice | null) => {
    if (!sessionId) return
    dispatch({ type: 'picked', role, choice })
    const id = ++requestId.current
    try {
      const updated = await window.electronAPI.sessionCommand(sessionId, { type: 'setMediaModel', role, choice })
      if (id === requestId.current) dispatch({ type: 'loaded', roles: updated })
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      void load()
    }
  }, [sessionId, load])

  if (roles.length === 0) return null

  const picked = roles.filter(r => r.selected)
  const multipleConnections = new Set(roles.flatMap(r => r.options.map(o => o.connection))).size > 1
  const primary = picked.find(r => r.role === 'image') ?? picked[0]
  const label = primary
    ? `${optionLabel(primary, primary.selected)}${picked.length > 1 ? ` +${picked.length - 1}` : ''}`
    : t('media.chip.label')
  const summary = roles
    .map(r => t('media.chip.summaryItem', {
      role: mediaRoleLabel(t, r.role),
      value: r.selected
        ? optionLabel(r, r.selected)
        : t('media.chip.automaticSummary', { model: optionLabel(r, r.automatic) ?? t('media.chip.none') }),
    }))
    .join(', ')

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-label={t('media.chip.ariaLabel', { summary })}
          title={summary}
          className={cn(
            COMPOSER_CHIP,
            'shrink-0',
            picked.length > 0 && 'bg-accent-tint text-accent hover:bg-accent-tint hover:text-accent data-[state=open]:bg-accent-tint data-[state=open]:text-accent [&_svg]:text-accent',
          )}
        >
          <ImageIcon className="size-4 shrink-0" />
          {!compact && <span data-badge-label className="max-w-[10rem] truncate">{label}</span>}
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" sideOffset={6} className="w-80 max-w-[calc(100vw-24px)] p-0">
        <div className="border-b border-border/50 px-3 py-2">
          <div className="text-label font-medium text-foreground">{t('media.chip.popoverTitle')}</div>
          <p className="text-label-sm text-tertiary">{t('media.chip.popoverHint')}</p>
        </div>
        <div className="max-h-[60vh] overflow-y-auto py-1">
          {roles.map(role => (
            <MediaRoleGroup
              key={role.role}
              role={role}
              multipleConnections={multipleConnections}
              onPick={(choice) => void pick(role.role, choice)}
            />
          ))}
        </div>
        {error && <p role="alert" className="border-t border-border/50 px-3 py-2 text-label text-destructive">{error}</p>}
      </PopoverContent>
    </Popover>
  )
}

/** One role's choices as a radiogroup: arrows/Home/End move focus, Space/Enter picks, Tab leaves the group. */
export function MediaRoleGroup({ role, multipleConnections, onPick }: {
  role: MediaRoleChoices
  multipleConnections: boolean
  onPick: (choice: MediaModelChoice | null) => void
}) {
  const { t } = useTranslation()
  const headerId = React.useId()
  const refs = React.useRef<Array<HTMLButtonElement | null>>([])

  const entries = [
    {
      key: 'automatic',
      selected: !role.selected,
      title: t('media.chip.automatic'),
      detail: role.automatic ? optionLabel(role, role.automatic) : t('media.chip.noneSetUp'),
      choice: null as MediaModelChoice | null,
    },
    ...role.options.map(option => ({
      key: `${option.connection}/${option.model}`,
      selected: sameChoice(role.selected, option),
      title: option.name ?? option.model,
      detail: [option.name ? option.model : undefined, multipleConnections ? option.connectionName : undefined].filter(Boolean).join(' · ') || undefined,
      choice: { connection: option.connection, model: option.model } as MediaModelChoice | null,
    })),
  ]
  // Roving tabindex: the checked option is the group's tab stop (or the first, if a stale pick matches none).
  const tabStop = Math.max(0, entries.findIndex(e => e.selected))

  const onKeyDown = (event: React.KeyboardEvent) => {
    const current = refs.current.findIndex(el => el === document.activeElement)
    const next = nextRadioIndex(event.key, current < 0 ? tabStop : current, entries.length)
    if (next === null) return
    event.preventDefault()
    refs.current[next]?.focus()
  }

  return (
    <div className="py-1">
      <div id={headerId} className="px-3 pb-0.5 pt-1 text-label-sm font-medium uppercase tracking-wide text-tertiary">
        {mediaRoleLabel(t, role.role)}
      </div>
      <div role="radiogroup" aria-labelledby={headerId} onKeyDown={onKeyDown}>
        {entries.map((entry, index) => (
          <MediaOption
            key={entry.key}
            ref={el => { refs.current[index] = el }}
            selected={entry.selected}
            tabIndex={index === tabStop ? 0 : -1}
            title={entry.title}
            detail={entry.detail}
            onClick={() => onPick(entry.choice)}
          />
        ))}
      </div>
    </div>
  )
}

const MediaOption = React.forwardRef<HTMLButtonElement, {
  selected: boolean
  tabIndex: number
  title: string
  detail?: string
  onClick: () => void
}>(function MediaOption({ selected, tabIndex, title, detail, onClick }, ref) {
  return (
    <button
      ref={ref}
      type="button"
      role="radio"
      aria-checked={selected}
      tabIndex={tabIndex}
      onClick={onClick}
      className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-fill-hover focus-visible:bg-fill-hover focus-visible:outline-none"
    >
      <Check aria-hidden className={cn('size-3.5 shrink-0 text-accent', !selected && 'invisible')} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-label text-foreground">{title}</span>
        {detail && <span className="block truncate text-label-sm text-tertiary">{detail}</span>}
      </span>
    </button>
  )
})
