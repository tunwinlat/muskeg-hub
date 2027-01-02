import { randomUUID } from 'node:crypto'
import { lstatSync, type BigIntStats } from 'node:fs'
import type { Message, StoredMessage } from '@craft-agent/core/types'
import { withVerifiedReadFile } from '@craft-agent/shared/agent/core/verified-read'
import type { CodexContinuationPreview } from '@craft-agent/shared/protocol'

const MAX_EXCERPTS = 8
const MAX_EXCERPT_BYTES = 800
const MAX_OFFERS = 32
const MAX_OFFER_AGE = 5 * 60_000
const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024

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

function sameFile(a: BigIntStats, b: BigIntStats) {
  return a.ino !== 0n && a.ino === b.ino && a.dev === b.dev && a.ctimeNs === b.ctimeNs &&
    a.mtimeNs === b.mtimeNs && a.size === b.size && b.isFile()
}

/** Reads the persisted transcript without hydrating the session or recovering queued messages. */
export async function readContinuationSnapshot(file: string, identity: { id: string; birth: string; connection: string },
  authorize: () => boolean) {
  const unavailable = new Error('Codex continuation is unavailable.')
  try {
    return await withVerifiedReadFile(file, async ({ handle, stats }) => {
      if (stats.size <= 0n || stats.size > BigInt(MAX_SNAPSHOT_BYTES)) throw unavailable
      const buffer = Buffer.alloc(Number(stats.size) + 1)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
      if (BigInt(bytesRead) !== stats.size || !sameFile(stats, await handle.stat({ bigint: true }))) throw unavailable
      const lines = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead)).split('\n')
      if (lines.pop() !== '') throw unavailable
      const header = JSON.parse(lines.shift() ?? '')
      if (header.id !== identity.id || header.isPrivate || header.privateCodexBirthId !== identity.birth ||
          header.llmConnection !== identity.connection) throw unavailable
      const excerpts = conversationExcerpts(lines.slice(-48).filter(Boolean).map(line => {
        const stored = JSON.parse(line) as StoredMessage
        if (typeof stored.content !== 'string') throw unavailable
        return { ...stored, role: stored.type, timestamp: stored.timestamp ?? 0 }
      }))
      const current = () => {
        try { return authorize() && sameFile(stats, lstatSync(file, { bigint: true })) }
        catch { return false }
      }
      if (!current()) throw unavailable
      return { excerpts, current }
    }, {
      authorize: async canonical => {
        if (canonical !== file || !authorize()) throw unavailable
      },
    })
  } catch { throw unavailable }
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
