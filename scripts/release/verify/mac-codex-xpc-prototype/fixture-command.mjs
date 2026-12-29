import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const shellExecutables = ['/bin/sh', '/bin/bash', '/bin/zsh']
const controlMethods = ['initialize', 'initialized', 'environment/info', 'environment/status']
const readMethods = ['fs/getMetadata', 'fs/canonicalize', 'fs/readDirectory', 'fs/readFile']

export function createFixedReadAdmission(stage) {
  const directory = pathToFileURL(stage).href
  const paths = new Set([directory, ...['probe.txt', 'AGENTS.md', 'AGENTS.override.md', '.git'].map(
    name => pathToFileURL(join(stage, name)).href)])
  let processId
  return frame => {
    const { id, method, params } = frame
    if (controlMethods.includes(method)) return frame
    if (readMethods.includes(method) && paths.has(params?.path)) return frame
    if (method === 'fs/getMetadataBatch' && Array.isArray(params?.paths)
      && params.paths.length <= paths.size && params.paths.every(path => paths.has(path))) return frame
    if (method === 'process/start') {
      assert(!processId && params?.cwd === directory && typeof params.processId === 'string'
        && /^[a-zA-Z0-9_-]{1,128}$/.test(params.processId), 'synthetic process scope refused')
      const args = params.argv
      assert(Array.isArray(args) && (args.length === 2 && args[0] === '/bin/cat' && args[1] === 'probe.txt'
        || args.length === 3 && shellExecutables.includes(args[0]) && args[1] === '-c' && args[2] === '/bin/cat probe.txt'),
      'synthetic command refused')
      processId = params.processId
      return { id, method, params: { processId, argv: ['/bin/cat', 'probe.txt'], cwd: directory,
        env: { PATH: '/usr/bin:/bin', HOME: stage, TMPDIR: stage }, tty: false, pipeStdin: false, arg0: null } }
    }
    if (method === 'process/read' && processId && processId === params?.processId) {
      assert(params.afterSeq == null || Number.isSafeInteger(params.afterSeq) && params.afterSeq >= 0)
      return { id, method, params: { processId, afterSeq: params.afterSeq, maxBytes: 8192, waitMs: 1000 } }
    }
    throw new Error('synthetic executor request refused')
  }
}
