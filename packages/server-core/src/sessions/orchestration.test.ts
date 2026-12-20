import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createProject, loadProject, updateProject } from '@craft-agent/shared/projects'
import type { CreateSessionOptions } from '@craft-agent/shared/protocol'
import {
  deleteBlockedByDelegationsMessage,
  isBackgroundProjectChild,
  isUsableOrchestrator,
  orchestrationProjectIds,
  OrchestrationError,
  ProjectOrchestration,
  runningDelegationsInProject,
  syncOrchestratorName,
  toOrchestrationSession,
  type OrchestrationSessionLike,
} from './orchestration'

const WS = 'ws_test'

describe('ProjectOrchestration', () => {
  let root: string
  let sessions: Map<string, OrchestrationSessionLike>
  let created: Array<{ workspaceId: string; options: CreateSessionOptions }>
  let gate: Promise<void> | undefined
  let renames: Array<{ id: string; name: string }>
  let skipped: Array<{ id: string; kept: string; fixed: string }>
  let orch: ProjectOrchestration

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orchestration-'))
    sessions = new Map()
    created = []
    renames = []
    skipped = []
    gate = undefined
    orch = new ProjectOrchestration({
      getSession: id => sessions.get(id),
      createSession: async (workspaceId, options) => {
        await gate
        created.push({ workspaceId, options })
        const id = `orch_${created.length}`
        sessions.set(id, { id, name: options.name, workspaceId, projectId: options.projectId })
        return { id }
      },
      setOrchestratorName: (id, name) => { renames.push({ id, name }); const s = sessions.get(id)!; s.name = name; s.autoTitle = undefined },
      skippedOrchestratorName: (id, kept, fixed) => { skipped.push({ id, kept, fixed }) },
    })
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  const project = (name = 'Atlas', extra: Parameters<typeof updateProject>[2] = {}) => {
    const p = createProject(root, { name, workingDirectory: '/tmp/atlas' })
    return Object.keys(extra).length ? updateProject(root, p.slug, extra) : p
  }

  it('adopts a staged recovery after a crash and refuses private or foreign chats', async () => {
    const p = project('Atlas', { mode: 'orchestration', orchestratorSessionId: 'lost' })
    const target: OrchestrationSessionLike = { id: 'recovered', workspaceId: WS, projectId: p.id, recoveredFrom: { sessionId: 'lost' } }
    sessions.set(target.id, target)
    let writes = 0
    const controller = new ProjectOrchestration({
      getSession: id => sessions.get(id),
      createSession: async () => ({ id: 'unused' }),
      setOrchestratorName: () => {},
      adoption: { verifyReceipt: async () => true, privacyGuard: () => () => true, busyReason: () => null, setReplacing: () => {}, setProjectId: async (_id, id) => { writes++; target.projectId = id } },
    })
    target.isPrivate = true
    await expect(controller.adoptRecoveredOrchestrator(WS, root, p.slug, 'lost', target.id)).rejects.toThrow()
    target.isPrivate = false
    target.projectId = 'other'
    await expect(controller.adoptRecoveredOrchestrator(WS, root, p.slug, 'lost', target.id)).rejects.toThrow()
    target.projectId = p.id // persisted staging survived a crash, while the old pointer remained
    expect(loadProject(root, p.slug)!.config.orchestratorSessionId).toBe('lost')
    expect((await controller.adoptRecoveredOrchestrator(WS, root, p.slug, 'lost', target.id)).orchestratorSessionId).toBe(target.id)
    expect(writes).toBe(0)
  })

  it('refuses a forged recovery header without a receipt', async () => {
    const p = project('Atlas', { mode: 'orchestration', orchestratorSessionId: 'lost' })
    const target: OrchestrationSessionLike = { id: 'recovered', workspaceId: WS, recoveredFrom: { sessionId: 'lost' } }
    sessions.set(target.id, target)
    const controller = new ProjectOrchestration({
      getSession: id => sessions.get(id), createSession: async () => ({ id: 'unused' }), setOrchestratorName: () => {},
      adoption: { verifyReceipt: async () => false, privacyGuard: () => () => true, busyReason: () => null, setReplacing: () => {}, setProjectId: async () => { throw new Error('unexpected write') } },
    })
    await expect(controller.adoptRecoveredOrchestrator(WS, root, p.slug, 'lost', target.id)).rejects.toThrow('not eligible')
    expect(loadProject(root, p.slug)!.config.orchestratorSessionId).toBe('lost')
  })

  it('rolls back staging when the project changes during the durable write', async () => {
    const p = project('Atlas', { mode: 'orchestration', orchestratorSessionId: 'lost' })
    const target: OrchestrationSessionLike = { id: 'recovered', workspaceId: WS, recoveredFrom: { sessionId: 'lost' } }
    sessions.set(target.id, target)
    const controller = new ProjectOrchestration({
      getSession: id => sessions.get(id), createSession: async () => ({ id: 'unused' }), setOrchestratorName: () => {},
      adoption: { verifyReceipt: async () => true, privacyGuard: () => () => true, busyReason: () => null, setReplacing: () => {}, setProjectId: async (_id, id) => { target.projectId = id; if (id) updateProject(root, p.slug, { mode: 'standard' }) } },
    })
    await expect(controller.adoptRecoveredOrchestrator(WS, root, p.slug, 'lost', target.id)).rejects.toThrow()
    expect(target.projectId).toBeUndefined()
    expect(loadProject(root, p.slug)!.config.orchestratorSessionId).toBe('lost')
  })

  it('does not commit the pointer if the header write fails', async () => {
    const p = project('Atlas', { mode: 'orchestration', orchestratorSessionId: 'lost' })
    sessions.set('recovered', { id: 'recovered', workspaceId: WS, recoveredFrom: { sessionId: 'lost' } })
    const controller = new ProjectOrchestration({
      getSession: id => sessions.get(id), createSession: async () => ({ id: 'unused' }), setOrchestratorName: () => {},
      adoption: { verifyReceipt: async () => true, privacyGuard: () => () => true, busyReason: () => null, setReplacing: () => {}, setProjectId: async () => { throw new Error('disk failure') } },
    })
    await expect(controller.adoptRecoveredOrchestrator(WS, root, p.slug, 'lost', 'recovered')).rejects.toThrow('disk failure')
    expect(loadProject(root, p.slug)!.config.orchestratorSessionId).toBe('lost')
  })

  it('entering orchestration creates a default-profile, project-bound orchestrator and persists it', async () => {
    const p = project()
    const config = await orch.setMode(WS, root, p.slug, 'orchestration')
    expect(config.mode).toBe('orchestration')
    expect(config.orchestratorSessionId).toBe('orch_1')
    expect(loadProject(root, p.slug)!.config).toMatchObject({ mode: 'orchestration', orchestratorSessionId: 'orch_1' })
    expect(created).toHaveLength(1)
    const o = created[0]!.options
    expect(o).toMatchObject({ name: 'Atlas · Orchestrator', projectId: p.id, codingMode: false })
    expect(o.parentSessionId).toBeUndefined()
    // Project working dir comes from createSession's project resolution: nothing overrides it here
    expect(o.workingDirectory).toBeUndefined()
    // A user action: workspace defaults, no mode/connection pinned
    expect(o.permissionMode).toBeUndefined()
    expect(o.llmConnection).toBeUndefined()
  })

  it('a requester caps the permission mode and passes its connection, model and thinking level', async () => {
    const p = project()
    await orch.ensureOrchestratorSession(WS, root, p.slug, { permissionMode: 'ask', llmConnection: 'conn', model: 'm', thinkingLevel: 'low' })
    expect(created[0]!.options).toMatchObject({ permissionMode: 'ask', llmConnection: 'conn', model: 'm', thinkingLevel: 'low', codingMode: false })
  })

  it('reuses a valid existing orchestrator', async () => {
    const p = project()
    const first = await orch.setMode(WS, root, p.slug, 'orchestration')
    await orch.setMode(WS, root, p.slug, 'standard')
    const again = await orch.setMode(WS, root, p.slug, 'orchestration')
    expect(created).toHaveLength(1)
    expect(again.orchestratorSessionId).toBe(first.orchestratorSessionId)
    expect(again.mode).toBe('orchestration')
  })

  it('leaving keeps the orchestrator id; leaving twice is a no-op', async () => {
    const p = project()
    await orch.setMode(WS, root, p.slug, 'orchestration')
    const left = await orch.setMode(WS, root, p.slug, 'standard')
    expect(left).toMatchObject({ mode: 'standard', orchestratorSessionId: 'orch_1' })
    const updatedAt = left.updatedAt
    expect((await orch.setMode(WS, root, p.slug, 'standard')).updatedAt).toBe(updatedAt)
  })

  it.each([
    ['archived', { isArchived: true }],
    ['private', { isPrivate: true }],
    ['in another project', { projectId: 'proj_other' }],
    ['a sub-session', { parentSessionId: 'x' }],
    ['in another workspace', { workspaceId: 'ws_other' }],
  ] as const)('replaces an orchestrator that is %s', async (_label, patch) => {
    const p = project()
    await orch.setMode(WS, root, p.slug, 'orchestration')
    sessions.set('orch_1', { ...sessions.get('orch_1')!, ...patch })
    const again = await orch.setMode(WS, root, p.slug, 'orchestration')
    expect(again.orchestratorSessionId).toBe('orch_2')
    expect(created).toHaveLength(2)
  })

  describe('an orchestrator whose session cannot be loaded (issue #185)', () => {
    const lose = async () => {
      const p = project()
      await orch.setMode(WS, root, p.slug, 'orchestration')
      await orch.setMode(WS, root, p.slug, 'standard')
      sessions.delete('orch_1') // the transcript is gone: nothing loads under that id
      return p
    }

    it('refuses to create a new orchestrator and leaves the project config alone', async () => {
      const p = await lose()
      const before = JSON.stringify(loadProject(root, p.slug)!.config)
      let error: unknown
      await orch.setMode(WS, root, p.slug, 'orchestration').catch(e => { error = e })
      expect(error).toBeInstanceOf(OrchestrationError)
      expect((error as Error).message).toBe(
        `The orchestrator chat for project "Atlas" (id orch_1) could not be loaded. Its files may be damaged. Start a new orchestrator explicitly to replace it.`,
      )
      expect(created).toHaveLength(1) // only the original one
      expect(JSON.stringify(loadProject(root, p.slug)!.config)).toBe(before)
    })

    it('ensureOrchestratorSession (agent tools) never replaces it either', async () => {
      const p = await lose()
      await expect(orch.ensureOrchestratorSession(WS, root, p.slug, { permissionMode: 'ask' })).rejects.toBeInstanceOf(OrchestrationError)
      expect(created).toHaveLength(1)
      expect(loadProject(root, p.slug)!.config.orchestratorSessionId).toBe('orch_1')
    })

    it('replaceMissingOrchestrator: true creates a new one and records it', async () => {
      const p = await lose()
      const config = await orch.setMode(WS, root, p.slug, 'orchestration', undefined, { replaceMissingOrchestrator: true })
      expect(config).toMatchObject({ mode: 'orchestration', orchestratorSessionId: 'orch_2' })
      expect(created).toHaveLength(2)
      expect(loadProject(root, p.slug)!.config.orchestratorSessionId).toBe('orch_2')
    })

    it('only a literal true counts, and a refusing call does not share a run with a replacing one', async () => {
      const p = await lose()
      const results = await Promise.allSettled([
        orch.setMode(WS, root, p.slug, 'orchestration'),
        orch.setMode(WS, root, p.slug, 'orchestration', undefined, { replaceMissingOrchestrator: true }),
      ])
      expect(results[0]!.status).toBe('rejected')
      expect(results[1]!.status).toBe('fulfilled')
      expect(created).toHaveLength(2)
    })

    it('leaving orchestration is not blocked by it', async () => {
      const p = project()
      await orch.setMode(WS, root, p.slug, 'orchestration')
      sessions.delete('orch_1')
      expect((await orch.setMode(WS, root, p.slug, 'standard')).mode).toBe('standard')
    })

    it('a project that never had an orchestrator still gets one', async () => {
      const p = project()
      expect((await orch.setMode(WS, root, p.slug, 'orchestration')).orchestratorSessionId).toBe('orch_1')
    })

    it('an archived orchestrator is still replaced without the option (deliberate)', async () => {
      const p = project()
      await orch.setMode(WS, root, p.slug, 'orchestration')
      sessions.set('orch_1', { ...sessions.get('orch_1')!, isArchived: true })
      expect((await orch.setMode(WS, root, p.slug, 'orchestration')).orchestratorSessionId).toBe('orch_2')
    })
  })

  it('coalesces concurrent calls into one orchestrator', async () => {
    const p = project()
    let release!: () => void
    gate = new Promise<void>(r => { release = r })
    const calls = [
      orch.setMode(WS, root, p.slug, 'orchestration'),
      orch.setMode(WS, root, p.slug, 'orchestration'),
      orch.ensureOrchestratorSession(WS, root, p.id),
      orch.ensureOrchestratorSession(WS, root, p.slug),
    ]
    release()
    const results = await Promise.all(calls)
    expect(created).toHaveLength(1)
    expect(new Set(results.map(r => ('sessionId' in r ? r.sessionId : r.orchestratorSessionId))).size).toBe(1)
  })

  it('calls with different requesters do not share a run: the second runs its own checks after the first', async () => {
    const p = project()
    let release!: () => void
    gate = new Promise<void>(r => { release = r })
    const asUser = orch.setMode(WS, root, p.slug, 'orchestration')
    const asPrivate = orch.setMode(WS, root, p.slug, 'orchestration', { permissionMode: 'ask', isPrivate: true })
    const asAsk = orch.setMode(WS, root, p.slug, 'orchestration', { permissionMode: 'ask' })
    const asAskAgain = orch.setMode(WS, root, p.slug, 'orchestration', { permissionMode: 'ask' })
    release()
    const results = await Promise.allSettled([asUser, asPrivate, asAsk, asAskAgain])
    // The private requester is refused on its own merits, not handed the user's orchestrator
    expect(results[1]).toMatchObject({ status: 'rejected' })
    expect(String((results[1] as PromiseRejectedResult).reason)).toMatch(/private/)
    // The others get the one orchestrator the first call made, with the first caller's mode untouched
    expect(created).toHaveLength(1)
    expect(created[0]!.options.permissionMode).toBeUndefined()
    for (const i of [0, 2, 3]) expect((results[i] as PromiseFulfilledResult<{ orchestratorSessionId?: string }>).value.orchestratorSessionId).toBe('orch_1')
  })

  it('a call for the other mode waits for the one in flight and the last one wins', async () => {
    const p = project()
    let release!: () => void
    gate = new Promise<void>(r => { release = r })
    const enter = orch.setMode(WS, root, p.slug, 'orchestration')
    const leave = orch.setMode(WS, root, p.slug, 'standard')
    release()
    await Promise.all([enter, leave])
    expect(loadProject(root, p.slug)!.config).toMatchObject({ mode: 'standard', orchestratorSessionId: 'orch_1' })
    expect(created).toHaveLength(1)
  })

  it('a failed creation leaves the project untouched and does not wedge later calls', async () => {
    const p = project()
    let fail = true
    const flaky = new ProjectOrchestration({
      setOrchestratorName: () => {},
      getSession: id => sessions.get(id),
      createSession: async (workspaceId, options) => {
        if (fail) throw new Error('no connection')
        const id = 'orch_ok'
        sessions.set(id, { id, workspaceId, projectId: options.projectId })
        return { id }
      },
    })
    await expect(flaky.setMode(WS, root, p.slug, 'orchestration')).rejects.toThrow('no connection')
    expect(loadProject(root, p.slug)!.config.mode).toBeUndefined()
    fail = false
    expect((await flaky.setMode(WS, root, p.slug, 'orchestration')).orchestratorSessionId).toBe('orch_ok')
  })

  it('refuses an archived project without creating anything', async () => {
    const p = project('Old', { archivedAt: 1 })
    await expect(orch.setMode(WS, root, p.slug, 'orchestration')).rejects.toThrow(/archived/)
    expect(created).toHaveLength(0)
    expect(loadProject(root, p.slug)!.config.mode).toBeUndefined()
    // Leaving the mode stays possible
    const orchestrating = project('Older', { mode: 'orchestration', archivedAt: 1 })
    expect((await orch.setMode(WS, root, orchestrating.slug, 'standard')).mode).toBe('standard')
  })

  it('refuses a private requester', async () => {
    const p = project()
    await expect(orch.ensureOrchestratorSession(WS, root, p.slug, { permissionMode: 'ask', isPrivate: true })).rejects.toThrow(/private/)
    expect(created).toHaveLength(0)
  })

  it('rejects an unknown mode and an unknown project', async () => {
    const p = project()
    for (const bad of ['orchestrate', '', undefined, null, 3]) {
      await expect(orch.setMode(WS, root, p.slug, bad)).rejects.toThrow(OrchestrationError)
    }
    await expect(orch.setMode(WS, root, 'nope', 'orchestration')).rejects.toThrow(/Project not found/)
    expect(created).toHaveLength(0)
  })

  describe('fixed orchestrator name', () => {
    it('is created with the fixed name, also for Start fresh (archive the old one, enter again)', async () => {
      const p = project('Atlas')
      await orch.setMode(WS, root, p.slug, 'orchestration')
      expect(created[0]!.options.name).toBe('Atlas · Orchestrator')
      // Start fresh: the renderer archives the current orchestrator, then enters orchestration again
      sessions.get('orch_1')!.isArchived = true
      const fresh = await orch.setMode(WS, root, p.slug, 'orchestration')
      expect(fresh.orchestratorSessionId).toBe('orch_2')
      expect(created[1]!.options.name).toBe('Atlas · Orchestrator')
      expect(sessions.get('orch_2')!.name).toBe('Atlas · Orchestrator')
      // the archived one is no longer the configured orchestrator: left as it was
      expect(renames).toEqual([])
    })

    it('adopting an existing orchestrator restores the fixed name only over a name the app gave', async () => {
      const p = project('Atlas')
      await orch.setMode(WS, root, p.slug, 'orchestration')
      await orch.setMode(WS, root, p.slug, 'standard')
      // while standard it is a normal session: the user renamed it, and that name is theirs
      sessions.get('orch_1')!.name = 'My own name'
      expect(renames).toEqual([])
      await orch.setMode(WS, root, p.slug, 'orchestration')
      expect(created).toHaveLength(1) // adopted, not recreated
      expect(sessions.get('orch_1')!.name).toBe('My own name')
      expect(renames).toEqual([])
      expect(skipped).toEqual([{ id: 'orch_1', kept: 'My own name', fixed: 'Atlas · Orchestrator' }])

      // a name the app gave is replaced: the legacy creation name (any case), a prompt-derived autoTitle, none
      for (const give of [
        (s: OrchestrationSessionLike) => { s.name = 'atlas ORCHESTRATOR' },
        (s: OrchestrationSessionLike) => { s.name = 'Plan the rele…'; s.autoTitle = 'Plan the rele…' },
        (s: OrchestrationSessionLike) => { s.name = undefined },
      ]) {
        await orch.setMode(WS, root, p.slug, 'standard')
        give(sessions.get('orch_1')!)
        renames.length = 0
        await orch.setMode(WS, root, p.slug, 'orchestration')
        expect(sessions.get('orch_1')!.name).toBe('Atlas · Orchestrator')
        expect(renames).toEqual([{ id: 'orch_1', name: 'Atlas · Orchestrator' }])
      }
    })

    it('leaving orchestration keeps the name and the session id (lossless)', async () => {
      const p = project('Atlas')
      await orch.setMode(WS, root, p.slug, 'orchestration')
      const standard = await orch.setMode(WS, root, p.slug, 'standard')
      expect(standard.orchestratorSessionId).toBe('orch_1')
      expect(sessions.get('orch_1')!.name).toBe('Atlas · Orchestrator')
      expect(renames).toEqual([])
      // and a project rename while standard does not touch the former orchestrator
      expect(orch.syncNames(WS, root)).toEqual([])
    })

    it('syncNames fixes a prompt-derived name, follows a project rename, and is idempotent', async () => {
      const p = project('Atlas')
      await orch.setMode(WS, root, p.slug, 'orchestration')
      // legacy: named from the first prompt (the app's own title, still known in memory)
      const s = sessions.get('orch_1')!
      s.name = 'Please summarise the backlog and plan the rele…'
      s.autoTitle = s.name
      expect(orch.syncNames(WS, root)).toEqual(['orch_1'])
      expect(s.name).toBe('Atlas · Orchestrator')
      expect(orch.syncNames(WS, root)).toEqual([])
      expect(renames).toHaveLength(1)
      // project rename: the previous fixed name is replaced
      updateProject(root, p.slug, { name: 'Atlas Prime' })
      expect(orch.syncNames(WS, root, { projectId: p.id, previousName: 'Atlas' })).toEqual(['orch_1'])
      expect(s.name).toBe('Atlas Prime · Orchestrator')
      expect(orch.syncNames(WS, root)).toEqual([])
    })

    it('syncNames never overwrites a name the user chose, and says so', async () => {
      const p = project('Atlas')
      await orch.setMode(WS, root, p.slug, 'orchestration')
      const s = sessions.get('orch_1')!
      s.name = 'Release planning' // chosen in standard mode; no autoTitle (unknown after a restart)
      expect(orch.syncNames(WS, root)).toEqual([])
      expect(s.name).toBe('Release planning')
      expect(skipped).toEqual([{ id: 'orch_1', kept: 'Release planning', fixed: 'Atlas · Orchestrator' }])
      // a prompt-derived name that differs from the app's last title is the user's: kept
      s.autoTitle = 'Something else'
      expect(orch.syncNames(WS, root)).toEqual([])
      // a rename of the project doesn't change that, and an unrelated fixed-looking name is not "previous"
      updateProject(root, p.slug, { name: 'Atlas Prime' })
      s.name = 'Other · Orchestrator'
      expect(orch.syncNames(WS, root, { projectId: p.id, previousName: 'Atlas' })).toEqual([])
      expect(s.name).toBe('Other · Orchestrator')
      // the previous fixed name is replaced only on the rename that names it, for that project
      s.name = 'Atlas · Orchestrator'
      expect(orch.syncNames(WS, root, { projectId: 'another', previousName: 'Atlas' })).toEqual([])
      expect(orch.syncNames(WS, root, { projectId: p.id, previousName: 'Atlas' })).toEqual(['orch_1'])
      expect(s.name).toBe('Atlas Prime · Orchestrator')
      expect(renames.every(r => r.name === 'Atlas Prime · Orchestrator')).toBe(true)
    })

    it('syncNames names an orchestrator that has no name at all', async () => {
      const p = project('Atlas')
      await orch.setMode(WS, root, p.slug, 'orchestration')
      sessions.get('orch_1')!.name = undefined
      expect(orch.syncNames(WS, root)).toEqual(['orch_1'])
      expect(sessions.get('orch_1')!.name).toBe('Atlas · Orchestrator')
    })

    it('syncNames never touches other sessions: not the project\'s others, not private, not delegations, not another workspace', async () => {
      const a = project('Atlas')
      await orch.setMode(WS, root, a.slug, 'orchestration')
      sessions.set('plain', { id: 'plain', name: 'Plain chat', workspaceId: WS, projectId: a.id })
      sessions.set('elsewhere', { id: 'elsewhere', name: 'Other', workspaceId: WS, projectId: 'other' })
      expect(orch.syncNames(WS, root)).toEqual([])
      expect(sessions.get('plain')!.name).toBe('Plain chat')
      expect(sessions.get('elsewhere')!.name).toBe('Other')
      // a configured id that names a private session / a delegated child / a foreign-workspace session is skipped
      for (const [id, extra] of [
        ['priv', { isPrivate: true }],
        ['child', { parentSessionId: 'orch_1' }],
        ['delegate', { delegation: { status: 'running' as const } }],
        ['foreign', { workspaceId: 'ws_other' }],
      ] as const) {
        sessions.set(id, { id, name: 'Keep me', workspaceId: WS, projectId: a.id, ...extra })
        updateProject(root, a.slug, { orchestratorSessionId: id })
        expect(orch.syncNames(WS, root)).toEqual([])
        expect(sessions.get(id)!.name).toBe('Keep me')
      }
      // a missing session is fine too
      updateProject(root, a.slug, { orchestratorSessionId: 'gone' })
      expect(orch.syncNames(WS, root)).toEqual([])
    })

    it('syncOrchestratorName ignores a standard-mode project', () => {
      sessions.set('s', { id: 's', name: 'Some name', workspaceId: WS, projectId: 'p' })
      const host = { getSession: (id: string) => sessions.get(id), setOrchestratorName: () => { throw new Error('must not write') } }
      expect(syncOrchestratorName(host, { id: 'p', name: 'P', orchestratorSessionId: 's', mode: 'standard' }, WS)).toBe(false)
      expect(syncOrchestratorName(host, { id: 'p', name: 'P', orchestratorSessionId: 's' }, WS)).toBe(false)
    })
  })

  it('isUsableOrchestrator needs the id to name a live, public, top-level session of the project', () => {
    sessions.set('s', { id: 's', workspaceId: WS, projectId: 'p' })
    const host = { getSession: (id: string) => sessions.get(id) }
    expect(isUsableOrchestrator(host, { id: 'p', orchestratorSessionId: 's' }, WS)).toBe(true)
    expect(isUsableOrchestrator(host, { id: 'p' }, WS)).toBe(false)
    expect(isUsableOrchestrator(host, { id: 'p', orchestratorSessionId: 'missing' }, WS)).toBe(false)
    expect(isUsableOrchestrator(host, { id: 'q', orchestratorSessionId: 's' }, WS)).toBe(false)
    // a child by parent link or by delegation record is never one (both checks, everywhere)
    sessions.set('kid', { id: 'kid', workspaceId: WS, projectId: 'p', parentSessionId: 's' })
    sessions.set('deleg', { id: 'deleg', workspaceId: WS, projectId: 'p', delegation: { status: 'running' } })
    expect(isUsableOrchestrator(host, { id: 'p', orchestratorSessionId: 'kid' }, WS)).toBe(false)
    expect(isUsableOrchestrator(host, { id: 'p', orchestratorSessionId: 'deleg' }, WS)).toBe(false)
  })
})

describe('delete guard and unread rule helpers', () => {
  const sess = (id: string, extra: Partial<OrchestrationSessionLike> = {}): OrchestrationSessionLike => ({ id, workspaceId: WS, projectId: 'p', ...extra })

  it('finds running delegations of one project only', () => {
    const all = [
      sess('a', { delegation: { status: 'running' } }),
      sess('b', { delegation: { status: 'delivered' } }),
      sess('c', { delegation: { status: 'failed' } }),
      sess('d'),
      sess('e', { projectId: 'other', delegation: { status: 'running' } }),
      sess('f', { workspaceId: 'ws2', delegation: { status: 'running' } }),
      sess('g', { delegation: { status: 'running' } }),
    ]
    expect(runningDelegationsInProject(all, WS, 'p')).toEqual(['a', 'g'])
    expect(runningDelegationsInProject([], WS, 'p')).toEqual([])
    expect(deleteBlockedByDelegationsMessage('Atlas', ['a'])).toMatch(/Atlas.*1 running delegation \(a\)/)
    expect(deleteBlockedByDelegationsMessage('Atlas', ['a', 'b', 'c', 'd', 'e', 'f'])).toContain('6 running delegations')
  })

  it('mutes any child of a same-project session in an orchestration project, delegated or not', () => {
    const orchestrator = sess('orch')
    const spawned = sess('spawned', { parentSessionId: 'orch' }) // spawn_session: parent, no delegation
    const grandchild = sess('grand', { parentSessionId: 'spawned' })
    const all = new Map([orchestrator, spawned, grandchild, sess('foreign', { projectId: 'other' })].map(s => [s.id, s]))
    const lookup = (id: string) => all.get(id)
    const orchestrating = new Set(['p'])
    const muted = (s: OrchestrationSessionLike, ids: ReadonlySet<string> = orchestrating) => isBackgroundProjectChild(s, lookup, ids)

    // spawned child (no delegation) and grandchild
    expect(muted(spawned)).toBe(true)
    expect(muted(grandchild)).toBe(true)
    // delegated child, whatever its status
    for (const status of ['running', 'delivered', 'failed', 'stopped'] as const) {
      expect(muted(sess(`d-${status}`, { parentSessionId: 'orch', delegation: { status } }))).toBe(true)
    }
    // the orchestrator and sessions the user started (no parent) count
    expect(muted(orchestrator)).toBe(false)
    expect(muted(sess('user-started'))).toBe(false)
    expect(muted(sess('z', { delegation: { status: 'running' } }))).toBe(false)
    // orphans: parent in another project / missing from the store
    expect(muted(sess('x', { parentSessionId: 'foreign' }))).toBe(false)
    expect(muted(sess('y', { parentSessionId: 'gone', delegation: { status: 'running' } }))).toBe(false)
    // standard project (or an unknown one): counts as today, delegated or not
    expect(muted(spawned, new Set())).toBe(false)
    expect(muted(sess('dd', { parentSessionId: 'orch', delegation: { status: 'delivered' } }), new Set(['q']))).toBe(false)
    // session without a project
    expect(muted({ id: 'np', workspaceId: WS, parentSessionId: 'orch' })).toBe(false)
  })

  it('orchestrationProjectIds lists only orchestration-mode projects', () => {
    const root = mkdtempSync(join(tmpdir(), 'orchestration-ids-'))
    try {
      const a = createProject(root, { name: 'A' })
      const b = createProject(root, { name: 'B' })
      createProject(root, { name: 'C' })
      updateProject(root, a.slug, { mode: 'orchestration' })
      updateProject(root, b.slug, { mode: 'standard' })
      expect([...orchestrationProjectIds(root)]).toEqual([a.id])
      expect(orchestrationProjectIds(join(root, 'missing')).size).toBe(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('toOrchestrationSession flattens the store session', () => {
    expect(toOrchestrationSession({ id: 'i', workspace: { id: WS }, projectId: 'p', isPrivate: true, delegation: { status: 'running' } }))
      .toMatchObject({ id: 'i', workspaceId: WS, projectId: 'p', isPrivate: true, delegation: { status: 'running' } })
  })
})
