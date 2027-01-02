import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import type { NativeRpc } from './types.ts'

const LIMIT = 10 * 1024 * 1024
type Pending = { resolve(value: unknown): void; reject(error: Error): void }

/** Owned protocol pipes; closure ends authority to accept provider replies. */
export interface NativeProtocolConnection {
  stdin: Writable
  stdout: Readable
  stderr: Readable
  closed: Promise<unknown>
}

/** Keep the admission lease on failed or unavailable drain evidence. */
export function retainUntilDrain(drained: Promise<boolean>, release: () => void): void {
  void drained.then(verified => { if (verified) release() }, () => { /* Quarantine the lease. */ })
}

/** Linux child exit ends protocol authority; resource release still waits for close. */
export function childProtocolConnection(child: ChildProcessWithoutNullStreams): NativeProtocolConnection {
  const closed = new Promise<void>(resolve => {
    child.once('error', () => resolve())
    child.once('exit', () => resolve())
  })
  return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, closed }
}

/** One stdio connection per operation. Never log provider output, including stderr. */
export class NativeTransport implements NativeRpc {
  private readonly child: NativeProtocolConnection
  private sequence = 0
  private pending = new Map<number, Pending>()
  private notification?: Parameters<NativeRpc['onNotification']>[0]
  private incoming?: Parameters<NativeRpc['onRequest']>[0]
  private ended = false
  private buffer = ''
  private bytes = 0
  private inbound = new Set<number | string>()
  private finish!: (reason: Error) => void
  readonly closed = new Promise<Error>(resolve => { this.finish = resolve })

  constructor(connection: NativeProtocolConnection | ChildProcessWithoutNullStreams, readonly cwd: string,
    private readonly authorize?: () => boolean, private readonly onRevoked?: () => void) {
    const child = 'closed' in connection ? connection : childProtocolConnection(connection)
    this.child = child
    const close = () => this.close()
    void child.closed.then(close, close)
    child.stdin.on('error', close)
    child.stderr.on('error', close).resume()
    child.stdout.on('error', close).once('end', close)
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      try {
        const parts = chunk.split('\n')
        for (const [index, part] of parts.entries()) {
          if (this.ended) return
          this.bytes += Buffer.byteLength(part)
          if (this.bytes > LIMIT) return close()
          this.buffer += part
          if (index === parts.length - 1) break
          if (this.buffer.trim()) this.receive(JSON.parse(this.buffer))
          this.buffer = ''
          this.bytes = 0
        }
      } catch { close() }
    })
  }

  close() {
    if (this.ended) return
    this.ended = true
    const reason = new Error('Native agent connection closed')
    this.finish(reason)
    for (const p of this.pending.values()) p.reject(reason)
    this.inbound.clear()
    this.notification = this.incoming = undefined
  }

  onNotification(fn: Parameters<NativeRpc['onNotification']>[0]) { this.notification = fn }
  onRequest(fn: Parameters<NativeRpc['onRequest']>[0]) { this.incoming = fn }

  private current(): boolean {
    if (this.ended) return false
    try { if (!this.authorize || this.authorize()) return true } catch { /* Fail closed. */ }
    this.close()
    this.onRevoked?.()
    return false
  }

  private send(payload: object) {
    if (!this.current()) throw new Error('Native agent disconnected')
    const frame = JSON.stringify({ jsonrpc: '2.0', ...payload })
    if (Buffer.byteLength(frame) > LIMIT || this.child.stdin.writableLength > LIMIT) {
      throw new Error('Native agent message limit exceeded')
    }
    if (!this.current()) throw new Error('Native agent disconnected')
    this.child.stdin.write(frame + '\n')
  }

  notify(method: string, params: unknown) { this.send({ method, params }) }

  request<T = any>(method: string, params: unknown, timeoutMs = 60_000): Promise<T> {
    const id = ++this.sequence
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('Native agent request timed out'))
      }, timeoutMs)
      const done = () => { clearTimeout(timer); this.pending.delete(id) }
      this.pending.set(id, {
        resolve(value) { done(); resolve(value as T) },
        reject(error) { done(); reject(error) },
      })
      try { this.send({ method, params, id }) }
      catch { done(); reject(new Error('Cannot send native agent request')) }
    })
  }

  private receive(msg: any) {
    if (!this.current()) return
    if (msg?.jsonrpc !== '2.0') return this.close()
    const { method, params, id, error } = msg
    if (typeof method === 'string') {
      if (id === undefined) return this.notification?.(method, params)
      if ((typeof id !== 'string' && !Number.isSafeInteger(id)) ||
          this.inbound.has(id) || this.inbound.size >= 64) return this.close()
      this.inbound.add(id)
      const respond = (reply: object) => {
        if (!this.ended && this.inbound.delete(id)) this.send({ id, ...reply })
      }
      const handler = this.incoming
      if (!handler) return respond({ error: { code: -32601, message: 'Unsupported request' } })
      void Promise.resolve().then(() => this.current() ? handler(method, params) : null).then(
        result => respond({ result: result ?? null }),
        () => respond({ error: { code: -32603, message: 'Request refused' } }),
      ).catch(() => this.close())
      return
    }
    const pending = this.pending.get(id)
    if (!pending) return
    if (error && Number.isInteger(error.code) && !('result' in msg)) {
      const reason = Object.assign(new Error('Native agent request failed'), { code: error.code })
      Object.defineProperty(reason, 'data', { value: error.data })
      pending.reject(reason)
    } else if ('result' in msg && !('error' in msg)) pending.resolve(msg.result)
    else this.close()
  }
}
