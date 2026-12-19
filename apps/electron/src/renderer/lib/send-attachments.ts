/**
 * Splits what `file:storeAttachment` returned for a send into the two things that go out:
 * the model input (a FileAttachment per image, with the resized copy folded into `base64`) and the
 * stored attachments recorded on the message (for display and persistence).
 *
 * `resizedBase64` is only needed for the model input. Left on the stored attachments it would stay in
 * the sender's optimistic message (up to ~430 KB per image, until reload) and cross the wire a second
 * time, so it is dropped from them here.
 */

import type { FileAttachment, StoredAttachment } from '../../shared/types'
import { stripResizedBase64 } from '@craft-agent/shared/sessions/strip-resized-base64'

/** A FileAttachment as the main process receives it: with where the store put the file. */
export type ModelInputAttachment = FileAttachment & { storedPath?: string; markdownPath?: string }

export interface SendAttachments {
  /** Index-aligned with `originals`: the attachments for the model. */
  modelInput: ModelInputAttachment[]
  /** Index-aligned with `stored`: the same records without `resizedBase64`. */
  stored: StoredAttachment[]
}

export function buildSendAttachments(
  originals: readonly FileAttachment[],
  stored: readonly StoredAttachment[],
): SendAttachments {
  const modelInput = originals.map((att, i): ModelInputAttachment => {
    const s = stored[i]
    // Without a stored record there is nothing to fold in: send the original
    if (!s) return att
    return {
      ...att,
      storedPath: s.storedPath,
      markdownPath: s.markdownPath,
      // Reflect any server-side normalization (e.g. HEIC/HEIF → JPEG) so the model receives a
      // supported media type instead of silently dropping the image.
      mimeType: s.mimeType,
      // The resized/normalized copy when the store produced one
      base64: s.resizedBase64 ?? att.base64,
    }
  })
  return { modelInput, stored: stripResizedBase64([...stored]) }
}
