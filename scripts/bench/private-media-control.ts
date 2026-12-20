#!/usr/bin/env bun
/** Create a second connection to the synthetic fixture, without opening a UI panel. */
import { readRun, verifyServer } from "./private-media-isolation"
const [run, operation] = Bun.argv.slice(2)
if (!["enable", "create", "branch"].includes(operation)) throw new Error("Unknown operation")
const state = readRun(run)
verifyServer(state)
const workspaceId = 'bench-ws-0001'
const ws = new WebSocket('ws://127.0.0.1:' + state.serverPort)
function call(type: string, fields: object) {
  return new Promise<any>((resolve, reject) => {
    const id = crypto.randomUUID()
    const timer = setTimeout(() => reject(new Error('Fixture RPC timeout')), 10_000)
    function receive(event: MessageEvent) {
      const reply = JSON.parse(String(event.data))
      if (reply.id !== id) return
      ws.removeEventListener('message', receive)
      clearTimeout(timer)
      if (reply.error) reject(new Error(reply.error.message, { cause: reply.error.code }))
      else resolve(reply.result ?? reply)
    }
    ws.addEventListener('message', receive)
    ws.send(JSON.stringify({ id, type, ...fields }))
  })
}
await new Promise<void>((resolve, reject) => {
  ws.onopen = () => resolve()
  ws.onerror = reject
})
const rpc = (channel: string, ...args: unknown[]) => call('request', { channel, args })
try {
  const hello = await call('handshake', {
    workspaceId, protocolVersion: '1.0', token: 'synthetic-private-media-benchmark-token',
  })
  console.log(JSON.stringify({ client: hello.clientId, operation, at: Date.now() }))
  if (operation === 'enable') {
    const result = await rpc('workspacePrivate:enable', workspaceId, '123456')
    console.log(JSON.stringify({ ok: result.ok, enabled: result.enabled }))
  } else if (operation === 'create') {
    const result = await rpc('sessions:create', workspaceId, {})
    console.log(JSON.stringify({ created: result.id }))
  } else if (operation === 'branch') {
    const id = '261201-bench-images'
    const unlocked = await rpc("workspacePrivate:unlock", workspaceId, "123456")
    if (!unlocked.ok) throw new Error("Second fixture connection did not unlock")
    const source = await rpc('sessions:getMessages', id)
    try {
      const result = await rpc('sessions:create', workspaceId,
        { branchFromSessionId: id, branchFromMessageId: source.messages.at(-1).id })
      console.log(JSON.stringify({ branched: result.id }))
    } catch (error) {
      console.log(JSON.stringify({ branchRefused: String(error), code: error instanceof Error ? error.cause : undefined }))
    }
  } else throw new Error('Unknown operation')
} finally {
  ws.close()
}
