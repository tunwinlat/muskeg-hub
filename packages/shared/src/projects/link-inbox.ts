import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteFileSync } from '../utils/files.ts'
import { readTextNoFollow } from './safe-file.ts'

export interface ProjectLinkMessage {
  id: string
  linkId: string
  fromProjectId: string
  fromSessionId: string
  toProjectId: string
  toSessionId: string
  text: string
}
const LIMIT = 100
const MAX_BYTES = 1024 * 1024
function valid(record: unknown): record is ProjectLinkMessage {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false
  const value = record as Record<string, unknown>
  return ['id', 'linkId', 'fromProjectId', 'fromSessionId', 'toProjectId', 'toSessionId'].every(k => typeof value[k] === 'string' && (value[k] as string).length > 0 && (value[k] as string).length <= 200) && typeof value.text === 'string' && value.text.length > 0 && value.text.length <= 8000
}
export function readProjectLinkInbox(directory: string): ProjectLinkMessage[] {
  const result = readTextNoFollow(join(directory, 'project-link-inbox.json'), MAX_BYTES)
  if (result.problem || result.truncated) throw new Error('PROJECT_LINK_UNAVAILABLE')
  if (result.text === null) return []
  try {
    const data: unknown = JSON.parse(result.text)
    if (!Array.isArray(data) || data.length > LIMIT || !data.every(valid)) throw new Error()
    return data
  } catch { throw new Error('PROJECT_LINK_UNAVAILABLE') }
}
export function writeProjectLinkInbox(directory: string, messages: ProjectLinkMessage[]): void {
  if (messages.length > LIMIT || !messages.every(valid)) throw new Error('PROJECT_LINK_UNAVAILABLE')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const data = JSON.stringify(messages)
  if (Buffer.byteLength(data) > MAX_BYTES) throw new Error('PROJECT_LINK_UNAVAILABLE')
  atomicWriteFileSync(join(directory, 'project-link-inbox.json'), data, { mode: 0o600 })
}
