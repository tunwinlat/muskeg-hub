import { createHmac, randomBytes } from 'node:crypto'
import { extname } from 'node:path'

/** Random per process: the ids can't be matched across restarts or reversed by guessing paths. */
const PATH_ID_KEY = randomBytes(32)

/** Short keyed hash of a path, so repeat reads of one file correlate in the log without naming it. */
export function filePathLogId(path: string): string {
  return createHmac('sha256', PATH_ID_KEY).update(path).digest('hex').slice(0, 10)
}

/** The extension only when it is short and plain (`.png`), else nothing: it is the one part of a name worth keeping. */
function logExtension(path: string): string {
  const ext = extname(path).toLowerCase()
  return /^\.[a-z0-9]{1,8}$/.test(ext) ? ext : ''
}

/** What a file read RPC reports about one read (#104). */
export interface FileReadLogEntry {
  /** The RPC, for example `readDataUrl`. */
  rpc: string
  /** Path of the file read. Only its extension and a keyed hash are logged, never any part of the name. */
  path: string
  /** Bytes the handler returns (size of the data URL for the data URL RPCs). */
  bytes: number
  /** Time for the whole handler, in milliseconds. */
  ms: number
  /** Part of `ms` spent on path validation and the Private check, before any file I/O. */
  checkMs: number
}

type DebugLogger = { debug: (...args: unknown[]) => void }

/**
 * Debug-level record of one file read RPC, so a slow or repeated image load can be traced from the
 * server log. Successful reads weren't logged before, which made #104 hard to investigate. The path is
 * never logged, not even its base name: stored attachments are named after the user's own files, and
 * debug output goes to the system journal, where it outlives a Private relock. A file is identified by
 * its extension and a short keyed hash of its path, which still shows repeat reads of one file. No
 * content is logged.
 */
export function logFileRead(logger: DebugLogger, entry: FileReadLogEntry): void {
  logger.debug('[file-read]', {
    rpc: entry.rpc,
    ext: logExtension(entry.path),
    id: filePathLogId(entry.path),
    bytes: entry.bytes,
    ms: Math.round(entry.ms),
    checkMs: Math.round(entry.checkMs),
  })
}
