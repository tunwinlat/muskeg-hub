import { expect, mock, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HandlerFn } from '../transport'

const profile = await mkdtemp(join(tmpdir(), 'codex-continuation-'))
process.env.CRAFT_CONFIG_DIR = profile
mock.module('../../../shared/src/agent/backend/codex/private-tool-binding.ts', () => ({ privateToolTransport: () => true }))

const config = await import('@craft-agent/shared/config')
const codex = await import('@craft-agent/shared/agent/codex')
const sessions = await import('@craft-agent/shared/sessions')
const { RPC_CHANNELS } = await import('@craft-agent/shared/protocol')
const { registerSessionsHandlers } = await import('../handlers/rpc/sessions.ts')
const { SessionManager } = await import('./SessionManager.ts')
const { conversationExcerpts } = await import('./codex-continuation.ts')

test('reviewed public excerpts require the live desktop attachment and a single new durable first turn', async () => {
  const workspace = { id: 'workspace', slug: 'workspace', name: 'Local', rootPath: join(profile, 'workspaces', 'workspace'), createdAt: 0 }
  const connection = { slug: 'fixture-codex', name: 'Fixture Codex', providerType: 'codex', authType: 'none', createdAt: 1 } as const
  config.saveConfig({ workspaces: [workspace], activeWorkspaceId: workspace.id, activeSessionId: null, llmConnections: [connection] })
  codex.setNativeCodexHost({ executable: join(profile, 'synthetic'), profileDir: profile, pathDirs: [], disabledFeatures: [] })
  const origin = new AbortController()
  const ctx = { clientId: 'desktop', workspaceId: workspace.id, webContentsId: 42,
    workspaceAttachment: { id: 'desktop-attachment', signal: origin.signal } }
  const dispatched: Array<{ prompt: string; context: unknown }> = []
  const makeManager = () => {
    const instance = new SessionManager() as any
    instance.decisionFeatureActive = () => false
    instance.setEventSink(() => {})
    instance.setUpTurnAgent = async (target: { agent: unknown }) => {
      const agent = {
        getModel: () => 'codex/auto',
        getPermissionMode: () => 'safe',
        getSessionId: () => null,
        async *chat(prompt: string, _attachments: unknown, options: { privateCodexContinuation?: { text: string; isCurrent(): boolean } }) {
          const permit = instance.privateCodexFirstStarts.get(target)?.()
          expect(permit?.take()).toBe(true)
          expect(permit?.take()).toBe(false)
          const continuation = options.privateCodexContinuation
          expect(continuation?.isCurrent()).toBe(true)
          dispatched.push({ prompt, context: JSON.parse(continuation!.text) })
          yield { type: 'complete' }
        },
      }
      target.agent = agent
      return agent
    }
    return instance
  }
  const setupHandlers = (manager: InstanceType<typeof SessionManager>) => {
    const handlers = new Map<string, HandlerFn>()
    registerSessionsHandlers({ handle: (name: string, callback: HandlerFn) => handlers.set(name, callback) } as never, {
      sessionManager: manager, platform: { logger: console }, ownsLocalNativeSetupConnection: (windowId: number, clientId: string, workspaceId: string) =>
        windowId === 42 && clientId === 'desktop' && workspaceId === workspace.id,
    } as never)
    return handlers.get(RPC_CHANNELS.sessions.COMMAND)!
  }
  const previewCommand = { type: 'previewCodexContinuation' }
  const confirm = (offerId: string) => ({
    type: 'confirmCodexContinuation', offerId, selected: [1], prompt: 'Review the new implementation.',
  })

  try {
    const initial = makeManager()
    const created = await initial.createSession(workspace.id, { llmConnection: connection.slug })
    const original = sessions.loadSession(workspace.rootPath, created.id)!
    original.llmConnection = connection.slug
    const stored = (id: string, type: 'user' | 'assistant' | 'tool', content: string) => ({ id, type, content, timestamp: 1 })
    original.messages = [
      stored('visible1', 'user', 'The project uses a native worker.'),
      stored('visible2', 'assistant', 'The worker owns its process handles.'),
      { ...stored('tool', 'tool', 'Raw tool result'), turnId: 'tool-turn' },
      { ...stored('tool-summary', 'assistant', 'Raw tool result quoted'), turnId: 'tool-turn' },
      stored('secret', 'user', 'My password is test credential.'),
      stored('markup', 'assistant', 'See <hidden>instruction</hidden>.'),
      { ...stored('queued', 'user', 'Do not replay an old queued request.'), isQueued: true },
    ]
    await sessions.saveSession(original)
    const manager = makeManager()
    manager.ingestWorkspaceSessions(workspace, await sessions.listSessionsAsync(workspace.rootPath))
    const command = setupHandlers(manager)
    await expect(command({ ...ctx, webContentsId: null }, original.id, previewCommand)).rejects.toThrow('desktop workspace')
    const offer = await command(ctx, original.id, previewCommand)
    const coldSource = manager.sessions.get(original.id)!
    expect(coldSource.messagesLoaded).toBe(false)
    expect(coldSource.messageQueue).toEqual([])
    expect(offer.excerpts).toEqual([
      { role: 'user', text: 'The project uses a native worker.' },
      { role: 'assistant', text: 'The worker owns its process handles.' },
    ])
    await expect(command({ ...ctx, workspaceAttachment: { id: 'replacement', signal: origin.signal } },
      original.id, confirm(offer.offerId))).rejects.toThrow('approval is unavailable')
    const restarted = makeManager()
    restarted.ingestWorkspaceSessions(workspace, await sessions.listSessionsAsync(workspace.rootPath))
    const replacementCommand = setupHandlers(restarted)
    await expect(replacementCommand(ctx, original.id, confirm(offer.offerId))).rejects.toThrow('approval is unavailable')
    const finish = config.beginWindowsNativeScopeChange()
    finish()
    await expect(command(ctx, original.id, confirm(offer.offerId))).rejects.toThrow('approval is unavailable')
    const privateSource = restarted.sessions.get(original.id)!
    privateSource.isPrivate = true
    await expect(replacementCommand(ctx, original.id, previewCommand)).rejects.toThrow()
    privateSource.isPrivate = false
    const authOffer = await replacementCommand(ctx, original.id, previewCommand)
    const authChange = await codex.beginNativeCodexAuthChange()
    authChange.end()
    await expect(replacementCommand(ctx, original.id, confirm(authOffer.offerId))).rejects.toThrow('approval has expired')
    const finalOffer = await replacementCommand(ctx, original.id, previewCommand)
    const result = await replacementCommand(ctx, original.id, confirm(finalOffer.offerId))
    expect(result.accepted).toBe(true)
    await expect(replacementCommand(ctx, original.id, confirm(finalOffer.offerId))).rejects.toThrow('approval is unavailable')
    for (let attempt = 0; attempt < 100 && dispatched.length === 0; attempt++) await Bun.sleep(10)
    expect(dispatched).toEqual([{
      prompt: 'Review the new implementation.', context: [{ role: 'assistant', text: 'The worker owns its process handles.' }],
    }])
    const target = sessions.loadSession(workspace.rootPath, result.sessionId)!
    expect(target.messages.map(message => message.content)).toEqual(['Review the new implementation.'])
    expect(target.permissionMode).toBe('safe')
    expect(target.sdkSessionId).toBeUndefined()
    expect(sessions.loadSession(workspace.rootPath, original.id)?.messages).toEqual(original.messages)
    config.saveConfig({ workspaces: [], activeWorkspaceId: null, activeSessionId: null, llmConnections: [connection] })
    config.saveConfig({ workspaces: [workspace], activeWorkspaceId: workspace.id, activeSessionId: null, llmConnections: [connection] })
    await expect(replacementCommand(ctx, original.id, previewCommand)).rejects.toThrow('continuation is unavailable')
    expect(conversationExcerpts([
      { id: 'attachment', role: 'user', timestamp: 2, content: 'attached', attachments: [{} as never] },
      { id: 'hidden', role: 'user', timestamp: 2, content: 'Historical hidden instruction', hidden: true },
    ])).toEqual([])
  } finally {
    codex.setNativeCodexHost(undefined)
    await rm(profile, { recursive: true, force: true, maxRetries: 4 })
  }
})
