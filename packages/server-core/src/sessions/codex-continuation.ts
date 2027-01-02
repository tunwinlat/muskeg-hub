import { randomUUID } from 'node:crypto'
import type { Message } from '@craft-agent/core/types'
import type { CodexContinuationPreview } from '@craft-agent/shared/protocol'

const MAX_EXCERPTS = 8
const MAX_EXCERPT_BYTES = 800
const MAX_OFFERS = 32
const MAX_OFFER_AGE = 5 * 60_000

// Exclude structured content and recognizable credentials before preview. Only
// the reviewer can classify arbitrary plaintext, so all excerpts start unselected.
const outsidePlainConversation = /[<>`\u0000-\u0009\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]|https?:\/\/|\b(?:api[ _-]?key|authorization|bearer|password|passphrase|credentials?|tokens?|secrets?|cookies?|private key|permissions?)\b|[a-z\d_+/=-]{24,}/iu

export function conversationExcerpts(messages: readonly Message[]): CodexContinuationPreview['excerpts'] {
  const recent = messages.slice(-48)
  const toolTurns = new Set(recent.filter(message => message.role === 'tool' || message.toolUseId || message.toolResult !== undefined)
    .flatMap(message => message.turnId ? [message.turnId] : []))
  // An ungrouped tool record cannot rule out a pasted raw result in adjacent assistant text.
  const ungroupedTools = recent.some(message => (message.role === 'tool' || message.toolUseId) && !message.turnId)
  const excerpts: CodexContinuationPreview['excerpts'] = []
  for (const message of recent.reverse()) {
    if ((message.role !== 'user' && message.role !== 'assistant') || message.hidden || message.teamReport ||
        message.isIntermediate || message.isStreaming || message.isPending || message.isQueued || message.isError ||
        message.toolUseId || message.toolName || message.toolInput || message.toolResult !== undefined ||
        message.attachments?.length || message.badges?.length || message.annotations?.length ||
        (message.turnId && toolTurns.has(message.turnId)) ||
        (message.role === 'assistant' && ungroupedTools)) continue
    if (message.content.length > MAX_EXCERPT_BYTES) continue
    const text = message.content.trim()
    if (!text || Buffer.byteLength(text) > MAX_EXCERPT_BYTES || outsidePlainConversation.test(text)) continue
    excerpts.unshift({ role: message.role, text })
    if (excerpts.length === MAX_EXCERPTS) break
  }
  return excerpts
}

interface Offer {
  sourceId: string
  owner: string
  excerpts: CodexContinuationPreview['excerpts']
  current: () => boolean
  connection: string
  signal: AbortSignal
  expires: number
  clear(): void
}

export class CodexContinuationOffers {
  private readonly offers = new Map<string, Offer>()

  preview(offer: Omit<Offer, 'expires' | 'clear'>): CodexContinuationPreview {
    const now = performance.now()
    for (const [id, pending] of this.offers) {
      if (pending.expires <= now || pending.owner === offer.owner) pending.clear()
    }
    if (!offer.excerpts.length || this.offers.size >= MAX_OFFERS || offer.signal.aborted || !offer.current()) {
      throw new Error('No eligible conversation excerpts are available.')
    }
    const offerId = randomUUID()
    const clear = () => {
      this.offers.delete(offerId)
      clearTimeout(timer)
      offer.signal.removeEventListener('abort', clear)
    }
    const timer = setTimeout(clear, MAX_OFFER_AGE)
    timer.unref?.()
    offer.signal.addEventListener('abort', clear, { once: true })
    this.offers.set(offerId, { ...offer, expires: now + MAX_OFFER_AGE, clear })
    return { offerId, excerpts: offer.excerpts.map(excerpt => ({ ...excerpt })) }
  }

  confirm(sourceId: string, owner: string, id: unknown, selected: unknown, prompt: unknown) {
    const offer = typeof id === 'string' && id.length === 36 ? this.offers.get(id) : undefined
    if (!offer || offer.owner !== owner || offer.sourceId !== sourceId) {
      throw new Error('The continuation approval is unavailable.')
    }
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 4000 ||
        Buffer.byteLength(prompt) > 4000 || /^\s*\//u.test(prompt) ||
        !Array.isArray(selected) || !selected.length || selected.length > offer.excerpts.length ||
        selected.some(index => !Number.isInteger(index) || index < 0 || index >= offer.excerpts.length) ||
        new Set(selected).size !== selected.length) throw new Error('Select excerpts and enter a new message.')
    offer.clear()
    const current = () => !offer.signal.aborted && performance.now() < offer.expires && offer.current()
    if (!current()) throw new Error('The continuation approval has expired.')
    const indices = new Set<number>(selected)
    const excerpts = offer.excerpts.filter((_, index) => indices.has(index))
    return { connection: offer.connection, current, excerpts, prompt: prompt.trim() }
  }
}
