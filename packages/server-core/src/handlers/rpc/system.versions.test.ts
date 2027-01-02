import { expect, test } from 'bun:test'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { registerSystemCoreHandlers } from './system'

test('versions reports native Codex availability from the workspace host', async () => {
  const handlers = new Map<string, (...args: any[]) => any>()
  registerSystemCoreHandlers({ handle: (channel: string, handler: (...args: any[]) => any) => handlers.set(channel, handler) } as never, { platform: {} } as never)
  const versions = handlers.get(RPC_CHANNELS.system.VERSIONS)!
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!
  try {
    for (const [platform, expected] of [
      ['win32', 'unavailable-windows'], ['linux', 'available'],
      ['darwin', 'unavailable-macos'], ['freebsd', 'unknown'],
    ] as const) {
      Object.defineProperty(process, 'platform', { value: platform, configurable: true })
      const result = await versions({ workspaceId: 'test' })
      expect(result.node).toBe(process.versions.node)
      expect(result.nativeCodexExecution).toBe(expected)
    }
  } finally {
    Object.defineProperty(process, 'platform', original)
  }
})
