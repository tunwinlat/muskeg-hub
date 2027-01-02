import type { StatusBinding, StatusRetirement } from './owned-status.ts'

export const MAX_STATUS_CONTROL_FRAME_BYTES = 4096
const keys = ['attachment', 'operation', 'profile', 'provider', 'workspace'] as const

export function sameStatusBinding(a: StatusBinding, b: StatusBinding): boolean {
  return keys.every(key => a[key] === b[key])
}

function validText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\x00-\x1f\x7f]/.test(value)
}

function validBinding(binding: StatusBinding): boolean {
  return (binding.provider === 'muse' || binding.provider === 'antigravity') && keys.every(key => validText(binding[key]))
}

/** Framing only: authentication, canonical scope identities, peer liveness,
 * transport ownership and operation authorization belong to the native host.
 * This must only be constructed for a verified, private broker control channel. */
export class StatusControlExchange {
  private readonly binding: StatusBinding
  private readonly peer: string
  private used = false
  private sent = false
  constructor(binding: StatusBinding, verifiedPeerInstance: string) {
    if (!validBinding(binding) || !validText(verifiedPeerInstance)) throw new Error('Invalid status control binding')
    this.binding = Object.freeze({ provider: binding.provider, workspace: binding.workspace, profile: binding.profile,
      attachment: binding.attachment, operation: binding.operation })
    this.peer = verifiedPeerInstance
  }

  revokeFrame(): string {
    if (this.sent || this.used) throw new Error('Status control already used')
    const frame = JSON.stringify({ version: 1, kind: 'revoke', peer: this.peer, ...this.binding }) + '\n'
    if (Buffer.byteLength(frame) > MAX_STATUS_CONTROL_FRAME_BYTES) throw new Error('Status control frame too large')
    this.sent = true
    return frame
  }

  // One complete UTF-8 line from the independently authenticated control
  // pipe, not the provider stream. A malformed response consumes the exchange.
  acceptRetirement(frame: string): StatusRetirement {
    if (this.used) throw new Error('Status control unavailable')
    this.used = true
    if (!this.sent) throw new Error('Status control unavailable')
    if (Buffer.byteLength(frame) > MAX_STATUS_CONTROL_FRAME_BYTES || !frame.endsWith('\n') || frame.indexOf('\n') !== frame.length - 1)
      throw new Error('Invalid status control frame')
    let parsed: unknown
    try { parsed = JSON.parse(frame) } catch { throw new Error('Invalid status control frame') }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid status control frame')
    const value = parsed as Record<string, unknown>
    const expectedKeys = ['version', 'kind', 'peer', ...keys].sort()
    if (JSON.stringify(value) !== frame.slice(0, -1) || Object.keys(value).sort().join('|') !== expectedKeys.join('|') || value.version !== 1 ||
        (value.kind !== 'Drained' && value.kind !== 'Quarantined') || value.peer !== this.peer ||
        !keys.every(key => value[key] === this.binding[key])) throw new Error('Invalid status control frame')
    return Object.freeze({ ...this.binding, kind: value.kind })
  }
}
