import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import * as config from '@craft-agent/shared/config'
import { RPC_CHANNELS, type LlmModelRefreshResult } from '@craft-agent/shared/protocol'
import { initModelRefreshService } from '@craft-agent/server-core/model-fetchers'
import type { ModelDefinition } from '@craft-agent/shared/config/models'
import type { HandlerFn, RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { registerLlmConnectionsHandlers } from './llm-connections'

const connection = {
  slug: 'fixture-pi',
  name: 'Fixture Pi',
  providerType: 'pi',
  authType: 'api_key',
  piAuthProvider: 'openrouter',
  modelSelectionMode: 'userDefined3Tier',
  models: ['pi/saved-best', 'pi/saved-balanced', 'pi/saved-fast'],
  defaultModel: 'pi/saved-best',
  createdAt: 1,
} satisfies config.LlmConnection

const spies: Array<{ mockRestore(): void }> = []

beforeEach(() => {
  spies.push(spyOn(config, 'getLlmConnection').mockImplementation(slug => slug === connection.slug ? connection : null))
})

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
})

function harness(source?: LlmModelRefreshResult['source']) {
  const pushed: string[] = []
  const handlers = new Map<string, HandlerFn>()
  const server: RpcServer = {
    handle(channel, handler) { handlers.set(channel, handler) },
    push(channel) { pushed.push(channel) },
    async invokeClient() { return undefined },
    hasClientCapability() { return false },
    findClientsWithCapability() { return [] },
  }
  const refresh = mock(async (_slug: string) => source ? { source } : undefined)
  const choices = mock((_slug: string): ModelDefinition[] => [{
    id: 'pi/new-fixture-model',
    name: 'New fixture model',
    shortName: 'Fixture',
    description: '',
    provider: 'pi',
    contextWindow: 123_000,
    supportsThinking: true,
  }])
  Object.assign(initModelRefreshService(async () => ({})), { refreshNow: refresh, getPiModelChoices: choices })
  registerLlmConnectionsHandlers(server, { platform: {} } as HandlerDeps)
  const call = (channel: string, ...args: unknown[]) => handlers.get(channel)!({
    clientId: 'fixture', workspaceId: null, webContentsId: null,
  }, ...args)
  return { call, choices, pushed, refresh }
}

describe('Pi model refresh RPC', () => {
  it.each(['live', 'cached', 'bundled', 'preserved'] as const)('reports %s and reloads connected pickers', async source => {
    const { call, pushed, refresh } = harness(source)
    expect(await call(RPC_CHANNELS.llmConnections.REFRESH_MODELS, connection.slug)).toEqual({ success: true, source })
    expect(refresh).toHaveBeenCalledWith(connection.slug)
    expect(pushed).toEqual([RPC_CHANNELS.llmConnections.CHANGED])
  })

  it('reports unavailable discovery as a failure and never refreshes an unknown slug', async () => {
    const { call, pushed, refresh } = harness('unavailable')
    expect(await call(RPC_CHANNELS.llmConnections.REFRESH_MODELS, connection.slug)).toMatchObject({ success: false, source: 'unavailable' })
    expect(await call(RPC_CHANNELS.llmConnections.REFRESH_MODELS, 'unknown')).toMatchObject({ success: false })
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(pushed).toEqual([])
  })

  it('retains the untyped RPC response for a legacy model service', async () => {
    const { call, pushed } = harness()
    expect(await call(RPC_CHANNELS.llmConnections.REFRESH_MODELS, connection.slug)).toEqual({ success: true })
    expect(pushed).toEqual([])
  })

  it('reports a rejected refresh without returning provider diagnostics', async () => {
    const { call, pushed, refresh } = harness()
    refresh.mockRejectedValue(new Error('Synthetic provider diagnostic'))
    expect(await call(RPC_CHANNELS.llmConnections.REFRESH_MODELS, connection.slug)).toEqual({
      success: false, error: 'Model refresh failed',
    })
    expect(pushed).toEqual([])
  })

  it('returns a refreshed choice for the matching connection and uses bundled choices otherwise', async () => {
    const { call, choices } = harness('preserved')
    const models = RPC_CHANNELS.pi.GET_PROVIDER_MODELS
    expect(await call(models, connection.piAuthProvider, connection.slug)).toEqual({
      models: [expect.objectContaining({ id: 'pi/new-fixture-model', contextWindow: 123_000, reasoning: true })],
      totalCount: 1,
    })
    expect(choices).toHaveBeenCalledWith(connection.slug)
    choices.mockClear()
    const bundled = await call(models, 'anthropic')
    expect(bundled.totalCount).toBeGreaterThan(0)
    expect(await call(models, 'anthropic', connection.slug)).toEqual(bundled)
    expect(await call(models, 'anthropic', 'unknown')).toEqual(bundled)
    expect(choices).not.toHaveBeenCalled()

    choices.mockReturnValue([])
    expect(await call(models, connection.piAuthProvider, connection.slug))
      .toEqual(await call(models, connection.piAuthProvider))
  })
})
