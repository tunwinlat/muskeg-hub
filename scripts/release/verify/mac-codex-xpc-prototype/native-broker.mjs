import assert from 'node:assert/strict'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

function proofMatches(actual, expected) {
  return typeof actual === 'string' && Buffer.byteLength(actual) === Buffer.byteLength(expected)
    && timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
}

// The token and pathname belong to a disposable broker directory. The separate,
// bundled XPC connection pins both test peers by code requirement.
export async function startNativeExecutor(app, scope, outsideRead) {
  const directory = mkdtempSync('/private/tmp/mhx.')
  const socketPath = join(directory, 'control')
  const tokenPath = join(directory, 'proof')
  const proof = randomUUID()
  writeFileSync(tokenPath, proof + '\n', { mode: 0o600, flag: 'wx' })
  const ready = Promise.withResolvers()
  let active
  let worker
  let report
  let onMessage
  let onClose
  let transportClosed = false
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      open(socket) { socket.data = { buffer: '' } },
      data(socket, data) {
        try {
          socket.data.buffer += data.toString('utf8')
          assert(socket.data.buffer.length < 4_000_000)
          const lines = socket.data.buffer.split('\n')
          socket.data.buffer = lines.pop()
          for (const line of lines) {
            if (!line.trim()) continue
            const frame = JSON.parse(line)
            if (socket !== active) {
              assert(!active && proofMatches(frame.proof, proof))
              assert(typeof frame.workspace === 'string' && frame.workspace.startsWith('/') && frame.workspace.endsWith('/' + scope))
              assert(Number.isSafeInteger(frame.pid) && frame.pid > 0)
              active = socket
              report = { workspace: frame.workspace, pid: frame.pid }
              ready.resolve(report)
            } else {
              assert(onMessage, 'unsolicited worker data')
              onMessage(frame)
            }
          }
        } catch {
          socket.end()
          if (!report) ready.reject(new Error('broker proof refused'))
        }
      },
      close(socket) {
        if (socket !== active) return
        transportClosed = true
        onClose?.()
      },
      error(socket) { socket.end() },
    },
  })
  let deadline
  try {
    worker = Bun.spawn(['/usr/bin/open', '-n', '-W', app, '--args', socketPath, tokenPath, scope, outsideRead], {
      stdout: 'ignore', stderr: 'ignore',
    })
    worker.exited.then(() => {
      if (!report) ready.reject(new Error('broker application exited before authenticated worker startup'))
    })
    deadline = setTimeout(() => ready.reject(new Error('authenticated worker startup timed out')), 22_000)
    await ready.promise
  } catch (error) {
    server.stop(true)
    worker?.kill()
    rmSync(directory, { recursive: true, force: true })
    throw error
  } finally {
    clearTimeout(deadline)
  }
  let closing
  return {
    ...report,
    isConnected() { return !transportClosed && active !== undefined },
    subscribe(message, closed) {
      onMessage = message
      onClose = closed
    },
    send(line) {
      const data = Buffer.from(line)
      assert.equal(active.write(data), data.length, 'broker transport rejected executor input')
    },
    close() {
      closing ??= (async () => {
        active.end()
        server.stop(true)
        const result = await Promise.race([worker.exited, Bun.sleep(8_000).then(() => null)])
        rmSync(directory, { recursive: true, force: true })
        assert.equal(result, 0, 'broker did not exit after executor transport closed')
        assert.throws(() => process.kill(report.pid, 0), error => error.code === 'ESRCH')
      })()
      return closing
    },
  }
}
