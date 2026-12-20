import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createProject, loadProject, updateProject } from '@craft-agent/shared/projects'
import type { CreateSessionOptions } from '@craft-agent/shared/protocol'
import {
  OrchestrationError,
  ProjectOrchestration,
  type OrchestrationSessionLike,
  type OrchestratorSettings,
  type ReplaceOrchestratorChoice,
} from './orchestration'

// `ProjectOrchestration.replaceOrchestrator` against a stub host: the preconditions, the one-step
// switch, the rollback and the serialization with `setMode`. The end-to-end behaviour on a real
// SessionManager is in replace-orchestrator.isolated.ts.

const WS = 'ws_test'

describe('ProjectOrchestration.replaceOrchestrator', () => {
  let root: string
  let sessions: Map<string, OrchestrationSessionLike>
  let settings: Map<string, OrchestratorSettings>
  let created: CreateSessionOptions[]
  let calls: string[]
  let busy: string | null
  let failCreate: Error | undefined
  let failValidate: string | undefined
  let validated: Array<{ llmConnection?: string; model?: unknown; thinkingLevel?: unknown }>
  let moved: Array<[string, string]>
  let handoffs: Array<[string, string, string]>
  let roleChanged: string[]
  let replacing: string[]
  let gate: Promise<void> | undefined
  let orch: ProjectOrchestration

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'replace-orchestrator-'))
    sessions = new Map()
    settings = new Map()
    created = []
    calls = []
    busy = null
    failCreate = undefined
    failValidate = undefined
    validated = []
    moved = []
    handoffs = []
    roleChanged = []
    replacing = []
    gate = undefined
    orch = new ProjectOrchestration({
      getSession: id => sessions.get(id),
      createSession: async (workspaceId, options) => {
        await gate
        calls.push('create')
        if (failCreate) throw failCreate
        created.push(options)
        const id = `orch_new_${created.length}`
        sessions.set(id, { id, name: options.name, workspaceId, projectId: options.projectId })
        return { id }
      },
      setOrchestratorName: () => {},
      orchestratorRoleChanged: id => { roleChanged.push(id) },
      replacement: {
        listSessions: () => sessions.values(),
        settingsOf: id => settings.get(id) ?? {},
        validateChoice: (_ws, choice) => {
          validated.push(choice)
          if (failValidate) throw new OrchestrationError(failValidate)
        },
        busyReason: () => busy,
        archiveSession: async id => { calls.push(`archive:${id}`); sessions.get(id)!.isArchived = true },
        unarchiveSession: async id => { calls.push(`unarchive:${id}`); sessions.get(id)!.isArchived = false },
        adoptChildren: async (_ws, oldId, newId) => { moved.push([oldId, newId]); return ['child'] },
        recordHandoff: async (oldId, newId, name) => { handoffs.push([oldId, newId, name]); return true },
        setReplacing: (id, on) => { replacing.push(`${on ? 'on' : 'off'}:${id}`) },
      },
    })
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  /** A project in orchestration mode whose orchestrator `orch_old` exists, with the settings it ran on. */
  const orchestrating = (name = 'Atlas', old: OrchestratorSettings = { permissionMode: 'ask', llmConnection: 'claude', model: 'opus', thinkingLevel: 'high' }) => {
    const p = createProject(root, { name })
    updateProject(root, p.slug, { mode: 'orchestration', orchestratorSessionId: 'orch_old' })
    sessions.set('orch_old', { id: 'orch_old', name: `${name} · Orchestrator`, workspaceId: WS, projectId: p.id })
    settings.set('orch_old', old)
    return p
  }
  const replace = (slug: string, choice?: ReplaceOrchestratorChoice) => orch.replaceOrchestrator(WS, root, slug, choice)
  /** Nothing was changed: project config, old orchestrator and session store are as they were. */
  const untouched = (slug: string) => {
    expect(loadProject(root, slug)!.config.orchestratorSessionId).toBe('orch_old')
    expect(sessions.get('orch_old')!.isArchived).toBeFalsy()
    expect(created).toEqual([])
    expect(calls).toEqual([])
    expect(moved).toEqual([])
  }

  it('moves messaging after the project update while replacement is locked', async () => {
    const p = orchestrating()
    let binding = 'orch_old'
    const host = (orch as any).host.replacement
    host.messagingPlatforms = () => ['telegram']
    host.moveMessagingBindings = (_ws: string, oldId: string, newId: string) => {
      expect(loadProject(root, p.slug)!.config.orchestratorSessionId).toBe(newId)
      expect(replacing).toEqual(['on:orch_old'])
      expect(binding).toBe(oldId)
      binding = newId
      return { unmovedPlatforms: [] }
    }
    const result = await replace(p.slug)
    expect(binding).toBe('orch_new_1')
    expect(result.unmovedMessagingPlatforms).toBeUndefined()
  })

  it('reports failed moves, and cleans up when the hook throws', async () => {
    const p = orchestrating()
    let binding: string | null = 'orch_old'
    const host = (orch as any).host.replacement
    host.messagingPlatforms = () => ['telegram', 'telegram']
    host.moveMessagingBindings = (_ws: string, _oldId: string, newId: string | null) => {
      if (newId) throw new Error('move failed')
      binding = null
      return { unmovedPlatforms: ['telegram'] }
    }
    const result = await replace(p.slug)
    expect(result.orchestratorSessionId).toBe('orch_new_1')
    expect(result.unmovedMessagingPlatforms).toEqual(['telegram'])
    expect(binding).toBeNull()
    expect((loadProject(root, p.slug)!.config as any).unmovedMessagingPlatforms).toBeUndefined()
  })

  it('does not touch messaging if session creation fails', async () => {
    const p = orchestrating()
    let called = false
    ;(orch as any).host.replacement.moveMessagingBindings = () => { called = true; return { unmovedPlatforms: [] } }
    failCreate = new Error('create failed')
    await expect(replace(p.slug)).rejects.toThrow('create failed')
    expect(called).toBe(false)
  })

  it('does not touch messaging if updating the project fails', async () => {
    const p = orchestrating()
    const host = (orch as any).host
    const create = host.createSession
    let called = false
    host.replacement.moveMessagingBindings = () => { called = true; return { unmovedPlatforms: [] } }
    const configPath = join(root, 'projects', p.slug, 'config.json')
    host.createSession = async (...args: any[]) => {
      const created = await create(...args)
      renameSync(configPath, `${configPath}.saved`)
      return created
    }
    try {
      await expect(replace(p.slug)).rejects.toThrow()
      expect(called).toBe(false)
      expect(sessions.get('orch_old')!.isArchived).toBe(false)
    } finally {
      renameSync(`${configPath}.saved`, configPath)
    }
  })

  it('switch provider: archives the old chat, creates the new one with the chosen settings and points the project at it', async () => {
    const p = orchestrating()
    const config = await replace(p.slug, { llmConnection: 'codex', model: 'codex/gpt', thinkingLevel: 'low' })
    expect(config.orchestratorSessionId).toBe('orch_new_1')
    expect(loadProject(root, p.slug)!.config).toMatchObject({ mode: 'orchestration', orchestratorSessionId: 'orch_new_1' })
    expect(calls).toEqual(['archive:orch_old', 'create'])
    expect(sessions.get('orch_old')!.isArchived).toBe(true)
    expect(created).toHaveLength(1)
    expect(created[0]).toMatchObject({
      name: 'Atlas · Orchestrator', projectId: p.id, codingMode: false,
      permissionMode: 'ask', llmConnection: 'codex', model: 'codex/gpt', thinkingLevel: 'low',
    })
    // The user's choice is validated against the connection it is for
    expect(validated).toEqual([{ llmConnection: 'codex', model: 'codex/gpt', thinkingLevel: 'low' }])
    expect(moved).toEqual([['orch_old', 'orch_new_1']])
    expect(roleChanged).toContain('orch_new_1')
    expect(roleChanged).toContain('orch_old')
  })

  it('switch provider without a model does not carry the old connection\'s model over, but keeps the thinking level', async () => {
    const p = orchestrating()
    await replace(p.slug, { llmConnection: 'codex' })
    expect(created[0]!.model).toBeUndefined()
    expect(created[0]).toMatchObject({ llmConnection: 'codex', thinkingLevel: 'high' })
  })

  it('"switching" to the same connection keeps the model', async () => {
    const p = orchestrating()
    await replace(p.slug, { llmConnection: 'claude' })
    expect(created[0]).toMatchObject({ llmConnection: 'claude', model: 'opus' })
  })

  it('start fresh inherits the previous orchestrator\'s connection, model, thinking level and mode', async () => {
    const p = orchestrating()
    await replace(p.slug)
    expect(created[0]).toMatchObject({ llmConnection: 'claude', model: 'opus', thinkingLevel: 'high', permissionMode: 'ask', projectId: p.id })
    expect(loadProject(root, p.slug)!.config.orchestratorSessionId).toBe('orch_new_1')
    // The inherited connection must still exist, so it is checked too
    expect(validated[0]!.llmConnection).toBe('claude')
  })

  it('start fresh on a workspace-default orchestrator pins nothing it did not have', async () => {
    const p = orchestrating('Atlas', {})
    await replace(p.slug)
    expect(created[0]!.llmConnection).toBeUndefined()
    expect(created[0]!.model).toBeUndefined()
    expect(created[0]!.permissionMode).toBeUndefined()
  })

  it('start fresh keeps explicit model/thinking overrides over the inherited ones', async () => {
    const p = orchestrating()
    await replace(p.slug, { model: 'sonnet', thinkingLevel: 'low' })
    expect(created[0]).toMatchObject({ llmConnection: 'claude', model: 'sonnet', thinkingLevel: 'low' })
  })

  it('refuses while a delegation of the project is running, and changes nothing', async () => {
    const p = orchestrating()
    sessions.set('lead', { id: 'lead', workspaceId: WS, projectId: p.id, parentSessionId: 'orch_old', delegation: { status: 'running' } })
    await expect(replace(p.slug, { llmConnection: 'codex' })).rejects.toThrow(/1 running delegation \(lead\)/)
    untouched(p.slug)
    // A finished one does not block
    sessions.get('lead')!.delegation = { status: 'delivered' }
    await replace(p.slug, { llmConnection: 'codex' })
    expect(loadProject(root, p.slug)!.config.orchestratorSessionId).toBe('orch_new_1')
  })

  it('a delegation of another project does not block', async () => {
    const p = orchestrating()
    sessions.set('elsewhere', { id: 'elsewhere', workspaceId: WS, projectId: 'other', delegation: { status: 'running' } })
    await replace(p.slug)
    expect(loadProject(root, p.slug)!.config.orchestratorSessionId).toBe('orch_new_1')
  })

  it('refuses while the orchestrator is busy, before and after archiving it', async () => {
    const p = orchestrating()
    busy = 'The orchestrator is working on a turn right now.'
    await expect(replace(p.slug)).rejects.toThrow(/working on a turn/)
    untouched(p.slug)

    // A message reached the chat while it was being archived: the archive is undone
    let checks = 0
    orch = new ProjectOrchestration({
      getSession: id => sessions.get(id),
      createSession: async () => { throw new Error('must not create') },
      setOrchestratorName: () => {},
      replacement: {
        listSessions: () => sessions.values(),
        settingsOf: () => ({}),
        validateChoice: () => {},
        busyReason: () => (++checks === 1 ? null : 'busy now'),
        archiveSession: async id => { calls.push(`archive:${id}`); sessions.get(id)!.isArchived = true },
        unarchiveSession: async id => { calls.push(`unarchive:${id}`); sessions.get(id)!.isArchived = false },
        adoptChildren: async () => [],
        recordHandoff: async () => false,
        setReplacing: () => {},
      },
    })
    await expect(replace(p.slug)).rejects.toThrow(/busy now/)
    expect(calls).toEqual(['archive:orch_old', 'unarchive:orch_old'])
    expect(sessions.get('orch_old')!.isArchived).toBe(false)
    expect(loadProject(root, p.slug)!.config.orchestratorSessionId).toBe('orch_old')
  })

  it('refuses an unknown project, a standard-mode project, an archived project and a project without an orchestrator', async () => {
    await expect(replace('missing')).rejects.toThrow(/Project not found/)

    const std = createProject(root, { name: 'Std' })
    await expect(replace(std.slug)).rejects.toThrow(/not in orchestration mode/)

    const left = orchestrating('Left')
    updateProject(root, left.slug, { mode: 'standard' })
    await expect(replace(left.slug)).rejects.toThrow(/not in orchestration mode/)

    const archived = orchestrating('Gone')
    updateProject(root, archived.slug, { archivedAt: 1 })
    await expect(replace(archived.slug)).rejects.toThrow(/is archived/)

    const bare = createProject(root, { name: 'Bare' })
    updateProject(root, bare.slug, { mode: 'orchestration' })
    await expect(replace(bare.slug)).rejects.toThrow(/not in orchestration mode/)

    expect(created).toEqual([])
    expect(calls).toEqual([])
    expect(validated).toEqual([])
  })

  it('refuses an orchestrator that can not be loaded and points at the replace path', async () => {
    const p = orchestrating()
    sessions.delete('orch_old')
    await expect(replace(p.slug)).rejects.toThrow(/could not be loaded.*Start a new orchestrator/)
    expect(loadProject(root, p.slug)!.config.orchestratorSessionId).toBe('orch_old')
    expect(created).toEqual([])
  })

  it('refuses an orchestrator that is archived, private or not the project\'s main chat', async () => {
    const p = orchestrating()
    sessions.get('orch_old')!.isArchived = true
    await expect(replace(p.slug)).rejects.toThrow(/archived or is not/)
    sessions.get('orch_old')!.isArchived = false
    sessions.get('orch_old')!.isPrivate = true
    await expect(replace(p.slug)).rejects.toThrow(/archived or is not/)
    sessions.get('orch_old')!.isPrivate = false
    sessions.get('orch_old')!.parentSessionId = 'someone'
    await expect(replace(p.slug)).rejects.toThrow(/archived or is not/)
    expect(created).toEqual([])
    expect(calls).toEqual([])
  })

  it('refuses an invalid choice before changing anything', async () => {
    const p = orchestrating()
    failValidate = 'LLM connection "nope" not found. Choose another provider.'
    await expect(replace(p.slug, { llmConnection: 'nope' })).rejects.toThrow(/not found/)
    failValidate = 'Invalid model.'
    await expect(replace(p.slug, { llmConnection: 'codex', model: 'x' })).rejects.toThrow(/Invalid model/)
    untouched(p.slug)
  })

  it('holds the old chat for the whole switch and always lets it go, on success, refusal and failure', async () => {
    const p = orchestrating()
    await replace(p.slug)
    expect(replacing).toEqual(['on:orch_old', 'off:orch_old'])

    replacing = []
    busy = 'busy'
    await expect(replace(p.slug)).rejects.toThrow(/busy/)
    expect(replacing).toEqual(['on:orch_new_1', 'off:orch_new_1'])

    // A refusal before the checks that need the hold never takes it
    replacing = []
    const std = createProject(root, { name: 'Std' })
    await expect(replace(std.slug)).rejects.toThrow(/not in orchestration mode/)
    expect(replacing).toEqual([])

    busy = null
    failCreate = new Error('backend down')
    await expect(replace(p.slug)).rejects.toThrow('backend down')
    expect(replacing).toEqual(['on:orch_new_1', 'off:orch_new_1'])
  })

  it('a host without replacement support refuses', async () => {
    const bare = new ProjectOrchestration({ getSession: () => undefined, createSession: async () => ({ id: 'x' }), setOrchestratorName: () => {} })
    const p = orchestrating()
    await expect(bare.replaceOrchestrator(WS, root, p.slug)).rejects.toThrow(/not supported/)
  })

  it('rolls back when creating the new orchestrator fails: the old one is unarchived and the project still points at it', async () => {
    const p = orchestrating()
    failCreate = new Error('backend down')
    await expect(replace(p.slug, { llmConnection: 'codex' })).rejects.toThrow('backend down')
    expect(calls).toEqual(['archive:orch_old', 'create', 'unarchive:orch_old'])
    expect(sessions.get('orch_old')!.isArchived).toBe(false)
    expect(loadProject(root, p.slug)!.config.orchestratorSessionId).toBe('orch_old')
    expect(moved).toEqual([])
    expect(handoffs).toEqual([])
    // And a retry works
    failCreate = undefined
    await replace(p.slug, { llmConnection: 'codex' })
    expect(loadProject(root, p.slug)!.config.orchestratorSessionId).toBe('orch_new_1')
  })

  it('handoff only when handoff is literally true', async () => {
    for (const handoff of [undefined, false, 'yes' as unknown as boolean, 1 as unknown as boolean]) {
      const p = orchestrating(`P${String(handoff)}`)
      await replace(p.slug, { llmConnection: 'codex', handoff })
    }
    expect(handoffs).toEqual([])

    const p = orchestrating('Handoff')
    const config = await replace(p.slug, { llmConnection: 'codex', handoff: true })
    expect(handoffs).toEqual([['orch_old', config.orchestratorSessionId!, 'Handoff']])
  })

  it('a failing handoff or child move does not undo the switch', async () => {
    const p = orchestrating()
    const host = (orch as unknown as { host: { replacement: { recordHandoff: unknown; adoptChildren: unknown } } }).host
    host.replacement.recordHandoff = async () => { throw new Error('disk full') }
    host.replacement.adoptChildren = async () => { throw new Error('io') }
    const config = await replace(p.slug, { llmConnection: 'codex', handoff: true })
    expect(config.orchestratorSessionId).toBe('orch_new_1')
    expect(loadProject(root, p.slug)!.config.orchestratorSessionId).toBe('orch_new_1')
  })

  it('identical concurrent calls share one run (a double click replaces the orchestrator once)', async () => {
    const p = orchestrating()
    let release!: () => void
    gate = new Promise<void>(r => { release = r })
    const a = replace(p.slug, { llmConnection: 'codex' })
    const b = replace(p.slug, { llmConnection: 'codex' })
    release()
    const [x, y] = await Promise.all([a, b])
    expect(x.orchestratorSessionId).toBe('orch_new_1')
    expect(y.orchestratorSessionId).toBe('orch_new_1')
    expect(created).toHaveLength(1)
  })

  it('a different concurrent replace waits and then runs on what the first left, and a racing setMode waits too', async () => {
    const p = orchestrating()
    let release!: () => void
    gate = new Promise<void>(r => { release = r })
    const first = replace(p.slug, { llmConnection: 'codex' })
    const second = replace(p.slug, { llmConnection: 'pi' })
    const mode = orch.setMode(WS, root, p.slug, 'orchestration')
    await new Promise(r => setTimeout(r, 10))
    expect(created).toHaveLength(0)
    release()
    const [a, b, m] = await Promise.all([first, second, mode])
    expect(a.orchestratorSessionId).toBe('orch_new_1')
    // The second one replaced the first one's orchestrator, which was idle and usable
    expect(b.orchestratorSessionId).toBe('orch_new_2')
    expect(created.map(c => c.llmConnection)).toEqual(['codex', 'pi'])
    // setMode ran last and found the second orchestrator usable: it created nothing
    expect(m.orchestratorSessionId).toBe('orch_new_2')
    expect(created).toHaveLength(2)
    expect(sessions.get('orch_new_1')!.isArchived).toBe(true)
    expect(sessions.get('orch_new_2')!.isArchived).toBeFalsy()
  })
})
