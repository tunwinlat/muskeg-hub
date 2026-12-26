// Ignore CDP notifications and malformed frames. Only a reply with a valid
// protocol envelope can settle an outstanding request.
export function parseCdpReply(data) {
  if (typeof data !== 'string') return undefined
  let message
  try { message = JSON.parse(data) } catch { return undefined }
  if (!message || typeof message !== 'object' || Array.isArray(message) ||
      !Number.isSafeInteger(message.id) || message.id <= 0) return undefined
  const { result, error } = message
  if (Object.hasOwn(message, 'error')) {
    if (Object.hasOwn(message, 'result') || !error || typeof error !== 'object' ||
        !Number.isInteger(error.code) || typeof error.message !== 'string') return undefined
  } else if (!Object.hasOwn(message, 'result') || !result ||
             typeof result !== 'object' || Array.isArray(result)) return undefined
  return message
}
