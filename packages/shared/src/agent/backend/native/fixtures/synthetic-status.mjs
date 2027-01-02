// Synthetic ACP/MSP peer. No credentials, filesystem access, or network.
import { createInterface } from 'node:readline'

const provider = process.argv[2]
const mode = process.argv[3]
const heldTurn = mode === 'held-turn'
const disconnect = process.argv[3] === 'disconnect'
const signedOut = ['signed-out', 'delayed-login'].includes(process.argv[3])
let deviceSignedOut = process.argv[3] === 'device-success'
let acpSignedOut = ['signed-out', 'acp-status', 'acp-login'].includes(process.argv[3])
let acpModel = 'synthetic-model'
const acpModelOptions = () => [{ id: 'model', category: 'model', type: 'select', currentValue: acpModel,
  options: [{ value: 'synthetic-model', name: 'Synthetic model' },
    ...(['acp-turn', 'acp-login', 'acp-connected'].includes(mode) ? [{ value: 'selected-model', name: 'Selected model' }] : [])] }]
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line)
  if (heldTurn && provider === 'acp' && request.method === 'session/cancel') {
    if (request.params?.sessionId !== 'synthetic-session') process.exit(4)
    process.stderr.write('turn-cancelled\n')
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'synthetic-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late synthetic reply' } } } }) + '\n')
  }
  if (request.id === undefined) continue
  if (disconnect && (request.method === 'session/new' || request.method === 'account/read')) process.exit(0)
  let result
  if (provider === 'acp' && request.method === 'initialize') {
    result = { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } }
    if (['acp-status', 'acp-login'].includes(process.argv[3])) result.authMethods = [{ id: 'oauth-personal', type: 'agent' }]
  } else if (provider === 'acp' && request.method === 'session/new') {
    if (request.params?.cwd !== 'C:\\synthetic\\workspace') process.exit(2)
    if (acpSignedOut) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'Synthetic signed-out state' } }) + '\n')
      continue
    }
    result = { sessionId: 'synthetic-session', configOptions: acpModelOptions() }
  } else if (provider === 'acp' && request.method === 'session/set_config_option' && mode === 'acp-turn') {
    if (request.params?.sessionId !== 'synthetic-session' || request.params.configId !== 'model' || request.params.value !== 'selected-model') process.exit(3)
    acpModel = request.params.value
    result = { configOptions: acpModelOptions() }
  } else if (provider === 'acp' && request.method === 'session/close') {
    result = {}
  } else if (provider === 'acp' && request.method === 'authenticate' && process.argv[3] === 'acp-login') {
    acpSignedOut = false
    result = {}
  } else if (provider === 'acp' && request.method === 'session/prompt' && heldTurn) {
    process.stderr.write('turn-waiting\n')
    continue
  } else if (provider === 'acp' && request.method === 'session/prompt' && mode === 'acp-turn') {
    if (acpModel !== 'selected-model') process.exit(3)
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'synthetic-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'synthetic acp reply' } } } }) + '\n')
    result = { stopReason: 'end_turn' }
  } else if (provider === 'msp' && request.method === 'initialize') {
    result = { experimentalApi: true }
  } else if (provider === 'msp' && request.method === 'account/read') {
    result = { state: signedOut || deviceSignedOut ? 'loggedOut' : 'accountLogin', credentialRequired: true }
  } else if (provider === 'msp' && request.method === 'account/loginStart' && process.argv[3] === 'device-success') {
    deviceSignedOut = false
    result = { verificationUrl: 'https://auth.meta.com/device', userCode: 'TEST-CODE' }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n')
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'account/loginCompleted', params: { outcome: 'granted' } }) + '\n')
    continue
  } else if (provider === 'msp' && request.method === 'session/start' && (mode === 'synthetic-turn' || heldTurn)) {
    if (request.params?.workspaceRoot !== 'C:\\synthetic\\workspace') process.exit(2)
    if (request.params.modelId !== 'synthetic-model') process.exit(3)
    result = { session: { sessionId: 'session', modelId: request.params.modelId, workspaceRoot: request.params.workspaceRoot, activeTurnId: null } }
  } else if (provider === 'msp' && request.method === 'session/setApprovalMode' && (mode === 'synthetic-turn' || heldTurn)) {
    result = { status: 'accepted', applyOutcome: 'completed', effectiveMode: { mode: 'denyUnmatched' } }
  } else if (provider === 'msp' && request.method === 'turn/start' && (mode === 'synthetic-turn' || heldTurn)) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { turnId: 'turn', disposition: 'started' } }) + '\n')
    if (heldTurn) {
      process.stderr.write('turn-waiting\n')
      continue
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'item/completed', params: { sessionId: 'session', item: { turnId: 'turn', itemId: 'message', kind: 'agentMessage', text: 'synthetic reply' } } }) + '\n')
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { sessionId: 'session', turnId: 'turn', terminal: 'completed' } }) + '\n')
    continue
  } else if (provider === 'msp' && request.method === 'turn/interrupt' && heldTurn) {
    if (request.params?.sessionId !== 'session') process.exit(4)
    process.stderr.write('turn-cancelled\n')
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'item/completed', params: { sessionId: 'session', item: { turnId: 'turn', itemId: 'message', kind: 'agentMessage', text: 'late synthetic reply' } } }) + '\n')
    result = {}
  } else if (provider === 'msp' && request.method === 'account/loginStart' && process.argv[3] === 'delayed-login') {
    process.stderr.write('waiting\n')
    continue
  } else if (provider === 'msp' && request.method === 'account/loginCancel' && process.argv[3] === 'delayed-login') {
    process.stderr.write('cancelled\n')
    result = { cancelled: true }
  } else if (provider === 'msp' && request.method === 'model/list') {
    result = { models: [{ modelId: 'synthetic-model', displayLabel: 'Synthetic model' }] }
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Unsupported synthetic operation' } }) + '\n')
    continue
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n')
}
