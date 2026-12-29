// Fixed CDP functions for the installed, synthetic-only Native Codex candidate.
export async function createNativeFixtureSession(workspaceRoot, stage) {
  const api = window.electronAPI
  await api.deferSetup()
  const connectionSlug = 'chatgpt-codex-native'
  const saved = await api.saveLlmConnection({
    slug: connectionSlug, name: 'Isolated Codex', providerType: 'codex', authType: 'none',
    models: ['codex/gpt-5.4'], defaultModel: 'codex/gpt-5.4', createdAt: Date.now(),
  })
  if (!saved.success) throw new Error('synthetic connection setup failed')
  const workspace = await api.createWorkspace(workspaceRoot, 'Isolated Codex')
  await api.switchWorkspace(workspace.id)
  const session = await api.createSession(workspace.id, {
    name: 'Isolated Codex', llmConnection: connectionSlug, model: 'codex/gpt-5.4',
    workingDirectory: stage, permissionMode: 'safe',
  })
  return { sessionId: session.id, workspaceId: workspace.id, connectionSlug }
}

export async function runNativeFixtureTurn(workspaceId, sessionId, prompt) {
  const api = window.electronAPI
  await api.switchWorkspace(workspaceId)
  let timer
  let unsubscribe
  const done = new Promise(resolve => {
    timer = setTimeout(() => resolve('timeout'), 48_000)
    unsubscribe = api.onSessionEvent(event => {
      if (event.sessionId !== sessionId) return
      if (event.type === 'complete') resolve('completed')
      if (event.type === 'error' || event.type === 'typed_error') resolve('refused')
    })
  })
  try {
    const [, result] = await Promise.all([api.sendMessage(sessionId, prompt), done])
    const messages = (await api.getSessionMessages(sessionId))?.messages ?? []
    return {
      result,
      userPersisted: messages.some(message => message.role === 'user' && message.content === prompt),
      assistantPersisted: messages.some(message => message.role === 'assistant' && message.content === 'Synthetic result'),
    }
  } finally {
    clearTimeout(timer)
    unsubscribe?.()
  }
}
