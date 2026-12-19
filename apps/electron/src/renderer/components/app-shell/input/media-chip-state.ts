import type { MediaModelChoice, MediaRole, MediaRoleChoices } from '@craft-agent/shared/media/types'

/**
 * State of the composer media chip. The chip is hidden while `roles` is empty, so the only way to
 * empty it is `failed` (an older server without the media picker). A refresh has no event on purpose:
 * it keeps the previous roles until `loaded` arrives, so the chip doesn't unmount and flicker.
 */
export type MediaRolesEvent =
  | { type: 'loaded'; roles: MediaRoleChoices[] }
  | { type: 'failed' }
  /** Another chat: its picks are not this chat's. */
  | { type: 'reset' }
  | { type: 'picked'; role: MediaRole; choice: MediaModelChoice | null }

export function mediaRolesReducer(prev: MediaRoleChoices[], event: MediaRolesEvent): MediaRoleChoices[] {
  switch (event.type) {
    case 'loaded':
      return event.roles
    case 'failed':
    case 'reset':
      return []
    case 'picked':
      // Optimistic: show the pick right away
      return prev.map(r => r.role === event.role ? { ...r, selected: event.choice ?? undefined } : r)
  }
}

export const sameChoice = (a?: MediaModelChoice, b?: MediaModelChoice) =>
  !!a && !!b && a.connection === b.connection && a.model === b.model

export function optionLabel(role: MediaRoleChoices, choice: MediaModelChoice | undefined): string | undefined {
  if (!choice) return undefined
  const option = role.options.find(o => sameChoice(o, choice))
  return option?.name ?? option?.model ?? choice.model
}

/** Next focus index for arrow/Home/End keys in a radiogroup (wraps around); null for other keys. */
export function nextRadioIndex(key: string, current: number, count: number): number | null {
  if (count <= 0) return null
  switch (key) {
    case 'ArrowDown':
    case 'ArrowRight':
      return (current + 1) % count
    case 'ArrowUp':
    case 'ArrowLeft':
      return (current - 1 + count) % count
    case 'Home':
      return 0
    case 'End':
      return count - 1
    default:
      return null
  }
}
