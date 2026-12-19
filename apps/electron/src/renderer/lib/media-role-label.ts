import type { TFunction } from 'i18next'
import { MEDIA_ROLE_LABELS, type MediaRole } from '@craft-agent/shared/media/types'

/** Translated label for a media role. `MEDIA_ROLE_LABELS` (English) stays the fallback for unknown roles. */
export function mediaRoleLabel(t: TFunction, role: MediaRole): string {
  switch (role) {
    case 'image': return t('media.role.image')
    case 'image-edit': return t('media.role.imageEdit')
    case 'text-to-video': return t('media.role.textToVideo')
    case 'image-to-video': return t('media.role.imageToVideo')
    default: return MEDIA_ROLE_LABELS[role as MediaRole] ?? String(role)
  }
}
