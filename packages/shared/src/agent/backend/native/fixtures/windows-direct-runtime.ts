import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const [provider, root, nativeCommand, journalFlag] = process.argv.slice(2)
assert.ok(root && (provider === 'muse' ? nativeCommand === 'serve' : nativeCommand === 'acp'))
assert.equal(process.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true')
assert.equal(process.env.MUSE_NO_AUTO_UPDATE, '1')
const account = join(root, provider + '-signed-in')
const log = (label: string) => appendFileSync(join(root, provider + '.trace'), label + '\n')
const send = (value: object) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n')
const reply = (id: unknown, result: unknown) => send({ id, result })
const event = (method: string, params: object) => send({ method, params })
const model = { modelId: 'fixture-model', displayLabel: 'Fixture model' }
const models = { models: { availableModels: [{ modelId: model.modelId, name: model.displayLabel }], currentModelId: model.modelId } }
const switchFile = join(root, 'legacy-model-switch')
const legacyMismatch = existsSync(switchFile) && readFileSync(switchFile, 'utf8') === 'enabled'
const installedEphemeral = journalFlag === '--no-session-log' && !existsSync(join(root, 'ignore-no-session-log'))
const museHome = process.env.XDG_DATA_HOME && !existsSync(join(root, 'ignore-private-data-root'))
  ? join(process.env.XDG_DATA_HOME, 'muse') : 'shared-muse-profile'
const pending = new Map<string, unknown>()
let session = ''
let turn = ''
log('spawn')
if (provider === 'antigravity' && !process.env.XDG_DATA_HOME) log('ordinary-profile')
const lines = createInterface({ input: process.stdin })
lines.on('close', () => {
  log('eof')
  if (process.env.FIXTURE_HOLD_EXIT === '1') setTimeout(() => {}, 10_000)
})
for await (const line of lines) {
  const message = JSON.parse(line)
  const { method, id, params: p } = message
  switch (method) {
    case 'initialize':
      if (provider === 'muse') reply(id, { experimentalApi: true, sessionDurability: installedEphemeral ? 'ephemeral' : 'durable', museHome })
      else reply(id, { protocolVersion: 1, authMethods: [{ id: 'oauth-personal' }],
        agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } })
      break
    case 'initialized':
      break
    case 'account/read':
      reply(id, existsSync(account) ? { state: 'accountLogin', credentialRequired: false } : { state: 'loggedOut', credentialRequired: true })
      break
    case 'model/list':
      reply(id, { models: [model] })
      break
    case 'account/loginStart':
      assert.equal(p.type, 'deviceCode')
      reply(id, { verificationUrl: 'https://auth.meta.com/fixture', userCode: 'FIXTURE-ONLY' })
      writeFileSync(account, '')
      queueMicrotask(() => event('account/loginCompleted', { outcome: 'granted' }))
      break
    case 'account/loginCancel':
      log('login-cancelled')
      reply(id, {})
      break
    case 'authenticate':
      assert.equal(p.methodId, 'oauth-personal')
      writeFileSync(account, '')
      reply(id, {})
      break
    case 'session/new':
    case 'session/resume':
      if (provider === 'antigravity') {
        assert.deepEqual(p.mcpServers, [])
        assert.equal(p.cwd, process.cwd())
        if (!existsSync(account)) {
          send({ id, error: { code: -32000, message: 'Synthetic signed-out account' } })
          break
        }
        const overridePath = join(root, 'antigravity-session-id')
        const override = existsSync(overridePath) ? readFileSync(overridePath, 'utf8') : ''
        session = p.sessionId ?? (override || randomUUID())
        log(method)
        reply(id, { sessionId: session, ...(legacyMismatch ? { models: { ...models.models, currentModelId: 'other-model' } } : models) })
        break
      }
      assert.equal(method, 'session/resume')
      assert.equal(p.excludeItems, true)
      session = p.sessionId
      log(method)
      reply(id, { session: { sessionId: session, modelId: p.modelId, workspaceRoot: process.cwd(), activeTurnId: null }, pendingRequests: [] })
      break
    case 'session/start':
      assert.equal(p.workspaceRoot, process.cwd())
      assert.equal(p.approvalMode, 'denyUnmatched')
      assert.deepEqual(p.approvalRules, [])
      session = randomUUID()
      log(method)
      reply(id, { session: { sessionId: session, modelId: p.modelId, workspaceRoot: process.cwd(),
        activeTurnId: null, path: installedEphemeral && !existsSync(join(root, 'unexpected-journal')) ? '' : 'fixture.log' } })
      break
    case 'session/setApprovalMode':
      assert.equal(p.mode, 'denyUnmatched')
      reply(id, { status: 'accepted', applyOutcome: 'noop', effectiveMode: { mode: 'denyUnmatched' } })
      break
    case 'session/set_model':
      log(method)
      reply(id, {})
      break
    case 'session/prompt':
      assert.equal(p.sessionId, session)
      log(method)
      pending.set('prompt', id)
      if (p.prompt[0]?.text === 'hold') break
      assert.deepEqual(p.prompt, [{ type: 'text', text: 'fixture prompt' }])
      send({ id: 'approve-file', method: 'session/request_permission', params: { sessionId: session,
        toolCall: { toolCallId: 'file', kind: 'read', rawInput: { path: 'fixture.txt' } },
        options: [{ kind: 'allow_once', optionId: 'allow' }, { kind: 'reject_once', optionId: 'deny' }],
      } })
      break
    case 'session/cancel':
      log('turn-interrupted')
      reply(pending.get('prompt'), { stopReason: 'cancelled' })
      break
    case 'session/close':
      reply(id, {})
      break
    case 'turn/start':
      log(method)
      turn = randomUUID()
      reply(id, { turnId: turn, disposition: 'started' })
      if (p.input[0]?.text === 'hold') break
      assert.deepEqual(p.input, [{ type: 'text', text: 'fixture prompt' }])
      event('approval/requested', { sessionId: session, turnId: turn, approvalId: 'file',
        currentRequirementId: { approvalId: 'file', sourceIndex: 0 }, protectedWrite: false,
        subject: { kind: 'fileAccess', access: 'read', path: 'fixture.txt' },
        availableChoices: [{ choiceId: 'deny', decision: 'denied', scope: 'once' },
          { choiceId: 'allow', decision: 'approved', scope: 'once' }],
      })
      break
    case 'approval/decide':
      reply(id, {})
      log('approval-' + p.choiceId)
      event('item/completed', { sessionId: session, item: { turnId: turn, itemId: 'message',
        kind: 'agentMessage', text: 'fixture reply' } })
      event('turn/completed', { sessionId: session, turnId: turn, terminal: 'completed' })
      break
    case 'turn/interrupt':
      log('turn-interrupted')
      reply(id, {})
      event('turn/completed', { sessionId: session, turnId: turn, terminal: 'cancelled' })
      break
    default:
      assert.equal(id, 'approve-file')
      log('approval-' + (message.result?.outcome?.optionId ?? 'cancelled'))
      event('session/update', { sessionId: session, update: { sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'fixture reply' } } })
      reply(pending.get('prompt'), { stopReason: 'end_turn' })
  }
}
