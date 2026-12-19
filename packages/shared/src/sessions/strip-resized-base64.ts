/**
 * `resizedBase64` is the resized or format-normalised copy of an attached image that
 * `file:storeAttachment` returns. The renderer reads it once, at send time, to build the model input
 * (the `base64` of the outgoing FileAttachment). Nothing reads it from a stored message afterwards:
 * model input is never rebuilt from stored attachments, and the file it describes is already in the
 * session's attachments folder (`storedPath`). Keeping it inline cost up to ~430 KB per image in
 * `session.jsonl`, in server memory, on the wire and in the renderer heap.
 *
 * These helpers drop the field from the attachments of a stored message. They are used when a user
 * message is recorded and when messages are read from disk (older files still carry it), so the
 * field is gone from memory straight away and from the file the next time the session is written.
 * `thumbnailBase64`, which the message bubble shows, is kept.
 */

import type { StoredAttachment } from '@craft-agent/core/types';

type MaybeWithAttachments = { attachments?: readonly StoredAttachment[] | undefined };

function hasResized(attachment: StoredAttachment | undefined): boolean {
  return !!attachment && typeof attachment === 'object' && 'resizedBase64' in attachment;
}

/**
 * A copy of `attachments` without `resizedBase64`. Returns the same array (not a copy) when no entry
 * carries the field, and never mutates its input: callers may still hold the original.
 */
export function stripResizedBase64<T extends StoredAttachment[] | readonly StoredAttachment[] | undefined>(
  attachments: T,
): T {
  if (!Array.isArray(attachments) || !attachments.some(hasResized)) return attachments;
  return attachments.map((attachment) => {
    if (!hasResized(attachment)) return attachment;
    const { resizedBase64: _dropped, ...rest } = attachment;
    return rest;
  }) as unknown as T;
}

/**
 * Drop `resizedBase64` from `message.attachments`, in place. For messages that were just parsed from
 * disk and are owned by the caller.
 */
export function stripResizedBase64InPlace<M extends MaybeWithAttachments>(message: M): M {
  const attachments = message.attachments;
  if (!Array.isArray(attachments)) return message;
  for (const attachment of attachments) {
    if (hasResized(attachment)) delete (attachment as { resizedBase64?: string }).resizedBase64;
  }
  return message;
}
