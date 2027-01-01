import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { NativeTransport } from './transport.ts'
import type { NativeAdapter } from './types.ts'

// The launcher owns the path inside its isolation boundary; it may differ from
// both the host's temporary directory and the child's initial process cwd.
export async function probeManagedProtocol(
  host: { child: ChildProcessWithoutNullStreams; cwd: string },
  adapter: NativeAdapter,
  signal: AbortSignal,
  retire: (child: ChildProcessWithoutNullStreams) => void,
): Promise<void> {
  const { child, cwd } = host
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
  const rpc = new NativeTransport(child, cwd)
  const cancel = () => { rpc.close(); retire(child) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    signal.throwIfAborted()
    const status = await Promise.race([adapter.status(rpc), rpc.closed.then(reason => { throw reason })])
    signal.throwIfAborted()
    if (status.state !== 'signed-out' && status.state !== 'connected') throw new Error('Unsupported native runtime protocol')
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
    await closed
  }
}
