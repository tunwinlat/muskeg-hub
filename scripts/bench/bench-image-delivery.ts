#!/usr/bin/env bun
/**
 * Image and transcript delivery timings against a throwaway server (#104). Pair with
 * make-image-session.ts. Reports, over one WebSocket RPC connection like the Web UI and the desktop
 * thin client use:
 *
 *  - sessions:getMessages for the image-heavy session: wire bytes, round trip (cold = the server
 *    reads and parses session.jsonl, warm = it only serialises) and client JSON.parse time;
 *  - file:readDataUrl vs file:readPreviewDataUrl for the session's big PNG: bytes, cold vs cached;
 *  - head-of-line blocking: latency of a tiny RPC (sessions:getMetadata) alone and while a big read is
 *    in flight on the same socket.
 *
 *   bun scripts/bench/bench-image-delivery.ts --url ws://127.0.0.1:9187 --token TOKEN \
 *     --workspace bench-ws-0001 --session 261201-bench-images --image /path/to/big.png [--pin 123456] [--reps 5]
 *
 * With `--pin`, Private is enabled for the workspace (if it is not yet) and unlocked on this connection,
 * so the code path is the one a private session takes (`assertCanSeeSession`, `assertPathReadable`).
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
const IMAGE = args.image ?? ''
const PIN = args.pin
const REPS = Number(args.reps ?? 5)
if (!IMAGE) { console.error('--image /path/to/big.png is required'); process.exit(2) }

const kb = (n: number) => `${(n / 1024).toFixed(0)} KB`
const mb = (n: number) => `${(n / 1048576).toFixed(2)} MB`
const ms = (n: number) => `${n.toFixed(0)} ms`
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!

interface Reply { result: unknown; bytes: number; arrivedAt: number; parseMs: number; sentAt: number }
const pending = new Map<string, (r: Reply | Error) => void>()

const ws = new WebSocket(URL_)
await new Promise<void>((resolve, reject) => {
  ws.onopen = () => ws.send(JSON.stringify({ id: crypto.randomUUID(), type: 'handshake', protocolVersion: '1.0', workspaceId: WORKSPACE, token: TOKEN }))
  ws.onerror = e => reject(new Error(`ws error: ${String((e as ErrorEvent).message ?? e)}`))
  ws.onmessage = ev => {
    const arrivedAt = performance.now()
    const raw = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString('utf8')
    const t0 = performance.now()
    const env = JSON.parse(raw) as Record<string, unknown>
    const parseMs = performance.now() - t0
    if (env.type === 'handshake_ack') { resolve(); return }
    if (env.type === 'response' && typeof env.id === 'string') {
      const cb = pending.get(env.id)
      pending.delete(env.id)
      if (!cb) return
      if (env.error) cb(new Error(JSON.stringify(env.error)))
      else cb({ result: env.result, bytes: Buffer.byteLength(raw), arrivedAt, parseMs, sentAt: 0 })
    }
  }
  setTimeout(() => reject(new Error('handshake timeout')), 15000)
})

function call(channel: string, ...a: unknown[]): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID()
    const sentAt = performance.now()
    pending.set(id, r => (r instanceof Error ? reject(r) : resolve({ ...r, sentAt })))
    ws.send(JSON.stringify({ id, type: 'request', channel: channel, args: a }))
  })
}
const rtt = (r: Reply) => r.arrivedAt - r.sentAt

if (PIN) {
  const en = await call('workspacePrivate:enable', WORKSPACE, PIN).catch(e => ({ result: String(e) }) as never)
  const un = await call('workspacePrivate:unlock', WORKSPACE, PIN)
  console.log(`private: enable=${JSON.stringify((en as Reply).result)} unlock=${JSON.stringify(un.result)}`)
}

const rows: Array<[string, string, string]> = []
const add = (what: string, value: string, note = '') => rows.push([what, value, note])

// ---- transcript
const first = await call('sessions:getMessages', SESSION)
const nMsgs = ((first.result as { messages?: unknown[] }).messages ?? []).length
add('getMessages cold (read+parse+serialise+send)', ms(rtt(first)), `${nMsgs} messages, frame ${mb(first.bytes)}`)
const warm: Reply[] = []
for (let i = 0; i < REPS; i++) warm.push(await call('sessions:getMessages', SESSION))
add('getMessages warm (serialise+send)', ms(median(warm.map(rtt))), `median of ${REPS}`)
add('  of which client JSON.parse of the frame', ms(median(warm.map(r => r.parseMs))), 'main-thread block in the renderer')

// ---- images
const full: Reply[] = []
for (let i = 0; i < REPS; i++) full.push(await call('file:readDataUrl', IMAGE))
const fullLen = (full[0]!.result as string).length
add('readFileDataUrl (full PNG)', ms(median(full.map(rtt))), `frame ${mb(full[0]!.bytes)}, median of ${REPS}`)
add('  client JSON.parse of that frame', ms(median(full.map(r => r.parseMs))), '')
for (const size of [64, 256]) {
  const cold = await call('file:readPreviewDataUrl', IMAGE, size)
  const hot: Reply[] = []
  for (let i = 0; i < REPS; i++) hot.push(await call('file:readPreviewDataUrl', IMAGE, size))
  add(`readFilePreviewDataUrl ${size}px cold`, ms(rtt(cold)), `frame ${kb(cold.bytes)}`)
  add(`readFilePreviewDataUrl ${size}px cached`, ms(median(hot.map(rtt))), `median of ${REPS}`)
}

// ---- head-of-line blocking: a tiny RPC alone, then while a big read is in flight
const small = async () => rtt(await call('sessions:getMetadata', SESSION))
const idle: number[] = []
for (let i = 0; i < REPS * 2; i++) idle.push(await small())
add('tiny RPC (getMetadata), idle socket', ms(median(idle)), `median of ${REPS * 2}`)

async function underLoad(label: string, load: () => Promise<Reply>, parallelLoads: number) {
  const samples: number[] = []
  for (let i = 0; i < REPS; i++) {
    const loads = Array.from({ length: parallelLoads }, () => load())
    await new Promise(r => setTimeout(r, 1)) // let the first frame start
    samples.push(await small())
    await Promise.all(loads)
  }
  add(`tiny RPC while ${label} is in flight`, ms(median(samples)), `max ${ms(Math.max(...samples))}`)
}
await underLoad('1 full-size readDataUrl', () => call('file:readDataUrl', IMAGE), 1)
await underLoad('2 full-size readDataUrl (#102 cap)', () => call('file:readDataUrl', IMAGE), 2)
await underLoad('getMessages', () => call('sessions:getMessages', SESSION), 1)

console.log(`\nfull PNG data URL: ${mb(fullLen)} of text for the file read\n`)
console.log('| Measurement | Value | Note |\n|---|---:|---|')
for (const [a, b, c] of rows) console.log(`| ${a} | ${b} | ${c} |`)
ws.close()
process.exit(0)
