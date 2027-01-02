// Synthetic, portable receiver. It is not a native parser or production route.
// The bootstrap supplies a live authenticated peer capability and all authority.
type Provider = 'muse' | 'antigravity'
type Action = 'install' | 'update'
export type TrustedActivation = Readonly<{
  operation: string; host: string; workspace: string; attachment: string
  provider: Provider; action: Action; catalogRevision: string; expectedGeneration: number
}>
type Envelope = Readonly<{
  protocol: 1; request: string; operation: string; host: string; workspace: string; attachment: string
  provider: Provider; intent: Action; catalogRevision: string; expectedGeneration: number
}>
export interface ReceiverAuthority {
  // Resolve only from protected host state. Peer is an opaque live capability,
  // not a PID or identity string from the frame.
  resolve(operation: string, peer: object): TrustedActivation | undefined
  current(binding: TrustedActivation, peer: object): boolean
  // Must atomically claim a durable, operation-specific one-use reservation;
  // never release on refusal or uncertainty without trusted reconciliation.
  claim(binding: TrustedActivation, peer: object): boolean
}
const keys = ['protocol', 'request', 'operation', 'host', 'workspace', 'attachment', 'provider', 'intent', 'catalogRevision', 'expectedGeneration'] as const
const fields = ['operation', 'host', 'workspace', 'attachment', 'provider', 'catalogRevision', 'expectedGeneration'] as const
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const maxBytes = 4096

function parse(bytes: Uint8Array): Envelope | undefined {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > maxBytes) return
  try {
    const text = decoder.decode(bytes)
    const value: unknown = JSON.parse(text)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return
    const obj = value as Record<string, unknown>
    if (Reflect.ownKeys(obj).length !== keys.length || !keys.every((key, i) => Object.keys(obj)[i] === key) ||
        JSON.stringify(obj) !== text || obj.protocol !== 1 ||
        (obj.provider !== 'muse' && obj.provider !== 'antigravity') ||
        (obj.intent !== 'install' && obj.intent !== 'update') ||
        !Number.isSafeInteger(obj.expectedGeneration) || (obj.expectedGeneration as number) < 0) return
    for (const key of ['request', 'operation', 'host', 'workspace', 'attachment', 'catalogRevision']) {
      if (typeof obj[key] !== 'string' || (obj[key] as string).length < 1 || (obj[key] as string).length > 192) return
    }
    return obj as Envelope
  } catch { return }
}

// Trust is never derived from frame-provided fields. Dispatch consumes the
// authority reservation first. A throwing dispatcher is reported uncertain.
export function receiveInstallerEnvelope(bytes: Uint8Array, peer: object, signal: AbortSignal,
    authority: ReceiverAuthority, dispatch: (binding: TrustedActivation) => void): 'refused' | 'dispatched' | 'uncertain' {
  const envelope = parse(bytes)
  if (!envelope || !peer || typeof peer !== 'object' || signal.aborted) return 'refused'
  try {
    const resolved = authority.resolve(envelope.operation, peer)
    if (!resolved) return 'refused'
    const binding: TrustedActivation = Object.freeze({ operation: resolved.operation, host: resolved.host,
      workspace: resolved.workspace, attachment: resolved.attachment, provider: resolved.provider,
      action: resolved.action, catalogRevision: resolved.catalogRevision, expectedGeneration: resolved.expectedGeneration })
    if (fields.some(key => binding[key] !== envelope[key]) || binding.action !== envelope.intent ||
        !authority.current(binding, peer) || signal.aborted) return 'refused'
    let claimed: unknown
    try { claimed = authority.claim(binding, peer) } catch { return 'uncertain' }
    if (claimed !== true) {
      if (claimed instanceof Promise) void claimed.catch(() => {})
      return claimed === false ? 'refused' : 'uncertain'
    }
    try {
      if (signal.aborted) return 'refused'
      const current = authority.current(binding, peer)
      if (!current || signal.aborted) return 'refused'
    } catch { return 'uncertain' }
    try {
      const outcome: unknown = dispatch(binding)
      if (outcome !== undefined) {
        if (outcome instanceof Promise) void outcome.catch(() => {})
        return 'uncertain'
      }
      return signal.aborted ? 'uncertain' : 'dispatched'
    } catch { return 'uncertain' }
  } catch { return 'refused' }
}
