import type { NativeAdapter, NativeRpc, NativeStatus, NativeTurn } from './types'
import { randomBytes } from 'node:crypto'

// MSP v1, experimental account surface (vendor /next documentation):
// https://meta-models.github.io/muse-code-sdk/next/guides/msp-wire/framing-and-caps/
// https://meta-models.github.io/muse-code-sdk/next/generated/msp/methods/account-loginstart/
// This integration has not been verified against an installed Muse binary.
async function initialize(rpc: NativeRpc) {
  const result = await rpc.request<{ experimentalApi?: boolean; sessionDurability?: string; museHome?: string }>('initialize', {
    clientInfo: { name: 'muskeg_hub', version: '1.0' },
    capabilities: { experimentalApi: true, userInputDialogs: false },
  })
  rpc.notify('initialized', {})
  return result
}

function unsupported(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code
  return code === -32601 || code === -32010
}

async function readStatus(rpc: NativeRpc): Promise<NativeStatus> {
  const account = await rpc.request<{ state?: string; credentialRequired?: boolean }>('account/read', {})
  if (!account || typeof account.credentialRequired !== 'boolean') return { state: 'error' }
  if (account.state === 'loggedOut' && account.credentialRequired) return { state: 'signed-out' }
  if (!['loggedOut', 'envKey', 'apiKey', 'accountLogin'].includes(account.state ?? '')) return { state: 'error' }
  const result = await rpc.request<{ models?: Array<{ modelId?: unknown; displayLabel?: unknown }> }>('model/list', {})
  if (!Array.isArray(result?.models)) return { state: 'error' }
  const models = result.models.filter(row => typeof row?.modelId === 'string' && row.modelId.trim().length > 0 && typeof row.displayLabel === 'string' && row.displayLabel.trim().length > 0)
    .map(row => ({ id: row.modelId as string, name: row.displayLabel as string }))
  return models.length ? { state: 'connected', models } : { state: 'error' }
}

const fallback: NativeStatus = { state: 'signed-out', terminalLogin: true }

function commandId(): string {
  const bytes = randomBytes(16)
  bytes.writeUIntBE(Date.now(), 0, 6)
  bytes[6] = (bytes[6]! & 15) | 0x70
  bytes[8] = (bytes[8]! & 63) | 0x80
  const s = bytes.toString('hex')
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`
}

const nativeMuse = {
  async status(rpc) {
    try {
      if ((await initialize(rpc))?.experimentalApi !== true) return { state: 'outdated' }
      return await readStatus(rpc)
    } catch (error) {
      if (unsupported(error)) return { state: 'outdated' }
      throw error
    }
  },

  async login(rpc, show, signal) {
    let pending = false
    let finished = false
    let abort!: () => void
    const aborted = new Promise<'aborted'>(resolve => { abort = () => resolve('aborted') })
    if (signal?.aborted) return { state: 'cancelled' }
    signal?.addEventListener('abort', abort, { once: true })
    const step = async <T>(operation: Promise<T>): Promise<T> => {
      const result = await Promise.race([operation, aborted])
      if (result === 'aborted') throw new Error('Login cancelled')
      return result as T
    }
    let resolveCompletion!: (outcome: unknown) => void
    const completion = new Promise<unknown>(resolve => { resolveCompletion = resolve })
    rpc.onNotification((method, params) => {
      if (pending && method === 'account/loginCompleted') resolveCompletion(params?.outcome)
    })
    void rpc.closed?.then(() => resolveCompletion('cancelled'))
    try {
      if ((await step(initialize(rpc)))?.experimentalApi !== true) return { state: 'outdated' }
      const current = await step(readStatus(rpc))
      if (current.state !== 'signed-out') return current
      pending = true
      const challenge = await step(rpc.request<{ verificationUrl?: unknown; userCode?: unknown }>('account/loginStart', { type: 'deviceCode' }))
      if (typeof challenge?.verificationUrl !== 'string' || challenge.verificationUrl.length > 2048 ||
        typeof challenge.userCode !== 'string' || !challenge.userCode.trim() || !/^[\x20-\x7e]{1,64}$/.test(challenge.userCode)) return { state: 'error' }
      let url: URL
      try { url = new URL(challenge.verificationUrl) } catch { return { state: 'error' } }
      if (url.protocol !== 'https:' || url.hostname !== 'auth.meta.com' || url.port || url.username || url.password || url.hash) return { state: 'error' }
      show({ state: 'pending', url: challenge.verificationUrl, code: challenge.userCode })
      let timer: ReturnType<typeof setTimeout> | undefined
      const outcome = await Promise.race([completion, aborted, new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), 600_000) })]).finally(() => clearTimeout(timer))
      finished = outcome !== 'timeout' && outcome !== 'aborted'
      if (outcome === 'aborted') return { state: 'cancelled' }
      if (outcome === 'granted') return await step(readStatus(rpc))
      if (outcome === 'cancelled') return { state: 'cancelled' }
      if (outcome === 'expired' || outcome === 'timeout') return { state: 'expired' }
      return { state: 'error' }
    } catch (error) {
      if (signal?.aborted) return { state: 'cancelled' }
      if (unsupported(error)) return fallback
      return { state: 'error' }
    } finally {
      signal?.removeEventListener('abort', abort)
      if (pending && !finished) await rpc.request('account/loginCancel', undefined, 2_000).catch(() => {})
    }
  },

  async turn(rpc, turn, privateMuseHome?: string) {
    if (turn.permissionMode !== 'allow-all') throw new Error('Muse requires Execute mode')
    turn.signal.throwIfAborted()
    if (!turn.cwd || !turn.model || !turn.prompt) throw new Error('Invalid Muse turn')
    let sessionId = ''
    let turnId = ''
    let running = true
    let cancelled = false
    const backlog: Array<[string, any]> = []
    const items = new Map<string, { text: string; kind: string }>()
    const tools = new Set<string>()
    const approvals = new Map<string, number>()
    let settled = false
    let settle!: (error: Error | null) => void
    const done = new Promise<Error | null>(resolve => { settle = resolve })
    const finish = (error: Error | null) => {
      settled = true
      settle(error)
    }
    const resolveDone = () => finish(null)
    const rejectDone = (error: Error) => finish(error)
    const step = async <T>(operation: Promise<T>): Promise<T> => Promise.race([
      operation,
      done.then(error => { throw error ?? new Error('Muse turn ended before acknowledgement') }),
    ])
    const decideApproval = async (p: any) => {
      const requirement = p.currentRequirementId
      if (typeof p.approvalId !== 'string' || requirement?.approvalId !== p.approvalId ||
        !Number.isSafeInteger(requirement?.sourceIndex) || requirement.sourceIndex < 0 ||
        !Array.isArray(p.availableChoices)) throw new Error('Invalid Muse approval')
      if ((approvals.get(p.approvalId) ?? -1) >= requirement.sourceIndex) return
      approvals.set(p.approvalId, requirement.sourceIndex)
      const deny = p.availableChoices.find((choice: any) => choice?.decision === 'denied' &&
        choice.scope === 'once' && typeof choice.choiceId === 'string')
      if (!deny) throw new Error('Unsupported Muse approval')
      const allow = p.availableChoices.find((choice: any) => choice?.decision === 'approved' &&
        choice.scope === 'once' && typeof choice.choiceId === 'string' && !choice.rulePreview)
      const subject = p.subject
      const path = subject?.path
      let choice = deny
      // Only ordinary workspace-relative file reads can reach Hub's one-shot prompt.
      if (allow && p.protectedWrite === false && p.judgeEscalated !== true && !p.subagentOrigin &&
        requirement.sourceIndex === 0 && subject?.kind === 'fileAccess' && subject.access === 'read' &&
        typeof path === 'string' && path.length <= 1024 && !/[\\:\x00-\x1f\x7f]/.test(path) &&
        path.split('/').every(component => component && component !== '.' && component !== '..')) {
        const approved = await turn.approve('Read', { path }).catch(() => false)
        if (approved === true) choice = allow
      }
      if (!running || cancelled || settled || turn.signal.aborted ||
        approvals.get(p.approvalId) !== requirement.sourceIndex) return
      await rpc.request('approval/decide', {
        sessionId, commandId: commandId(), approvalId: p.approvalId, requirementId: requirement, choiceId: choice.choiceId,
      })
    }
    // Register before requests: notifications may arrive before their acknowledgements.
    const handle = (method: string, p: any) => {
      if (!running || cancelled || settled || !p || p.sessionId !== sessionId) return
      if (!turnId) { if (backlog.length < 4096) backlog.push([method, p]); else rejectDone(new Error('Muse event buffer exceeded')); return }
      if (method === 'turn/completed' && p.turnId === turnId) {
        if (p.terminal === 'completed') resolveDone()
        else rejectDone(new Error('Muse turn did not complete'))
      } else if (method === 'item/started' || method === 'item/completed') {
        const item = p.item
        if (!item || item.turnId !== turnId || typeof item.itemId !== 'string') return
        if (item.kind === 'agentMessage') {
          const old = items.get(item.itemId) ?? { kind: item.kind, text: '' }
          if (method === 'item/started') items.set(item.itemId, old)
          else {
            if (typeof item.text !== 'string') return rejectDone(new Error('Invalid Muse message'))
            turn.onEvent({ type: 'text_complete', text: item.text })
            items.delete(item.itemId)
          }
        } else if (item.kind === 'toolCall') {
          if (method === 'item/started' && !tools.has(item.itemId)) {
            tools.add(item.itemId)
            let input: Record<string, unknown> = {}
            try { const parsed = JSON.parse(item.args ?? '{}'); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) input = parsed } catch { /* Provider arguments may be partial. */ }
            turn.onEvent({ type: 'tool_start', toolUseId: item.itemId, toolName: typeof item.tool === 'string' ? item.tool : 'tool', input })
          } else if (method === 'item/completed') {
            const name = typeof item.tool === 'string' ? item.tool : 'tool'
            if (!tools.has(item.itemId)) turn.onEvent({ type: 'tool_start', toolUseId: item.itemId, toolName: name, input: {} })
            tools.delete(item.itemId)
            turn.onEvent({ type: 'tool_result', toolUseId: item.itemId, toolName: name, isError: item.status === 'failed', result: typeof item.result === 'string' ? item.result : '' })
          }
        }
      } else if (method === 'item/delta' && (p.field === undefined || p.field === 'text')) {
        const item = items.get(p.itemId)
        if (item?.kind === 'agentMessage' && typeof p.delta === 'string') {
          item.text += p.delta
          turn.onEvent({ type: 'text_delta', text: p.delta })
        }
      } else if (method === 'approval/requested') {
        if (p.turnId !== turnId) return
        void decideApproval(p).catch(() => rejectDone(new Error('Muse approval decision failed')))
      } else if (method === 'view/gap') rejectDone(new Error('Muse event stream has a gap'))
    }
    rpc.onNotification(handle)
    rpc.onRequest(async (method, params) => {
      if (method !== 'approval/request' || !sessionId || params?.sessionId !== sessionId ||
        (turnId && params?.turnId !== turnId)) throw new Error('Unsupported Muse request')
      handle('approval/requested', params)
      return {}
    })
    let abortTimer: ReturnType<typeof setTimeout> | undefined
    const abort = () => {
      cancelled = true
      if (sessionId) void rpc.request('turn/interrupt', { sessionId, commandId: commandId(), ...(turnId ? { turnId } : {}) }, 1500).catch(() => {})
      abortTimer = setTimeout(() => rejectDone(new Error('Muse turn cancelled')), 1500)
    }
    turn.signal.addEventListener('abort', abort, { once: true })
    try {
      const capabilities = await step(initialize(rpc))
      if (privateMuseHome && (capabilities?.experimentalApi !== true || capabilities.sessionDurability !== 'ephemeral' ||
        capabilities.museHome !== privateMuseHome || turn.sessionId)) {
        throw new Error('Muse did not acknowledge the private ephemeral host')
      }
      turn.signal.throwIfAborted()
      const result: any = turn.sessionId
        ? await step(rpc.request('session/resume', { commandId: commandId(), sessionId: turn.sessionId, modelId: turn.model, excludeItems: true, approvalRules: [] }))
        : await step(rpc.request('session/start', { commandId: commandId(), workspaceRoot: turn.cwd, modelId: turn.model, approvalMode: 'denyUnmatched', approvalRules: [] }))
      const session = result?.session
      if (!session || typeof session.sessionId !== 'string' || session.modelId !== turn.model || session.workspaceRoot !== turn.cwd || (turn.sessionId && session.sessionId !== turn.sessionId) || session.activeTurnId !== null || (privateMuseHome && session.path !== '') || (turn.sessionId && (!Array.isArray(result.pendingRequests) || result.pendingRequests.length))) throw new Error('Muse session did not match requested workspace, model, or idle state')
      sessionId = session.sessionId
      turn.onSession(sessionId)
      turn.signal.throwIfAborted()
      const posture: any = await step(rpc.request('session/setApprovalMode', { sessionId, commandId: commandId(), mode: 'denyUnmatched' }))
      if (posture?.status !== 'accepted' ||
        (posture.applyOutcome !== 'completed' && posture.applyOutcome !== 'noop') ||
        posture.effectiveMode?.mode !== 'denyUnmatched') {
        throw new Error('Muse approval posture not applied')
      }
      turn.signal.throwIfAborted()
      const start: any = await step(rpc.request('turn/start', { sessionId, commandId: commandId(), input: [{ type: 'text', text: turn.prompt }] }))
      if (typeof start?.turnId !== 'string' || start.disposition !== 'started') throw new Error('Muse turn was not started')
      turnId = start.turnId
      for (const [method, p] of backlog) handle(method, p)
      const error = await done
      if (error) throw error
    } finally {
      running = false
      clearTimeout(abortTimer)
      turn.signal.removeEventListener('abort', abort)
    }
  },
} satisfies NativeAdapter

export const muse: NativeAdapter = nativeMuse

export function museEphemeralTurn(rpc: NativeRpc, turn: NativeTurn, privateMuseHome: string) {
  return nativeMuse.turn(rpc, turn, privateMuseHome)
}
