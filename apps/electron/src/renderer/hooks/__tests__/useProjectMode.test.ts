import { describe, expect, it, mock } from 'bun:test'
import { runStartFresh, runSwitchProvider, unmovedPlatformNames } from '../useProjectMode'

function fakeApi(fail?: string) {
  const replace = mock(async (..._a: unknown[]) => {
    if (fail) throw new Error(fail)
    return {} as never
  })
  const setMode = mock(async (..._a: unknown[]) => ({}) as never)
  return { api: { replaceProjectOrchestrator: replace, setProjectMode: setMode } as never, replace, setMode }
}

describe('runStartFresh (#192)', () => {
  it('asks the server to replace the orchestrator without a connection and without a handoff', async () => {
    const { api, replace, setMode } = fakeApi()
    await runStartFresh(api, 'ws', 'alpha', false)
    expect(replace).toHaveBeenCalledTimes(1)
    expect(replace.mock.calls[0]).toEqual(['ws', 'alpha', { handoff: false }])
    expect(setMode).not.toHaveBeenCalled()
  })

  it('keeps the missing-orchestrator path: nothing to archive or inherit', async () => {
    const { api, replace, setMode } = fakeApi()
    await runStartFresh(api, 'ws', 'alpha', true)
    expect(setMode.mock.calls[0]).toEqual(['ws', 'alpha', 'orchestration', { replaceMissingOrchestrator: true }])
    expect(replace).not.toHaveBeenCalled()
  })

  it('lets a server refusal reach the caller (shown as a toast)', async () => {
    const { api } = fakeApi('The orchestrator is mid-turn')
    await expect(runStartFresh(api, 'ws', 'alpha', false)).rejects.toThrow('mid-turn')
  })
})

describe('runSwitchProvider (#192)', () => {
  it('sends the chosen connection, model and thinking level with a handoff', async () => {
    const { api, replace } = fakeApi()
    await runSwitchProvider(api, 'ws', 'alpha', { llmConnection: 'codex', model: 'gpt-x', thinkingLevel: 'high' })
    expect(replace.mock.calls[0]).toEqual(['ws', 'alpha', { llmConnection: 'codex', model: 'gpt-x', thinkingLevel: 'high', handoff: true }])
  })

  it('lets a refusal (running delegations) reach the caller', async () => {
    const { api } = fakeApi('Project has 2 running delegations')
    await expect(runSwitchProvider(api, 'ws', 'alpha', { llmConnection: 'c', model: 'm', thinkingLevel: 'low' })).rejects.toThrow('running delegations')
  })
})

describe('unmovedPlatformNames', () => {
  it('returns no warning names for absent or empty platforms', () => {
    expect(unmovedPlatformNames()).toEqual([])
    expect(unmovedPlatformNames([])).toEqual([])
  })
  it('maps known names, removes duplicates and preserves unknown ids', () => {
    expect(unmovedPlatformNames(['telegram', 'whatsapp', 'lark', 'telegram', 'other'])).toEqual(['Telegram', 'WhatsApp', 'Lark', 'other'])
  })
})
