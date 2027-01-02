import { randomBytes } from 'node:crypto'

/** Values from authenticated transport and effective server-side provider resolution only. */
export interface ConsentBinding {
  workspaceId: string
  providerIdentity: string
  model: string
  policyVersion: string
  /** Non-repeating server-owned revision of every authority-relevant input. */
  generation: string
  credentialClass: 'cookie' | 'bearer' | 'embedded'
}

export interface ConsentAttachment {
  readonly id: string
  readonly signal: AbortSignal
}

interface Offer { attachmentId: string; signal: AbortSignal; binding: ConsentBinding; expiresAt: number }
interface Receipt { attachmentId: string; binding: ConsentBinding; id: string }

function same(a: ConsentBinding, b: ConsentBinding): boolean {
  return a.workspaceId === b.workspaceId && a.providerIdentity === b.providerIdentity &&
    a.model === b.model && a.policyVersion === b.policyVersion && a.generation === b.generation &&
    a.credentialClass === b.credentialClass
}

function valid(b: ConsentBinding): boolean {
  return !!b.workspaceId && !!b.providerIdentity && !!b.model && !!b.policyVersion && !!b.generation &&
    (b.credentialClass === 'cookie' || b.credentialClass === 'bearer' || b.credentialClass === 'embedded')
}

/** In-memory only. Consumers must obtain attachment and binding from server authority. */
export class AttachmentConsentStore {
  private offers = new Map<string, Offer>()
  private receipts = new WeakMap<AbortSignal, Receipt[]>()
  constructor(private readonly now = Date.now, private readonly lifetimeMs = 60_000) {}

  offer(attachment: ConsentAttachment, current: ConsentBinding): string {
    if (!attachment.id || attachment.signal.aborted || !valid(current)) throw new Error('Privacy consent unavailable')
    // Bound memory even when clients abandon offers.
    for (const [id, item] of this.offers) {
      if (item.expiresAt <= this.now() || item.signal.aborted) this.offers.delete(id)
    }
    if (this.offers.size >= 1024) throw new Error('Privacy consent unavailable')
    const challenge = randomBytes(32).toString('base64url')
    this.offers.set(challenge, { attachmentId: attachment.id, signal: attachment.signal, binding: { ...current }, expiresAt: this.now() + this.lifetimeMs })
    return challenge
  }

  acknowledge(attachment: ConsentAttachment, challenge: string, current: ConsentBinding): void {
    const offer = this.offers.get(challenge)
    // A challenge is spent even on a failed acknowledgement.
    this.offers.delete(challenge)
    if (!offer || offer.signal !== attachment.signal || offer.attachmentId !== attachment.id || attachment.signal.aborted || offer.expiresAt <= this.now() ||
        !valid(current) || !same(offer.binding, current)) throw new Error('Privacy consent expired or changed')
    this.record(attachment, current)
  }

  /** Spend first, then resolve the offer's exact model and current authority on the server. */
  async acknowledgeResolved(attachment: ConsentAttachment, challenge: string,
    resolveCurrent: (offered: Readonly<ConsentBinding>) => Promise<ConsentBinding | undefined>): Promise<void> {
    const offer = this.offers.get(challenge)
    this.offers.delete(challenge)
    if (!offer || offer.signal !== attachment.signal || offer.attachmentId !== attachment.id ||
        attachment.signal.aborted || offer.expiresAt <= this.now()) throw new Error('Privacy consent expired or changed')
    const current = await resolveCurrent(Object.freeze({ ...offer.binding }))
    if (!current || attachment.signal.aborted || offer.expiresAt <= this.now() || !valid(current) || !same(offer.binding, current)) {
      throw new Error('Privacy consent expired or changed')
    }
    this.record(attachment, current)
  }

  private record(attachment: ConsentAttachment, current: ConsentBinding): void {
    const existing = this.receipts.get(attachment.signal) ?? []
    const index = existing.findIndex(receipt => receipt.attachmentId === attachment.id && same(receipt.binding, current))
    const receipt = { attachmentId: attachment.id, binding: { ...current }, id: randomBytes(32).toString('base64url') }
    if (index < 0) {
      if (existing.length >= 128) throw new Error('Privacy consent unavailable')
      existing.push(receipt)
      this.receipts.set(attachment.signal, existing)
    } else existing[index] = receipt
  }

  /** A selection witness only; callers must independently revalidate all authority. */
  receiptId(attachment: ConsentAttachment, current: ConsentBinding): string | undefined {
    if (attachment.signal.aborted || !valid(current)) return
    return this.receipts.get(attachment.signal)?.find(receipt =>
      receipt.attachmentId === attachment.id && same(receipt.binding, current))?.id
  }

  has(attachment: ConsentAttachment, current: ConsentBinding): boolean {
    return !attachment.signal.aborted && valid(current) &&
      !!this.receipts.get(attachment.signal)?.some(receipt => receipt.attachmentId === attachment.id && same(receipt.binding, current))
  }
}
