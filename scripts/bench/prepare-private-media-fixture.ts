/** Add an unopened public transcript alias for the synthetic processing/reconnect probe. */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from "node:path"
import { validateFixture } from "./private-media-isolation"

if (!Bun.argv[2]) throw new Error('Pass the synthetic fixture directory')
const root = validateFixture(Bun.argv[2])
const sessions = join(root, 'workspaces', 'bench', 'sessions')
const transcript = await readFile(join(sessions, '261201-bench-images', 'session.jsonl'))
const endOfHeader = transcript.indexOf(10)
if (endOfHeader < 0) throw new Error('Missing transcript header')
const id = '261201-bench-hidden'
const header = JSON.parse(transcript.subarray(0, endOfHeader).toString())
const alias = join(sessions, id)
await mkdir(alias)
await writeFile(join(alias, 'session.jsonl'), Buffer.concat([
  Buffer.from(JSON.stringify({ ...header, id, name: 'Hidden benchmark alias', isPrivate: false, lastUsedAt: 1, lastMessageAt: 1 })),
  transcript.subarray(endOfHeader),
]), { flag: 'wx' })
