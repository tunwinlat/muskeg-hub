/**
 * The confirmation dialog for trusting a server certificate. Pure (the translator is passed in) so
 * the parts that matter for safety can be tested: the fingerprint is on screen, and declining is
 * what Enter and Escape do.
 */

import { sanitizeCertText, type TrustPromptRequest } from './cert-trust'

export type Translate = (key: string, options?: Record<string, unknown>) => string

/** Index of the "trust" button; button 0 declines. */
export const TRUST_BUTTON_INDEX = 1

export interface TrustDialogOptions {
  type: 'warning'
  title: string
  message: string
  detail: string
  buttons: [string, string]
  defaultId: 0
  cancelId: 0
  noLink: true
}

export function buildTrustDialog(request: TrustPromptRequest, t: Translate): TrustDialogOptions {
  const unknown = t('remoteTls.unknown')
  // Everything here can come from the server's certificate, so none of it may add lines or
  // reorder text to pass as part of the dialog's own wording.
  const field = (value: string | undefined) => (value ? sanitizeCertText(value) : '') || unknown
  const values = {
    endpoint: field(request.endpoint),
    fingerprint: field(request.fingerprint256),
    previous: field(request.previousFingerprint256),
    reason: field(request.authorizationError),
    subject: field(request.subject),
    issuer: field(request.issuer),
    validFrom: field(request.validFrom),
    validTo: field(request.validTo),
  }
  const kind = request.changed ? 'changed' : 'untrusted'
  return {
    type: 'warning',
    title: t(`remoteTls.${kind}.title`),
    message: t(`remoteTls.${kind}.message`, values),
    detail: t(`remoteTls.${kind}.detail`, values),
    // Declining is the first, default and Escape choice; trusting needs a deliberate click.
    buttons: [t('remoteTls.cancelButton'), t(`remoteTls.${kind}.trustButton`)],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  }
}
