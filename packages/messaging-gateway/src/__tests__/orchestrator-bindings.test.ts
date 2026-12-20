import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BindingStore } from '../binding-store'
import { MessagingGatewayRegistry } from '../registry'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'

describe('orchestrator messaging handoff', () => {
  let root: string
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'messaging-handoff-')) })
  afterEach(() => { rmSync(root, { recursive: true, force: true }) })

  function harness(privateTarget = false) {
    let hooks: any
    const archived = new Set<string>()
    const admitted: string[] = []
    const effects: string[] = []
    const manager = {
      setAutomationBinder: () => {},
      setOrchestratorMessagingHooks: (value: any) => { hooks = value },
      getSessionSnapshot: (id: string) => ({ id, workspaceId: 'ws', isPrivate: privateTarget && id === 'new', isArchived: archived.has(id) }),
      admitMessage: async (id: string) => { admitted.push(id) },
      respondToPermission: () => { effects.push('permission'); return true },
      acceptPlan: async () => { effects.push('accept') },
      setPendingPlanExecution: async () => { effects.push('pending') },
      waitForSessionsLoaded: async () => {},
    }
    const registry = new MessagingGatewayRegistry({ sessionManager: manager as any, credentialManager: {} as any, getMessagingDir: () => root })
    return { registry, hooks, archived, admitted, effects, manager }
  }

  it('loads an uninitialized workspace, moves bindings and cleans old renderer state', () => {
    const store = new BindingStore(root)
    const original = store.bind('ws', 'old', 'telegram', 'channel', 'name', { accessMode: 'allow-list', allowedSenderIds: ['user'] }, 17)
    const { registry, hooks } = harness()
    expect(hooks.platforms('ws', 'old')).toEqual(['telegram'])
    const gateway = (registry as any).workspaces.get('ws').gateway
    const removed: string[] = []
    const revoked: string[] = []
    gateway.renderer.removeBinding = (id: string) => removed.push(id)
    gateway.planTokens.revokeForBinding = (id: string) => revoked.push(id)
    gateway.planMessages.set('plan', { bindingId: original.id })
    gateway.pendingCompactAccepts.set('old', {})
    gateway.permissionMessages.set('permission', { sessionId: 'old', platform: 'telegram' })
    expect(hooks.move('ws', 'old', 'new')).toEqual({ unmovedPlatforms: [] })
    expect(removed).toEqual([original.id])
    expect(revoked).toEqual([original.id])
    expect(gateway.planMessages.size).toBe(0)
    expect(gateway.permissionMessages.size).toBe(0)
    expect(gateway.pendingCompactAccepts.size).toBe(0)
    const bindings = new BindingStore(root).getAll()
    expect(bindings).toHaveLength(1)
    expect(bindings[0]).toMatchObject({ sessionId: 'new', channelId: 'channel', threadId: 17, channelName: 'name', config: original.config })
    expect(bindings[0]!.id).not.toBe(original.id)
    const delivered: string[] = []
    gateway.adapters.set('telegram', { isConnected: () => true })
    gateway.renderer.handle = async (_event: unknown, binding: { sessionId: string }) => { delivered.push(binding.sessionId) }
    registry.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: 'ws' }, { sessionId: 'new', type: 'complete' })
    expect(delivered).toEqual(['new'])
  })

  it('removes and reports bindings when the target is private', () => {
    new BindingStore(root).bind('ws', 'old', 'lark', 'channel')
    const { hooks } = harness(true)
    expect(hooks.move('ws', 'old', 'new')).toEqual({ unmovedPlatforms: ['lark'] })
    expect(new BindingStore(root).getAll()).toEqual([])
  })

  it('removes and reports bindings if gateway cleanup throws', () => {
    new BindingStore(root).bind('ws', 'old', 'telegram', 'channel')
    const { registry, hooks } = harness()
    hooks.platforms('ws', 'old')
    const gateway = (registry as any).workspaces.get('ws').gateway
    gateway.renderer.removeBinding = () => { throw new Error('cleanup failed') }
    expect(hooks.move('ws', 'old', 'new')).toEqual({ unmovedPlatforms: ['telegram'] })
    expect(new BindingStore(root).getAll()).toEqual([])
  })

  it('still initializes a workspace bootstrapped by the handoff', async () => {
    const { registry, hooks } = harness()
    expect(hooks.platforms('ws', 'old')).toEqual([])
    await registry.updateConfig('ws', { enabled: true })
    await registry.initializeWorkspace('ws')
    expect((registry as any).workspaces.get('ws').gateway.isStarted()).toBe(true)
    await registry.stopAll()
  })

  it('refuses an archived binding reloaded after a failed save and restores routing on unarchive', async () => {
    const { registry, hooks, archived, admitted } = harness()
    hooks.platforms('ws', 'old')
    const store = (registry as any).workspaces.get('ws').gateway.getBindingStore() as BindingStore
    store.bind('ws', 'old', 'telegram', 'channel')
    archived.add('old')
    ;(store as any).save = () => false
    expect(hooks.move('ws', 'old', 'new')).toEqual({ unmovedPlatforms: ['telegram'] })
    const fresh = harness()
    fresh.archived.add('old')
    fresh.hooks.platforms('ws', 'old')
    const gateway = (fresh.registry as any).workspaces.get('ws').gateway
    expect(gateway.getBindingStore().getAll()[0].sessionId).toBe('old')
    const outbound: string[] = []
    gateway.adapters.set('telegram', { isConnected: () => true })
    gateway.renderer.handle = async (event: any) => { outbound.push(event.sessionId) }
    const replies: string[] = []
    const adapter = { sendText: async (_channel: string, text: string) => { replies.push(text) } }
    const msg = { platform: 'telegram', channelId: 'channel', messageId: '1', senderId: 'user', text: 'hello', timestamp: Date.now(), raw: {} }
    await gateway.router.route(adapter, msg)
    fresh.registry.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: 'ws' }, { sessionId: 'old', type: 'complete' })
    expect(fresh.admitted).toEqual([])
    expect(outbound).toEqual([])
    expect(replies[0]).toContain('Session not available')
    fresh.archived.delete('old')
    await gateway.router.route(adapter, msg)
    fresh.registry.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: 'ws' }, { sessionId: 'old', type: 'complete' })
    expect(fresh.admitted).toEqual(['old'])
    expect(outbound).toEqual(['old'])
  })

  it('refuses and reports an archived target', () => {
    new BindingStore(root).bind('ws', 'old', 'telegram', 'channel')
    const { hooks, archived } = harness()
    archived.add('new')
    expect(hooks.move('ws', 'old', 'new')).toEqual({ unmovedPlatforms: ['telegram'] })
  })

  for (const action of ['permission', 'accept', 'compact'] as const) {
    it(`drops a delayed ${action} callback after replacement`, async () => {
      const { registry, hooks, admitted, effects } = harness()
      hooks.platforms('ws', 'old')
      const gateway = (registry as any).workspaces.get('ws').gateway
      const binding = gateway.getBindingStore().bind('ws', 'old', 'telegram', 'channel')
      let release!: () => void
      let started!: () => void
      const waiting = new Promise<void>(resolve => { release = resolve })
      const entered = new Promise<void>(resolve => { started = resolve })
      const adapter = { clearButtons: async () => { started(); await waiting }, sendText: async () => {} }
      const press = { platform: 'telegram', channelId: 'channel', senderId: 'user', buttonId: '' }
      let callback: Promise<void>
      if (action === 'permission') {
        gateway.permissionMessages.set('req', { bindingId: binding.id, sessionId: 'old', platform: 'telegram', channelId: 'channel', messageId: 'm' })
        callback = gateway.handlePermissionButton(adapter, { ...press, buttonId: 'perm:allow:req' })
      } else {
        const token = gateway.planTokens.issue(binding.id, 'old', '/plan')
        gateway.planMessages.set(token, { bindingId: binding.id, platform: 'telegram', channelId: 'channel', messageId: 'm' })
        callback = gateway.handlePlanButton('telegram', adapter, { ...press, buttonId: `plan:${action}:${token}` })
      }
      await entered
      hooks.move('ws', 'old', 'new')
      release()
      await callback
      expect(effects).toEqual([])
      expect(admitted).toEqual([])
      expect(gateway.pendingCompactAccepts.size).toBe(0)
    })
  }

  it('does not send a plan acceptance confirmation after its binding moves during acceptance', async () => {
    const { registry, hooks, manager } = harness()
    hooks.platforms('ws', 'old')
    const gateway = (registry as any).workspaces.get('ws').gateway
    const binding = gateway.getBindingStore().bind('ws', 'old', 'telegram', 'channel')
    let release!: () => void
    let started!: () => void
    const waiting = new Promise<void>(resolve => { release = resolve })
    const entered = new Promise<void>(resolve => { started = resolve })
    manager.acceptPlan = async () => { started(); await waiting }
    const sent: string[] = []
    const adapter = { sendText: async (_channel: string, text: string) => { sent.push(text) } }
    const token = gateway.planTokens.issue(binding.id, 'old', '/plan')
    const callback = gateway.handlePlanButton('telegram', adapter, { platform: 'telegram', channelId: 'channel', senderId: 'user', buttonId: `plan:accept:${token}` })
    await entered
    hooks.move('ws', 'old', 'new')
    release()
    await callback
    expect(sent).toEqual([])
  })

  for (const operation of ['move', 'unbind'] as const) {
    it(`refuses delayed admission after ${operation}`, async () => {
      const { registry, hooks, manager, admitted } = harness()
      hooks.platforms('ws', 'old')
      const gateway = (registry as any).workspaces.get('ws').gateway
      const store = gateway.getBindingStore()
      store.bind('ws', 'old', 'telegram', 'channel')
      let release!: () => void
      let started!: () => void
      const waiting = new Promise<void>(resolve => { release = resolve })
      const entered = new Promise<void>(resolve => { started = resolve })
      ;(manager as any).admitMessage = async (id: string, ...args: any[]) => { started(); await waiting; args[4](); admitted.push(id) }
      const route = gateway.router.route({ sendText: async () => {} }, { platform: 'telegram', channelId: 'channel', messageId: '1', senderId: 'user', text: 'hello', timestamp: Date.now(), raw: {} })
      await entered
      if (operation === 'move') hooks.move('ws', 'old', 'new')
      else store.unbind('telegram', 'channel')
      release()
      await route
      expect(admitted).toEqual([])
    })
  }

  it('clears pending intent when binding is revoked during post-compaction acceptance', async () => {
    const { registry, hooks, manager, admitted } = harness()
    hooks.platforms('ws', 'old')
    const gateway = (registry as any).workspaces.get('ws').gateway
    const binding = gateway.getBindingStore().bind('ws', 'old', 'telegram', 'channel')
    let pending: any = { planPath: '/plan' }
    ;(manager as any).getPendingPlanExecution = () => pending
    ;(manager as any).clearPendingPlanExecution = async () => { pending = null }
    let release!: () => void
    let started!: () => void
    const waiting = new Promise<void>(resolve => { release = resolve })
    const entered = new Promise<void>(resolve => { started = resolve })
    ;(manager as any).acceptPlan = async (_id: string, _path: string, authorize: () => void) => {
      started(); await waiting; authorize(); admitted.push('old')
    }
    gateway.pendingCompactAccepts.set('old', { planPath: '/plan', bindingId: binding.id, platform: 'telegram', channelId: 'channel', createdAt: Date.now() })
    const finish = gateway.finishPendingCompactAccept('old')
    await entered
    hooks.move('ws', 'old', 'new')
    release()
    await finish
    expect(pending).toBeNull()
    expect(admitted).toEqual([])
  })

  it('clears messaging pending intent while preserving desktop intent', () => {
    const { registry, hooks, manager } = harness()
    hooks.platforms('ws', 'old')
    const gateway = (registry as any).workspaces.get('ws').gateway
    const binding = gateway.getBindingStore().bind('ws', 'old', 'telegram', 'channel')
    let pending: any = { planPath: '/plan' }
    ;(manager as any).getPendingPlanExecution = () => pending
    ;(manager as any).clearPendingPlanExecution = async () => { pending = null }
    gateway.pendingCompactAccepts.set('old', { planPath: '/plan', bindingId: binding.id, platform: 'telegram', channelId: 'channel' })
    hooks.move('ws', 'old', 'new')
    expect(pending).toBeNull()
    pending = { planPath: '/desktop' }
    hooks.move('ws', 'new', 'old')
    expect(pending.planPath).toBe('/desktop')
  })

  it('reports a write failure and stops routing to the old session in memory', () => {
    const { registry, hooks } = harness()
    hooks.platforms('ws', 'old')
    const store = (registry as any).workspaces.get('ws').gateway.getBindingStore() as BindingStore
    store.bind('ws', 'old', 'whatsapp', 'channel')
    rmSync(join(root, 'bindings.json'))
    // A directory at the file path makes writes fail even when tests run as root.
    mkdirSync(join(root, 'bindings.json'))
    expect(hooks.move('ws', 'old', 'new')).toEqual({ unmovedPlatforms: ['whatsapp'] })
    expect(store.getAll().some(b => b.sessionId === 'old')).toBe(false)
  })
})
