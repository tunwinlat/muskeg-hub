/** Opt-in source instrumentation for an isolated loopback benchmark server. */
import { plugin } from 'bun'

plugin({
  name: 'private-media-benchmark',
  setup(build) {
    build.onLoad({ filter: /server-core\/src\/transport\/server\.ts$/ }, async ({ path }) => {
      const original = await Bun.file(path).text()
      function replace(source: string, before: string, after: string) {
        if (source.split(before).length !== 2) throw new Error('Benchmark probe anchor changed: ' + before)
        return source.replace(before, after)
      }
      let source = replace(original, '    try {\n      const result = await Promise.race([', `
    const benchStart = performance.now()
    const benchTrace = (record: object) => console.log('BENCH ' + JSON.stringify({
      id, channel, client: client.id, workspace: client.workspaceId, at: performance.timeOrigin + performance.now(),
      target: typeof args?.[0] === 'string' && /^(sessions:|file:)/.test(channel) ? args[0].split('/').at(-1) : undefined,
      ...record,
    }))
    try {
      const result = await Promise.race([`)
      source = replace(source, '      this.safeSend(client.ws, serializeEnvelope(response))', `
      if (process.env.BENCH_PROCESSING && Array.isArray(result) && channel === 'sessions:get') {
        for (const session of result) if (session.id === process.env.BENCH_PROCESSING) session.isProcessing = true
      }
      const benchHandlerMs = performance.now() - benchStart
      const wire = serializeEnvelope(response)
      const serializeMs = performance.now() - benchStart - benchHandlerMs
      this.safeSend(client.ws, wire)
      benchTrace({ bytes: Buffer.byteLength(wire), handlerMs: benchHandlerMs, serializeMs })`)
      source = replace(source, '      this.sendResponseError(client.ws, id, channel, code, message)', `
      this.sendResponseError(client.ws, id, channel, code, message)
      benchTrace({ error: code, handlerMs: performance.now() - benchStart })`)
      source = replace(source, 'const entry = this.disconnectedClients.get(envelope.reconnectClientId)', `
const entry = process.env.BENCH_EXPIRE_RECONNECT ? undefined : this.disconnectedClients.get(envelope.reconnectClientId)`)
      source = replace(source, '    client.eventBuffer.push(this.pushFilter', `
    if (out[0]?.type === 'session_created') console.log('BENCH ' + JSON.stringify({
      stage: 'session-created-event', client: client.id, workspace: client.workspaceId, target: out[0].sessionId,
      bytes: Buffer.byteLength(data), at: performance.timeOrigin + performance.now(), sent: shouldSend,
    }))
    client.eventBuffer.push(this.pushFilter`)
      return { contents: source, loader: 'ts' }
    })
    build.onLoad({ filter: /server-core\/src\/services\/image-preview\.ts$/ }, async ({ path }) => {
      let source = await Bun.file(path).text()
      const anchor = 'export async function buildImagePreview('
      if (!source.includes(anchor)) throw new Error('Image probe anchor changed')
      const read = 'const bytes = fromHandle ? await readImageBytesWithinLimit(source) : await readFile(source)'
      if (!source.includes(read)) throw new Error('Image read probe anchor changed')
      source = source.replace(read, `
  const readStart = performance.now()
  ${read}
  console.log('BENCH ' + JSON.stringify({ stage: 'preview-source-read', at: performance.timeOrigin + readStart, ms: performance.now() - readStart, bytes: bytes.length }))`)
      return { loader: 'ts', contents: source.replace(anchor, `
export async function buildImagePreview(...args: Parameters<typeof buildImagePreviewMeasured>) {
  const started = performance.now()
  try {
    return await buildImagePreviewMeasured(...args)
  } finally {
    console.log('BENCH ' + JSON.stringify({ stage: 'preview-read-and-encode', at: performance.timeOrigin + started, ms: performance.now() - started }))
  }
}
async function buildImagePreviewMeasured(`) }
    })
  },
})
