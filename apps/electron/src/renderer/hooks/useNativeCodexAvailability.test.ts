import { describe, expect, test } from 'bun:test'
import { canSelectNativeCodex, watchNativeCodexAvailability } from './useNativeCodexAvailability'

const connected = (workspace: string | undefined, attachment?: string) => ({ status: 'connected', url: 'ws://example.test', nativeSetupWorkspaceId: workspace, nativeSetupAttachment: attachment } as const)
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0))

describe('workspace host Codex availability', () => {
  test('legacy and explicit availability permit selection; all other states remain blocked', () => {
    for (const state of ['legacy', 'available'] as const) expect(canSelectNativeCodex(state)).toBe(true)
    for (const state of ['pending', 'unknown', 'unavailable-windows', 'unavailable-macos'] as const) expect(canSelectNativeCodex(state)).toBe(false)
  })
  test('requires an explicit positive witness and retains macOS refusal on the same attachment', async () => {
    let event: (s: any) => void = () => {}
    let reply: any = { node: 'v1', nativeCodexExecution: 'available' }
    const seen: string[] = []
    const api = {
      getTransportConnectionState: () => new Promise<any>(() => {}),
      onTransportConnectionStateChanged: (cb: any) => { event = cb; return () => {} },
      getWorkspaceHostVersions: async () => reply,
      getInitialHostVersions: async () => ({ node: 'v1' }),
    }
    let stop = watchNativeCodexAvailability(api as any, 'witness-workspace', false, s => seen.push(s))
    event(connected('witness-workspace', 'linux')); await tick(); expect(seen.at(-1)).toBe('available')
    reply = { node: 'v1', nativeCodexExecution: 'future' }
    event(connected('witness-workspace', 'unknown')); await tick(); expect(seen.at(-1)).toBe('unknown')
    reply = { node: 'v1', nativeCodexExecution: undefined }
    event(connected('witness-workspace', 'undefined')); await tick(); expect(seen.at(-1)).toBe('unknown')
    reply = {}
    event(connected('witness-workspace', 'malformed')); await tick(); expect(seen.at(-1)).toBe('unknown')
    reply = { node: 'v1', nativeCodexExecution: 'unavailable-macos' }
    event(connected('witness-workspace', 'mac')); await tick(); expect(seen.at(-1)).toBe('unavailable-macos')
    stop()
    reply = { node: 'v1' }
    stop = watchNativeCodexAvailability(api as any, 'witness-workspace', false, s => seen.push(s))
    event(connected('witness-workspace', 'mac')); await tick(); expect(seen.at(-1)).toBe('unavailable-macos')
    stop()
  })
  test('ignores an initial state overtaken by a connection event and rejects retired replies', async () => {
    const initial = Promise.withResolvers<any>()
    const first = Promise.withResolvers<any>()
    const second = Promise.withResolvers<any>()
    let event: (s: any) => void = () => {}
    const calls: string[] = []
    const seen: string[] = []
    const stop = watchNativeCodexAvailability({
      getTransportConnectionState: () => initial.promise,
      onTransportConnectionStateChanged: (cb: (s: any) => void) => { event = cb; return () => {} },
      getWorkspaceHostVersions: (token: string) => { calls.push(token); return token === 'one' ? first.promise : second.promise },
      getInitialHostVersions: async () => ({ node: 'v1' } as any),
    } as any, 'a', false, s => seen.push(s))
    event(connected('a', 'one')); await tick()
    event(connected('a', 'two')); await tick()
    initial.resolve(connected('a', 'old'))
    second.resolve({ node: 'v1', nativeCodexExecution: 'unavailable-windows' }); await tick()
    first.resolve({}); await tick()
    expect(calls).toEqual(['one', 'two'])
    expect(seen.at(-1)).toBe('unavailable-windows')
    stop()
  })

  test('requires matching workspace attachment; pre-workspace lookup needs explicit confirmation', async () => {
    let event: (s: any) => void = () => {}
    const calls: string[] = [], seen: string[] = []
    const api = {
      getTransportConnectionState: () => new Promise<any>(() => {}),
      onTransportConnectionStateChanged: (cb: any) => { event = cb; return () => {} },
      getWorkspaceHostVersions: async (token: string) => { calls.push(token); return { node: 'v1' } },
      getInitialHostVersions: async () => { calls.push('initial'); return { node: 'v1', nativeCodexExecution: 'unavailable-windows' } },
    }
    let stop = watchNativeCodexAvailability(api as any, 'a', false, s => seen.push(s))
    event(connected('b', 'wrong')); await tick()
    expect(calls).toEqual([]); expect(seen.at(-1)).toBe('pending')
    stop()
    stop = watchNativeCodexAvailability(api as any, null, false, s => seen.push(s))
    event(connected(undefined)); await tick(); expect(calls).toEqual([]); stop()
    stop = watchNativeCodexAvailability(api as any, null, true, s => seen.push(s))
    event(connected(undefined)); await tick(); expect(calls).toEqual(['initial']); expect(seen.at(-1)).toBe('unavailable-windows'); stop()
  })

  test('an omitted capability on the initial host is not an attached legacy witness', async () => {
    let event: (s: any) => void = () => {}
    const seen: string[] = []
    const stop = watchNativeCodexAvailability({
      getTransportConnectionState: () => new Promise<any>(() => {}),
      onTransportConnectionStateChanged: (cb: any) => { event = cb; return () => {} },
      getWorkspaceHostVersions: async () => ({ node: 'v1' }),
      getInitialHostVersions: async () => ({ node: 'v1' }),
    } as any, null, true, s => seen.push(s))
    event(connected(undefined)); await tick()
    expect(seen.at(-1)).toBe('unknown')
    stop()
  })

  test('legacy replies retain the selection path, failures stay disabled, and disconnect retires in-flight replies', async () => {
    const pending = Promise.withResolvers<any>()
    let event: (s: any) => void = () => {}
    let attempt = 0
    const seen: string[] = []
    const stop = watchNativeCodexAvailability({
      getTransportConnectionState: () => new Promise<any>(() => {}),
      onTransportConnectionStateChanged: (cb: (s: any) => void) => { event = cb; return () => {} },
      getWorkspaceHostVersions: async () => ++attempt === 1 ? { node: 'v1' } : attempt === 2 ? Promise.reject(new Error('unsupported')) : pending.promise,
      getInitialHostVersions: async () => ({ node: 'v1' } as any),
    } as any, 'a', false, s => seen.push(s))
    event(connected('a', '1')); await tick(); expect(seen.at(-1)).toBe('legacy')
    event(connected('a', '2')); await tick(); expect(seen.at(-1)).toBe('unknown')
    event(connected('a', '3')); await tick(); event({ status: 'disconnected' }); pending.resolve({ node: 'v1', nativeCodexExecution: 'unavailable-windows' }); await tick()
    expect(seen.at(-1)).toBe('pending'); stop()
  })

  test('retains a confirmed Windows refusal for repeated notifications on the same attachment', async () => {
    let event: (s: any) => void = () => {}
    let attempts = 0
    const seen: string[] = []
    const stop = watchNativeCodexAvailability({
      getTransportConnectionState: () => new Promise<any>(() => {}),
      onTransportConnectionStateChanged: (cb: (s: any) => void) => { event = cb; return () => {} },
      getWorkspaceHostVersions: async () => { if (++attempts === 1) return { node: 'v1', nativeCodexExecution: 'unavailable-windows' }; throw Error('failed') },
      getInitialHostVersions: async () => ({ node: 'v1' } as any),
    } as any, 'a', false, s => seen.push(s))
    event(connected('a', 'stable-one')); await tick()
    event(connected('a', 'stable-one')); await tick()
    expect(attempts).toBe(1)
    expect(seen.at(-1)).toBe('unavailable-windows')
    event(connected('a', 'stable-two')); await tick()
    expect(attempts).toBe(2)
    expect(seen.at(-1)).toBe('unknown')
    stop()
  })

  test('retains a refusal across a view remount when the same attachment query fails', async () => {
    let event: (s: any) => void = () => {}
    let attempts = 0
    const seen: string[] = []
    const api = {
      getTransportConnectionState: () => new Promise<any>(() => {}),
      onTransportConnectionStateChanged: (cb: (s: any) => void) => { event = cb; return () => {} },
      getWorkspaceHostVersions: async () => { if (++attempts === 1) return { node: 'v1', nativeCodexExecution: 'unavailable-windows' }; throw Error('failed') },
      getInitialHostVersions: async () => ({ node: 'v1' } as any),
    }
    let stop = watchNativeCodexAvailability(api as any, 'remount-workspace', false, s => seen.push(s))
    event(connected('remount-workspace', 'remount-token')); await tick(); stop()
    stop = watchNativeCodexAvailability(api as any, 'remount-workspace', false, s => seen.push(s))
    event(connected('remount-workspace', 'remount-token')); await tick()
    expect(attempts).toBe(2)
    expect(seen.at(-1)).toBe('unavailable-windows')
    stop()
  })
  test('first-run failure stays disabled and the same route event retries successfully', async () => {
    let event: (s: any) => void = () => {}
    let attempts = 0
    const seen: string[] = []
    const stop = watchNativeCodexAvailability({
      getTransportConnectionState: () => new Promise<any>(() => {}),
      onTransportConnectionStateChanged: (cb: any) => { event = cb; return () => {} },
      getWorkspaceHostVersions: async () => ({ node: 'v1' }),
      getInitialHostVersions: async () => { if (++attempts === 1) throw Error('failed'); return { node: 'v1', nativeCodexExecution: 'available' } },
    } as any, null, true, s => seen.push(s))
    event(connected(undefined)); await tick()
    expect(seen.at(-1)).toBe('unknown')
    event(connected(undefined)); await tick()
    expect(attempts).toBe(2)
    expect(seen.at(-1)).toBe('available')
    stop()
  })

  test('stale attachment failure retries on the next route event and reconnect', async () => {
    let event: (s: any) => void = () => {}
    let attempts = 0
    const seen: string[] = []
    const stop = watchNativeCodexAvailability({
      getTransportConnectionState: () => new Promise<any>(() => {}),
      onTransportConnectionStateChanged: (cb: any) => { event = cb; return () => {} },
      getWorkspaceHostVersions: async () => {
        if (++attempts <= 2) throw Object.assign(new Error('stale'), { code: 'STALE_WORKSPACE_ATTACHMENT' })
        return { node: 'v1', nativeCodexExecution: 'available' }
      },
      getInitialHostVersions: async () => ({ node: 'v1' }),
    } as any, 'stale-workspace', false, s => seen.push(s))
    event(connected('stale-workspace', 'one')); await tick()
    expect(seen.at(-1)).toBe('unknown')
    event(connected('stale-workspace', 'one')); await tick()
    expect(seen.at(-1)).toBe('unknown')
    event({ status: 'disconnected' }); event(connected('stale-workspace', 'two')); await tick()
    expect(attempts).toBe(3)
    expect(seen.at(-1)).toBe('available')
    stop()
  })

})
