#!/usr/bin/env bun
/**
 * What a second window receives when a session appears (#104): connects two clients to a throwaway
 * server, lets client A branch a session, and records on client B the `session_created` event and the
 * size of the two replies B could fetch for it: the full transcript (what `session_created` used to
 * trigger) and the metadata (what it triggers now).
 *
 *   bun scripts/bench/probe-background-fetch.ts --url ws://127.0.0.1:9187 --token TOKEN \
 *     --workspace bench-ws-0001 --session 261201-bench-images [--pin 123456]
 */

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (!a.startsWith('--')) continue
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) out[a.slice(2)] = 'true'
    else { out[a.slice(2)] = next; i++ }
  }
  return out
}
const args = parseArgs(process.argv.slice(2))
const URL_ = args.url ?? 'ws://127.0.0.1:9187'
const TOKEN = args.token ?? ''
const WORKSPACE = args.workspace ?? 'bench-ws-0001'
const SESSION = args.session ?? '261201-bench-images'
const PIN = args.pin

interface Client {
  call: (channel: string, ...a: unknown[]) => Promise<{ result: unknown; bytes: number }>
  events: Array<Record<string, unknown>>
  close: () => void
}

function connect(): Promise<Client> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(URL_)
    const pending = new Map<string, (env: Record<string, unknown>, bytes: number) => void>()
    const events: Array<Record<string, unknown>> = []
    ws.onopen = () => ws.send(JSON.stringify({ id: crypto.randomUUID(), type: 'handshake', protocolVersion: '1.0', workspaceId: WORKSPACE, token: TOKEN }))
    ws.onerror = () => reject(new Error('ws error'))
    ws.onmessage = ev => {
      const raw = String(ev.data)
      const env = JSON.parse(raw) as Record<string, unknown>
      if (env.type === 'handshake_ack') {
        resolve({
          events,
          close: () => ws.close(),
          call: (channel, ...a) => new Promise((res, rej) => {
            const id = crypto.randomUUID()
            pending.set(id, (e, b) => (e.error ? rej(new Error(JSON.stringify(e.error))) : res({ result: e.result, bytes: b })))
            ws.send(JSON.stringify({ id, type: 'request', channel, args: a }))
          }),
        })
      } else if (env.type === 'response') pending.get(String(env.id))?.(env, Buffer.byteLength(raw))
      else events.push(env)
    }
    setTimeout(() => reject(new Error('handshake timeout')), 15000)
  })
}

const a = await connect()
const b = await connect()
if (PIN) {
  await a.call('workspacePrivate:unlock', WORKSPACE, PIN)
  await b.call('workspacePrivate:unlock', WORKSPACE, PIN)
}
const source = (await a.call('sessions:getMessages', SESSION)).result as { messages: Array<{ id: string }> }
const lastMessageId = source.messages.at(-1)!.id
// A branch needs a live agent context (it refuses on a fixture that never ran a turn), so fall back to a
// plain new session for the event; the cost of fetching a branch is the cost of fetching its source.
let branched = true
const created = await a.call('sessions:create', WORKSPACE, { branchFromSessionId: SESSION, branchFromMessageId: lastMessageId })
  .catch(() => { branched = false; return a.call('sessions:create', WORKSPACE, {}) })
const branchId = (created.result as { id: string }).id
await new Promise(r => setTimeout(r, 500))

const sessionCreatedOnA = a.events.filter(e => JSON.stringify(e).includes('session_created') && JSON.stringify(e).includes(branchId)).length
const sessionCreatedOnB = b.events.filter(e => JSON.stringify(e).includes('session_created') && JSON.stringify(e).includes(branchId)).length
const costOf = branched ? branchId : SESSION
const full = await b.call('sessions:getMessages', costOf)
const meta = await b.call('sessions:getMetadata', costOf)
console.log(JSON.stringify({
  createdSessionId: branchId,
  createdAsBranch: branched,
  sizesMeasuredFor: costOf,
  sessionCreatedReceivedByCreator: sessionCreatedOnA,
  sessionCreatedReceivedByOtherWindow: sessionCreatedOnB,
  fullTranscriptBytes: full.bytes,
  metadataBytes: meta.bytes,
  metadataMessageCount: (meta.result as { messageCount?: number }).messageCount,
}, null, 2))
await a.call('sessions:delete', branchId).catch(() => {})
a.close()
b.close()
process.exit(0)
