#!/usr/bin/env bun
/**
 * Add one image-heavy "private-style" session to a fixture config dir made by make-long-session.ts
 * (or any config dir with a workspace). Placeholder content only; no LLM calls.
 *
 * The session mimics what #104 describes: user messages that carry pasted screenshots stored inline in
 * `session.jsonl` (`attachments[].resizedBase64` and `thumbnailBase64`), plus one big generated PNG
 * under `data/media/` shown through an ```image-preview block, which the client reads over RPC.
 *
 *   bun scripts/bench/make-image-session.ts --out /path/to/fixture [--slug bench] [--id 261201-bench-images]
 *     [--images 16] [--resized-kb 280] [--thumb-kb 100] [--big-png-mb 5] [--private]
 *
 * `--private` marks the session `isPrivate` in the header. The workspace still needs Private turned on
 * (`workspacePrivate:enable`) and unlocked on the connection, which bench-image-delivery.ts does.
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { deflateSync } from 'node:zlib'
import { randomBytes } from 'node:crypto'

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (!a.startsWith('--')) throw new Error(`Unexpected argument: ${a}`)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) out[a.slice(2)] = 'true'
    else { out[a.slice(2)] = next; i++ }
  }
  return out
}
const args = parseArgs(process.argv.slice(2))
if (!args.out || args.out === 'true') {
  console.error('Usage: bun scripts/bench/make-image-session.ts --out /path/to/fixture [--images 16] [--private]')
  process.exit(2)
}
const OUT = resolve(args.out)
const SLUG = args.slug ?? 'bench'
const ID = args.id ?? '261201-bench-images'
const IMAGES = Number(args.images ?? 16)
const RESIZED_KB = Number(args['resized-kb'] ?? 280)
const THUMB_KB = Number(args['thumb-kb'] ?? 100)
const BIG_PNG_MB = Number(args['big-png-mb'] ?? 5)
const PRIVATE = args.private === 'true'

const { writeSessionJsonl } = await import('../../packages/shared/src/sessions/jsonl.ts')
type StoredMessage = import('../../packages/core/src/types/message.ts').StoredMessage
type StoredSession = import('../../packages/shared/src/sessions/types.ts').StoredSession

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()
function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td))
  return Buffer.concat([len, td, crc])
}

/**
 * An RGB PNG of `w`x`h` whose file size is about `targetBytes`: the top rows are random noise (they
 * don't compress), the rest is a smooth gradient (it does), like a screenshot with a photo in it.
 */
function makePng(w: number, h: number, targetBytes: number): Buffer {
  const rowLen = w * 3 + 1
  const noiseRows = Math.min(h, Math.max(1, Math.round(targetBytes / (w * 3))))
  const raw = Buffer.alloc(rowLen * h)
  const noise = randomBytes(rowLen * noiseRows)
  for (let y = 0; y < h; y++) {
    const row = y * rowLen
    raw[row] = 0
    if (y < noiseRows) {
      for (let x = 0; x < w * 3; x++) raw[row + 1 + x] = noise[row + 1 + x]!
    } else {
      for (let x = 0; x < w * 3; x++) raw[row + 1 + x] = ((x >> 3) + y) & 0xff
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0)),
  ])
}

const WORKSPACE_ROOT = join(OUT, 'workspaces', SLUG)
const dir = join(WORKSPACE_ROOT, 'sessions', ID)
for (const sub of ['attachments', 'data/media', 'long_responses', 'plans', 'downloads']) mkdirSync(join(dir, sub), { recursive: true })

const uid = (n: number) => `00000000-0000-4000-a000-${String(n).padStart(12, '0')}`
const messages: StoredMessage[] = []
let ts = Date.UTC(2026, 11, 1, 9, 0, 0)

for (let i = 0; i < IMAGES; i++) {
  ts += 60_000
  // A pasted screenshot: the app stores the original as a file, the resized copy and a thumbnail inline.
  const resized = makePng(1400, 900, RESIZED_KB * 1024 * 0.75).toString('base64')
  const thumb = makePng(320, 200, THUMB_KB * 1024 * 0.75).toString('base64')
  const aid = uid(i + 1)
  const stored = join(dir, 'attachments', `${aid}_pasted-image-${i + 1}.png`)
  writeFileSync(stored, Buffer.from(resized, 'base64'))
  messages.push({
    id: `msg-${ts}-u${i}`, type: 'user', content: `Screenshot ${i + 1}: what is wrong with this layout?`, timestamp: ts,
    attachments: [{
      id: aid, type: 'image', name: `pasted-image-${i + 1}.png`, mimeType: 'image/png', size: Math.floor(resized.length * 0.75),
      wasResized: true, resizedBase64: resized, storedPath: stored, thumbnailBase64: thumb,
    }],
  } as unknown as StoredMessage)
  ts += 20_000
  messages.push({ id: `msg-${ts}-a${i}`, type: 'assistant', content: `The spacing in screenshot ${i + 1} is uneven.`, timestamp: ts, isIntermediate: false } as StoredMessage)
}

// One large generated image the client reads with readFileDataUrl / readFilePreviewDataUrl.
const big = makePng(2880, 1800, BIG_PNG_MB * 1024 * 1024)
const bigPath = join(dir, 'data', 'media', 'image-20261201-090000-fixture-big.png')
writeFileSync(bigPath, big)
ts += 30_000
messages.push({
  id: `msg-${ts}-big`, type: 'assistant', timestamp: ts, isIntermediate: false,
  content: 'Here is the render.\n\n```image-preview\n' + JSON.stringify({ src: bigPath, title: 'Render' }, null, 2) + '\n```',
} as StoredMessage)

const session = {
  id: ID, workspaceRootPath: WORKSPACE_ROOT, name: 'Bench images', createdAt: Date.UTC(2026, 11, 1, 9, 0, 0),
  lastUsedAt: ts, lastMessageAt: ts, sessionStatus: 'todo', labels: [], permissionMode: 'allow-all', model: 'example-model',
  isPrivate: PRIVATE || undefined, lastFinalMessageId: messages.at(-1)!.id, messages,
  tokenUsage: { inputTokens: 1000, outputTokens: 1000, totalTokens: 2000, contextTokens: 1000, costUsd: 0 },
} as unknown as StoredSession
writeSessionJsonl(join(dir, 'session.jsonl'), session)
console.log(JSON.stringify({ id: ID, dir, bigPng: bigPath, bigPngBytes: big.length, images: IMAGES, private: PRIVATE }))
