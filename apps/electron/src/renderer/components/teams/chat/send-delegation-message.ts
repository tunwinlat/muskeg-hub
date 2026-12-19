/**
 * Sending a message to a delegated session from the activity strip. The RPC resolves once the server
 * has stored the message, so "sent" is only reported then; a failure keeps the text. Pure apart from
 * the injected `send`, unit-tested in __tests__/send-delegation-message.test.ts.
 */
import { isPrivateLockedError } from '@/atoms/private-sessions'

export type SendDelegationResult =
  | { ok: true }
  | {
      ok: false
      /** Never empty */
      message: string
      /** The server refused because Private is locked for this connection (the caller locks the session view) */
      privateLocked: boolean
    }

export async function sendDelegationMessage(
  send: (sessionId: string, text: string) => Promise<unknown>,
  sessionId: string,
  rawText: string,
  genericError: string,
): Promise<SendDelegationResult | null> {
  const text = rawText.trim()
  if (!text) return null
  try {
    await send(sessionId, text)
    return { ok: true }
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).trim() || genericError
    return { ok: false, message, privateLocked: isPrivateLockedError(error) }
  }
}
