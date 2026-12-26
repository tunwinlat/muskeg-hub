import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { open, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import { extract } from 'tar'
import type { NativeArtifact } from './artifact-catalog.ts'

export type NativePayloadFetch = (url: string, options: RequestInit) => Promise<Response>

const MAX_TAR_BYTES = 1024 * 1024 * 1024

async function* readPayload(body: NonNullable<Response['body']>) {
  const reader = body.getReader()
  let complete = false
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) {
        complete = true
        return
      }
      yield chunk.value
    }
  } finally {
    if (!complete) await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export async function stageNativePayload(
  artifact: NativeArtifact,
  directory: string,
  signal: AbortSignal,
  onVerifying: () => void,
  fetchPayload: NativePayloadFetch = fetch,
): Promise<string> {
  const response = await fetchPayload(artifact.url, { redirect: 'error', signal })
  if (response.status !== 200 || !response.body) throw new Error('download')
  const advertised = response.headers.get('content-length')
  if (advertised !== null && Number(advertised) !== artifact.size) {
    await response.body.cancel()
    throw new Error('size')
  }

  const payload = join(directory, '.payload')
  const hash = createHash(artifact.algorithm)
  let size = 0
  const verifyStream = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length
      if (size > artifact.size) return callback(new Error('size'))
      hash.update(chunk)
      callback(null, chunk)
    },
  })
  await pipeline(Readable.from(readPayload(response.body), { objectMode: false }), verifyStream,
    createWriteStream(payload, { flags: 'wx', mode: 0o600 }), { signal })
  onVerifying()
  if (size !== artifact.size || hash.digest('hex') !== artifact.digest) throw new Error('integrity')

  const executable = join(directory, artifact.platform === 'win32' ? 'runtime.exe' : 'runtime')
  if (artifact.format === 'antigravity-tar') {
    let inflated = 0
    let found = false
    let invalid = false
    const bounded = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        inflated += chunk.length
        callback(inflated > MAX_TAR_BYTES ? new Error('archive size') : null, chunk)
      },
    })
    const tarPath = join(directory, '.archive')
    await pipeline(createReadStream(payload), createGunzip(), bounded,
      createWriteStream(tarPath, { flags: 'wx', mode: 0o600 }), { signal })
    signal.throwIfAborted()
    await extract({
      file: tarPath, cwd: directory, strict: true, preserveOwner: false,
      filter(path, entry) {
        if (path !== 'antigravity') return false
        if (found || entry.type !== 'File') { invalid = true; return false }
        found = true
        return true
      },
    })
    await unlink(tarPath)
    signal.throwIfAborted()
    if (!found || invalid) throw new Error('archive entry')
    await rename(join(directory, 'antigravity'), executable)
  } else {
    await rename(payload, executable)
  }
  await verifyNativeArchitecture(executable, artifact)
  return executable
}

async function verifyNativeArchitecture(executable: string, artifact: NativeArtifact) {
  const openFile = await open(executable, 'r')
  try {
    const header = Buffer.alloc(64)
    if ((await openFile.read(header)).bytesRead !== header.length) throw new Error('executable header')
    if (artifact.platform === 'linux') {
      if (header.readUInt32BE(0) === 0x7f454c46 && header[4] === 2 && header[5] === 1 &&
        header.readUInt16LE(18) === 0x3e && artifact.arch === 'x64') return
    }
    if (artifact.platform === 'darwin') {
      const cpu = artifact.arch === 'arm64' ? 0x0100000c : 0x01000007
      if (header.readUInt32LE(0) === 0xfeedfacf && header.readUInt32LE(4) === cpu) return
    }
    if (artifact.platform === 'win32' && header.readUInt16LE(0) === 0x5a4d) {
      const position = header.readUInt32LE(60)
      const pe = Buffer.alloc(6)
      if (position >= header.length && position < 1024 * 1024 &&
        (await openFile.read(pe, 0, pe.length, position)).bytesRead === pe.length &&
        pe.readUInt32LE(0) === 0x00004550 && pe.readUInt16LE(4) === 0x8664 && artifact.arch === 'x64') return
    }
    throw new Error('executable architecture')
  } finally {
    await openFile.close()
  }
}
