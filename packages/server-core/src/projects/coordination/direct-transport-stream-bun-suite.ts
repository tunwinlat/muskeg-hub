import { expect, test } from 'bun:test'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { createLoopbackCoordinationTransportForTest } from './direct-transport.ts'
import { completeOpenAICoordination, OPENAI_COORDINATION_MODEL } from './openai-completion.ts'

test('Bun closes the Node TLS peer socket after rejecting an unended 129 KiB response', async () => {
  const bundle = await Bun.build({
    entrypoints: [import.meta.dir + '/direct-transport-stream-origin.ts'],
    target: 'node',
  })
  expect(bundle.success).toBe(true)
  const origin = Bun.spawn(['node', '--input-type=module'], {
    stdin: bundle.outputs[0], stdout: 'pipe', stderr: 'inherit',
  })
  const lines = createInterface({ input: Readable.fromWeb(origin.stdout) })
  const output = lines[Symbol.asyncIterator]()
  try {
    const ready = await output.next()
    if (ready.done) throw new Error('TLS origin exited before listening')
    const { port, cert } = JSON.parse(ready.value)
    const transport = createLoopbackCoordinationTransportForTest(port, cert)
    // Let the origin watchdog expire before the request deadline can close the socket.
    await expect(completeOpenAICoordination(transport, {
      configuredModel: OPENAI_COORDINATION_MODEL,
      apiKey: 'synthetic-coordination-token-sentinel',
      brief: 'synthetic coordination brief sentinel',
      signal: new AbortController().signal,
      deadline: Date.now() + 10_000,
      beforeDispatch: () => true,
    })).rejects.toThrow(/^COORDINATION_PROVIDER_FAILED$/)

    const closure = await output.next()
    if (closure.done) throw new Error('TLS origin exited without observing peer socket closure')
    const { closeMs } = JSON.parse(closure.value)
    expect(closeMs).toBeGreaterThanOrEqual(0)
    expect(closeMs).toBeLessThan(4000)
    expect(await origin.exited).toBe(0)
    console.log(`Node TLS origin observed peer socket closure after ${closeMs} ms`)
  } finally {
    lines.close()
    if (origin.exitCode === null) origin.kill()
    await origin.exited
  }
}, 5000)
