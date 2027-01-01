// Synthetic ACP/MSP peer. No credentials, filesystem access, or network.
import { createInterface } from 'node:readline'

const provider = process.argv[2]
const disconnect = process.argv[3] === 'disconnect'
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line)
  if (request.id === undefined) continue
  if (disconnect && (request.method === 'session/new' || request.method === 'account/read')) process.exit(0)
  let result
  if (provider === 'acp' && request.method === 'initialize') {
    result = { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } }
  } else if (provider === 'acp' && request.method === 'session/new') {
    if (request.params?.cwd !== 'C:\\synthetic\\workspace') process.exit(2)
    result = { sessionId: 'synthetic-session', configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'synthetic-model', options: [{ value: 'synthetic-model', name: 'Synthetic model' }] }] }
  } else if (provider === 'acp' && request.method === 'session/close') {
    result = {}
  } else if (provider === 'msp' && request.method === 'initialize') {
    result = { experimentalApi: true }
  } else if (provider === 'msp' && request.method === 'account/read') {
    result = { state: 'accountLogin', credentialRequired: true }
  } else if (provider === 'msp' && request.method === 'model/list') {
    result = { models: [{ modelId: 'synthetic-model', displayLabel: 'Synthetic model' }] }
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Unsupported synthetic operation' } }) + '\n')
    continue
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n')
}
