#!/usr/bin/env bun
/**
 * Client-side image decode timing for #104: fetches the full-size data URL and the 256 px preview
 * data URL of one image from a throwaway server, then times `new Image(); img.src = dataUrl;
 * await img.decode()` in a fresh headless Chromium (one browser per repetition, so Blink's image cache
 * can't help). The browser is driven over the DevTools protocol; no Playwright needed.
 *
 *   bun scripts/bench/bench-image-decode.ts --url ws://127.0.0.1:9187 --token TOKEN \
 *     --workspace bench-ws-0001 --image /path/to/big.png --chromium /usr/bin/chromium \
 *     --profile-dir /path/to/scratch-dir [--pin 123456] [--reps 3]
 */

import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'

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
const IMAGE = args.image ?? ''
const CHROMIUM = args.chromium ?? 'chromium'
const PROFILE_ROOT = args['profile-dir'] ?? ''
const PIN = args.pin
const REPS = Number(args.reps ?? 3)
if (!IMAGE || !PROFILE_ROOT) { console.error('--image and --profile-dir are required'); process.exit(2) }

async function fetchDataUrls(): Promise<{ full: string; preview: string }> {
  const ws = new WebSocket(URL_)
  const pending = new Map<string, (r: unknown) => void>()
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => ws.send(JSON.stringify({ id: crypto.randomUUID(), type: 'handshake', protocolVersion: '1.0', workspaceId: WORKSPACE, token: TOKEN }))
    ws.onerror = () => reject(new Error('ws error'))
    ws.onmessage = ev => {
      const env = JSON.parse(String(ev.data)) as Record<string, unknown>
      if (env.type === 'handshake_ack') resolve()
      else if (env.type === 'response') pending.get(String(env.id))?.(env.error ? Promise.reject(new Error(JSON.stringify(env.error))) : env.result)
    }
  })
  const call = (channel: string, ...a: unknown[]) => new Promise<unknown>((res, rej) => {
    const id = crypto.randomUUID()
    pending.set(id, r => Promise.resolve(r).then(res, rej))
    ws.send(JSON.stringify({ id, type: 'request', channel, args: a }))
  })
  if (PIN) await call('workspacePrivate:unlock', WORKSPACE, PIN)
  const full = await call('file:readDataUrl', IMAGE) as string
  const preview = await call('file:readPreviewDataUrl', IMAGE, 256) as string
  ws.close()
  return { full, preview }
}

async function oneRun(dataUrl: string, port: number): Promise<{ decodeMs: number; width: number; height: number }> {
  const profile = mkdtempSync(join(PROFILE_ROOT, 'profile-'))
  const proc = spawn(CHROMIUM, [
    '--headless=new', '--no-sandbox', '--disable-gpu', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore', env: { ...process.env, TMPDIR: PROFILE_ROOT } })
  try {
    let target: { webSocketDebuggerUrl: string } | undefined
    for (let i = 0; i < 100 && !target; i++) {
      await new Promise(r => setTimeout(r, 200))
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json() as Array<{ type: string; webSocketDebuggerUrl: string }>
        target = list.find(t => t.type === 'page')
      } catch (error) { if (i === 99) console.error('last /json error:', error) }
    }
    if (!target) throw new Error('chromium did not start')
    const cdp = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false } as never)
    await new Promise<void>((res, rej) => { cdp.onopen = () => res(); cdp.onerror = () => rej(new Error('cdp error')) })
    const waiters = new Map<number, (m: Record<string, unknown>) => void>()
    cdp.onmessage = ev => {
      const m = JSON.parse(String(ev.data)) as Record<string, unknown>
      if (typeof m.id === 'number') waiters.get(m.id)?.(m)
    }
    let seq = 0
    const send = (method: string, params: unknown) => new Promise<Record<string, unknown>>(res => {
      const id = ++seq
      waiters.set(id, res)
      cdp.send(JSON.stringify({ id, method, params }))
    })
    const expression = `(async () => {
      const url = ${JSON.stringify(dataUrl)};
      const t0 = performance.now();
      const img = new Image();
      img.src = url;
      await img.decode();
      return { decodeMs: performance.now() - t0, width: img.naturalWidth, height: img.naturalHeight };
    })()`
    const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }) as { result?: { result?: { value?: { decodeMs: number; width: number; height: number } }; exceptionDetails?: unknown } }
    cdp.close()
    const value = res.result?.result?.value
    if (!value) throw new Error(`evaluate failed: ${JSON.stringify(res.result?.exceptionDetails ?? res).slice(0, 300)}`)
    return value
  } finally {
    proc.kill('SIGKILL')
  }
}

const { full, preview } = await fetchDataUrls()
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!
const results: Record<string, { decodeMs: number[]; width: number; height: number; chars: number }> = {
  'full PNG data URL': { decodeMs: [], width: 0, height: 0, chars: full.length },
  '256 px preview data URL': { decodeMs: [], width: 0, height: 0, chars: preview.length },
}
let port = 9330 + Math.floor(Math.random() * 500) * 4
async function withRetry(url: string) {
  for (let attempt = 0; ; attempt++) {
    try { return await oneRun(url, port++) } catch (error) { if (attempt >= 3) throw error }
  }
}
for (let i = 0; i < REPS; i++) {
  for (const [label, url] of [['full PNG data URL', full], ['256 px preview data URL', preview]] as const) {
    const r = await withRetry(url)
    results[label]!.decodeMs.push(r.decodeMs)
    results[label]!.width = r.width
    results[label]!.height = r.height
  }
}
console.log('| Image | Data URL size | Decoded size | Decode time (median) | Decoded bitmap (RGBA) |\n|---|---:|---|---:|---:|')
for (const [label, r] of Object.entries(results)) {
  console.log(`| ${label} | ${(r.chars / 1048576).toFixed(2)} MB | ${r.width}x${r.height} | ${median(r.decodeMs).toFixed(0)} ms | ${((r.width * r.height * 4) / 1048576).toFixed(1)} MB |`)
}
process.exit(0)
