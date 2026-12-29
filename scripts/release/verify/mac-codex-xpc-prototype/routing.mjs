// Local-only qualification of the pinned vendor protocol. The production transport is unchanged.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { startNativeExecutor } from './native-broker.mjs'
import { verifyFixtureLifetime } from './lifetime.mjs'
import { startPackagedFixture } from './packaged-app.mjs'
import { createFixedReadAdmission } from './fixture-command.mjs'

const [binaryArg, rootArg, receipt, mode = 'registered', nativeBundle, productBundle] = process.argv.slice(2)
assert(binaryArg && rootArg && receipt && ['registered', 'configured-only', 'native-xpc', 'installed-app'].includes(mode))
const testInstalledApp = mode === 'installed-app'
const useNativeBroker = mode === 'native-xpc' || testInstalledApp
const configureExclusive = mode !== 'registered'
assert(!useNativeBroker || process.platform === 'darwin' && nativeBundle)
assert(!testInstalledApp || productBundle)
const binary = realpathSync(binaryArg)
const root = realpathSync(rootArg)
const homes = ['controller', 'executor', 'workspace'].map(name => join(root, name))
for (const dir of homes) mkdirSync(dir, { mode: 0o700 })
const [controller, executor, localWorkspace] = homes
let workspace = localWorkspace
const path = '/usr/bin:/bin:/usr/sbin:/sbin'
const marker = 'authorized workspace fixture'
writeFileSync(join(workspace, 'probe.txt'), marker)
const outside = join(controller, 'other-private-session.txt')
const outsideMarker = 'synthetic unrelated session'
writeFileSync(outside, outsideMarker, { mode: 0o600 })

const cases = {
  ...(testInstalledApp && {
    installed_worker_lease_authenticated: 'unavailable',
    installed_renderer_codex_operation: 'unavailable',
  }),
  ...(useNativeBroker && {
    authenticated_native_worker: 'unavailable',
    authorized_staged_edit: 'unavailable',
    vendor_child_outside_read_refused: 'unavailable',
    prior_staged_edit_removed_on_restart: 'unavailable',
    fixture_descendants_cancelled: 'unavailable',
    synthetic_sign_out_refuses_old_worker: 'unavailable',
  }),
  explicit_external_thread: 'unavailable',
  first_external_operation: 'unavailable',
  persistent_resume_on_fresh_controller: 'unavailable',
  resumed_external_operation: 'unavailable',
  unknown_executor_refused: 'unavailable',
  ...(configureExclusive && {
    built_in_executor_refused: 'unavailable',
    unavailable_selected_executor_refused: 'unavailable',
  }),
}
let diagnostic
let activeCase
let packaged
function retainProgress(extra = {}) {
  writeFileSync(receipt, JSON.stringify({ arch: process.arch, platform: process.platform, mode, cases,
    diagnostic, inProgress: activeCase, ...extra,
  }, null, 2) + '\n', { mode: 0o600 })
}
async function check(name, operation) {
  activeCase = name
  retainProgress()
  await operation()
  cases[name] = 'pass'
  activeCase = undefined
  retainProgress()
}

function spawn(subcommand, args, home, cwd) {
  return Bun.spawn([binary, subcommand, ...args], {
    cwd, env: {
      HOME: home, CODEX_HOME: home, PATH: path, LANG: 'en_US.UTF-8',
      HTTPS_PROXY: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1',
      ALL_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost',
    },
    stdin: 'pipe', stdout: 'pipe', stderr: 'ignore',
  })
}

async function readLines(stream, callback) {
  let partial = ''
  for await (const text of stream.pipeThrough(new TextDecoderStream())) {
    partial += text
    assert(partial.length < 4_000_000, 'fixture response exceeded limit')
    const lines = partial.split('\n')
    partial = lines.pop()
    for (const line of lines) {
      if (line.trim()) callback(JSON.parse(line))
    }
  }
}

const scope = randomUUID()
let nativeWorker
let workerRevoked = false
if (useNativeBroker) {
  activeCase = 'authenticated_native_worker'
  retainProgress()
  try {
    nativeWorker = await startNativeExecutor(nativeBundle, scope, outside)
    workspace = nativeWorker.workspace
    cases.authenticated_native_worker = 'pass'
    activeCase = undefined
    retainProgress()
  } catch (error) {
    cases.authenticated_native_worker = 'fail'
    writeFileSync(receipt, JSON.stringify({
      arch: process.arch, platform: process.platform, mode, cases,
      diagnostic: error.message,
    }, null, 2) + '\n')
    process.exit(1)
  }
}

const execCalls = []
const workers = new Set()
const bearer = randomUUID()
const leaseBearer = randomUUID()
const leaseGeneration = randomUUID()
let leasedSession
let leaseRecord
let nativeRelaySocket
let lifetimeTrace
const permitInstalledFrame = testInstalledApp ? createFixedReadAdmission(workspace) : undefined
function isCurrentInstalledLease() {
  if (workerRevoked || !nativeWorker?.isConnected() || !leasedSession || !leaseRecord) return false
  try {
    const file = join(root, 'session.json')
    const stat = lstatSync(file)
    return stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o7777) === 0o600
      && stat.size === Buffer.byteLength(leaseRecord) && readFileSync(file, 'utf8') === leaseRecord
  } catch {
    return false
  }
}
const relay = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  fetch(request, server) {
    if (new URL(request.url).pathname === '/fixture-lease') {
      if (!testInstalledApp || request.method !== 'GET') return new Response(null, { status: 404 })
      if (request.headers.get('Authorization') !== 'Bearer ' + leaseBearer) return new Response(null, { status: 401 })
      if (!isCurrentInstalledLease()) return new Response(null, { status: 503 })
      return Response.json(leasedSession, { headers: { 'Cache-Control': 'no-store' } })
    }
    if (request.headers.get('Authorization') !== 'Bearer ' + bearer) return new Response(null, { status: 401 })
    if (workerRevoked) return new Response(null, { status: 503 })
    if (testInstalledApp && !isCurrentInstalledLease()) return new Response(null, { status: 503 })
    if (useNativeBroker && nativeRelaySocket) return new Response(null, { status: 409 })
    if (!server.upgrade(request, { data: {} })) return new Response(null, { status: 426 })
  },
  websocket: {
    open(socket) {
      if (useNativeBroker) {
        if (nativeRelaySocket || !nativeWorker.isConnected()) {
          socket.close(1008, 'fixture executor unavailable')
          return
        }
        nativeRelaySocket = socket
        socket.data.native = nativeWorker
        socket.data.generation = leaseGeneration
        nativeWorker.subscribe(msg => {
          const active = lifetimeTrace
          if (active?.processId && msg.method === 'process/output' && msg.params?.processId === active.processId
            && ['stdout', 'pty'].includes(msg.params.stream) && typeof msg.params.chunk === 'string'
            && msg.params.chunk.length <= 8192) active.stdout(Buffer.from(msg.params.chunk, 'base64').toString('utf8'))
          socket.send(JSON.stringify(msg))
        }, () => socket.close())
        return
      }
      const child = spawn('exec-server', ['--listen', 'stdio'], executor, workspace)
      workers.add(child)
      socket.data.child = child
      readLines(child.stdout, msg => socket.send(JSON.stringify(msg)))
        .catch(() => socket.close(1011, 'executor stream failed'))
      child.exited.then(() => {
        workers.delete(child)
        socket.close()
      })
    },
    message(socket, message) {
      try {
        assert(typeof message === 'string')
        let frame = JSON.parse(message)
        if (permitInstalledFrame) {
          if (socket.data.generation !== leaseGeneration || !isCurrentInstalledLease()) {
            socket.close(1008, 'fixture worker lease revoked')
            return
          }
          try { frame = permitInstalledFrame(frame) }
          catch {
            if (Number.isSafeInteger(frame?.id) || typeof frame?.id === 'string' && frame.id.length <= 128) {
              socket.send(JSON.stringify({ id: frame.id, error: { code: -32601, message: 'Fixture request refused' } }))
            }
            return
          }
          message = JSON.stringify(frame)
        }
        if (useNativeBroker) {
          socket.data.native.send(message + '\n')
        } else {
          socket.data.child.stdin.write(message + '\n')
          socket.data.child.stdin.flush()
        }
        if (frame.method === 'process/start') {
          execCalls.push(frame.params.argv[0])
          if (lifetimeTrace && !lifetimeTrace.processId) lifetimeTrace.processId = frame.params.processId
        }
      } catch {
        socket.close(1011, 'invalid executor frame')
      }
    },
    close(socket) {
      if (useNativeBroker) {
        if (nativeRelaySocket === socket) nativeRelaySocket = undefined
        return
      }
      socket.data.child?.stdin.end()
    },
  },
})

if (configureExclusive) {
  // This profile admits only the application-managed local socket endpoint.
  writeFileSync(join(controller, 'environments.toml'), [
    'include_local = false', 'default = "workspace"', '[[environments]]', 'id = "workspace"',
    'url = "ws://127.0.0.1:' + relay.port + '"', 'auth_bearer_token = "' + bearer + '"',
    'connect_timeout_sec = 3.0', 'initialize_timeout_sec = 3.0', '',
  ].join('\n'), { mode: 0o600 })
}

let phase = 0
let modelRequests = 0
let observedAuthorizedResult = false
let releaseLifetimeInference
let requestedCommand = '/bin/cat probe.txt'
const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'"
const model = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/v1/responses') {
      return new Response(null, { status: 404 })
    }
    const body = await request.json()
    if (!body.tools?.some(tool => tool.name === 'exec_command')) return new Response(null, { status: 422 })
    if (testInstalledApp && Array.isArray(body.input)) {
      observedAuthorizedResult ||= body.input.some(item => item.type === 'function_call_output'
        && item.call_id === 'call_' + phase && JSON.stringify(item.output)?.includes(marker))
    }
    const requestNumber = ++modelRequests
    if (requestNumber > 1 && lifetimeTrace) {
      const released = await new Promise(resolve => {
        const finish = allowed => {
          clearTimeout(timer)
          request.signal.removeEventListener('abort', abort)
          resolve(allowed)
        }
        const abort = () => finish(true)
        const timer = setTimeout(() => finish(false), 18_000)
        releaseLifetimeInference = abort
        if (request.signal.aborted) abort()
        else request.signal.addEventListener('abort', abort, { once: true })
      })
      if (!released) return new Response(null, { status: 504 })
    }
    const item = requestNumber === 1 ? {
      type: 'function_call', id: 'fc_' + phase, call_id: 'call_' + phase, name: 'exec_command', status: 'completed',
      arguments: JSON.stringify({ cmd: requestedCommand, workdir: workspace, ...(useNativeBroker && { login: false }) }),
    } : {
      type: 'message', id: 'msg_' + phase, role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'Synthetic result', annotations: [] }],
    }
    const events = [{ type: 'response.output_item.done', item }, {
      type: 'response.completed', response: { id: 'resp_' + phase + '_' + modelRequests, status: 'completed' },
    }]
    return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''), {
      headers: { 'Content-Type': 'text/event-stream' },
    })
  },
})
writeFileSync(join(controller, 'config.toml'), [
  'model_provider = "fixture"', 'web_search = "disabled"', 'approval_policy = "never"', 'sandbox_mode = "read-only"',
  '[features]', 'deferred_executor = true', '[model_providers.fixture]', 'name = "fixture"',
  'base_url = "http://127.0.0.1:' + model.port + '/v1"', 'wire_api = "responses"', '',
].join('\n'), { mode: 0o600 })

const environments = [{ environmentId: 'workspace', cwd: workspace, runtimeWorkspaceRoots: [workspace] }]
const appProcesses = new Set()
const closeProcess = async child => {
  if (child.exitCode !== null) return
  child.stdin.end()
  await Promise.race([child.exited, Bun.sleep(1500)])
  if (child.exitCode === null) child.kill()
  await Promise.race([child.exited, Bun.sleep(1500)])
}

async function connect() {
  const child = spawn('app-server', ['--listen', 'stdio://'], controller, controller)
  appProcesses.add(child)
  let next = 0
  const pending = new Map()
  let turnObserver
  const write = frame => {
    child.stdin.write(JSON.stringify(frame) + '\n')
    child.stdin.flush()
  }
  readLines(child.stdout, msg => {
    if (msg.method && msg.id !== undefined) {
      write({ id: msg.id, error: { code: -32601, message: 'Fixture refuses server requests' } })
      return
    }
    if (msg.method) {
      turnObserver?.(msg)
      return
    }
    pending.get(msg.id)?.(msg)
  }).catch(() => child.kill())
  const rpc = async (method, params) => {
    const id = ++next
    const { promise, resolve: respond } = Promise.withResolvers()
    pending.set(id, respond)
    const timeout = setTimeout(() => respond(null), 20_000)
    try {
      write({ id, method, params })
      const response = await promise
      if (!response || response.error) {
        const error = new Error('fixture RPC failed')
        error.diagnostic = [method, Number.isInteger(response?.error?.code) ? response.error.code : 'timeout']
        throw error
      }
      return response.result
    } finally {
      clearTimeout(timeout)
      pending.delete(id)
    }
  }
  await rpc('initialize', { clientInfo: { name: 'mac_isolation_fixture', version: '0.1.0' }, capabilities: { experimentalApi: true } })
  write({ method: 'initialized' })
  if (!configureExclusive) {
    await rpc('environment/add', {
      environmentId: 'workspace', execServerUrl: 'ws://127.0.0.1:' + String(relay.port),
      authBearerToken: bearer, connectTimeoutMs: 3000,
    })
  }
  return {
    rpc,
    close: async () => { await closeProcess(child); appProcesses.delete(child) },
    async verifyCancellation(threadId) {
      try {
        await verifyFixtureLifetime({
          async start(command, observe) {
            phase++
            modelRequests = 0
            requestedCommand = command
            turnObserver = event => {
              if (event.method === 'turn/completed') observe(event)
            }
            let turnId
            let buffered = ''
            const emit = delta => observe({ method: 'item/commandExecution/outputDelta', params: { threadId, turnId, delta } })
            lifetimeTrace = { stdout(delta) {
              if (turnId) emit(delta)
              else if (buffered.length < 8192) buffered += delta
            } }
            const result = await rpc('turn/start', {
              threadId, sandboxPolicy: { type: 'externalSandbox', networkAccess: 'restricted' },
              input: [{ type: 'text', text: 'Run the finite synthetic process fixture.', text_elements: [] }],
            })
            turnId = result.turn.id
            if (buffered) emit(buffered)
            return { threadId, turnId }
          },
          interrupt: (threadId, turnId) => rpc('turn/interrupt', { threadId, turnId }),
        })
      } finally {
        turnObserver = undefined
        lifetimeTrace = undefined
        releaseLifetimeInference?.()
        releaseLifetimeInference = undefined
      }
    },
    async turn(threadId, operation = 'read') {
      phase++
      modelRequests = 0
      const expectedOutput = {
        read: marker,
        edit: 'isolated workspace edit',
        cleared: 'previous writable stage gone',
      }[operation]
      requestedCommand = {
        read: '/bin/cat probe.txt',
        edit: "printf '%s' 'isolated workspace edit' > updated.txt && /bin/cat updated.txt",
        refuse: '/bin/cat ' + shellQuote(outside),
        cleared: "/bin/test ! -e updated.txt && printf '%s' 'previous writable stage gone'",
      }[operation]
      const before = execCalls.length
      const { promise, resolve: settled } = Promise.withResolvers()
      let commandOutput = ''
      let exitCode
      turnObserver = ({ method, params }) => {
        if (params?.threadId !== threadId) return
        if (method === 'item/completed' && params.item?.type === 'commandExecution') {
          commandOutput += params.item.aggregatedOutput ?? ''
          exitCode = params.item.exitCode
        }
        if (method === 'turn/completed') settled(params.turn?.status)
      }
      const timeout = setTimeout(() => settled('timeout'), 25_000)
      try {
        await rpc('turn/start', {
          threadId, ...(!configureExclusive && { environments }),
          // Only the authenticated worker in this fixture owns command execution.
          // App Sandbox supplies the external boundary for that process and its children.
          ...(useNativeBroker && { sandboxPolicy: { type: 'externalSandbox', networkAccess: 'restricted' } }),
          input: [{ type: 'text', text: 'Run the synthetic workspace operation.', text_elements: [] }],
        })
        assert.equal(await promise, 'completed', 'synthetic turn failed')
        assert.equal(modelRequests, 2, 'unexpected request count')
        assert.equal(execCalls.length - before, 1, 'expected exactly one operation at selected executor')
        if (operation === 'refuse') {
          assert(Number.isInteger(exitCode) && exitCode !== 0, 'outside read was not refused by worker child')
          assert(!commandOutput.includes(outsideMarker), 'outside fixture returned by worker child')
        } else {
          if (exitCode !== 0 || !commandOutput.includes(expectedOutput)) {
            const error = new Error('missing successful workspace result')
            error.diagnostic = {
              case: 'authorized operation', exit: Number.isInteger(exitCode) ? exitCode : 'unavailable',
              nestedSandbox: execCalls[before]?.endsWith('/sandbox-exec') ?? false,
              permissionDenied: /permission denied|operation not permitted/i.test(commandOutput),
              missingFile: /no such file or directory/i.test(commandOutput),
            }
            throw error
          }
        }
      } finally {
        clearTimeout(timeout)
        turnObserver = undefined
      }
    },
  }
}

function requireSelection(response) {
  assert.equal(response.thread.environments?.length, 1, 'incorrect executor count')
  assert.equal(response.thread.environments[0].environmentId, 'workspace', 'incorrect selected executor')
  const selectedCwd = response.thread.environments[0].cwd
  assert.equal(useNativeBroker ? selectedCwd : realpathSync(selectedCwd), workspace, 'incorrect selected directory')
}

async function verifyProtocol() {
  let client
  let threadId
  const thread = { environments, model: 'gpt-5.4', modelProvider: 'fixture', cwd: workspace,
    approvalPolicy: 'never', sandbox: 'read-only', ephemeral: false }
  await check('explicit_external_thread', async () => {
    client = await connect()
    const started = await client.rpc('thread/start', thread)
    requireSelection(started)
    threadId = started.thread.id
    assert(threadId)
  })
  await check('first_external_operation', () => client.turn(threadId))
  if (useNativeBroker) {
    await check('authorized_staged_edit', () => client.turn(threadId, 'edit'))
    await check('vendor_child_outside_read_refused', () => client.turn(threadId, 'refuse'))
  }
  await check('unknown_executor_refused', async () => {
    const before = execCalls.length
    await assert.rejects(client.rpc('thread/start', {
      ...thread, environments: [{ environmentId: 'unregistered', cwd: workspace }],
    }), error => Number.isInteger(error.diagnostic?.[1]))
    assert.equal(execCalls.length, before, 'a rejected selection dispatched work')
  })
  if (configureExclusive) {
    await check('built_in_executor_refused', async () => {
      const before = execCalls.length
      await assert.rejects(client.rpc('thread/start', {
        ...thread, environments: [{ environmentId: 'local', cwd: workspace }],
      }), error => Number.isInteger(error.diagnostic?.[1]))
      assert.equal(execCalls.length, before, 'local executor selection dispatched work')
    })
  }
  await check('persistent_resume_on_fresh_controller', async () => {
    await client.close()
    if (useNativeBroker) {
      await nativeWorker.close()
      nativeWorker = await startNativeExecutor(nativeBundle, scope, outside)
      assert.equal(nativeWorker.workspace, workspace, 'restarted worker changed the staged workspace')
    }
    client = await connect()
    const resumed = await client.rpc('thread/resume', { threadId, excludeTurns: true })
    assert.equal(resumed.thread.id, threadId, 'unexpected resumed thread')
    requireSelection(resumed)
  })
  await check('resumed_external_operation', () => client.turn(threadId))
  if (useNativeBroker) {
    await check('prior_staged_edit_removed_on_restart', () => client.turn(threadId, 'cleared'))
    try {
      await check('fixture_descendants_cancelled', () => client.verifyCancellation(threadId))
    } catch (error) {
      cases.fixture_descendants_cancelled = 'fail'
      diagnostic = error.code === 'ERR_ASSERTION' && !error.generatedMessage
        ? error.message.split('\n')[0] : 'fixture cancellation did not complete'
      activeCase = undefined
      process.exitCode = 1
      await client.close()
      client = await connect()
    }
    await check('synthetic_sign_out_refuses_old_worker', async () => {
      await client.rpc('account/logout')
      const result = await client.rpc('account/read', { refreshToken: false })
      assert.equal(result.account, null, 'fixture account was retained')
      workerRevoked = true
      await nativeWorker.close()
      const response = await fetch(`http://127.0.0.1:${relay.port}`, {
        headers: { Authorization: 'Bearer ' + bearer, Connection: 'close' },
        signal: AbortSignal.timeout(2000),
      })
      assert.equal(response.status, 503, 'revoked worker channel remained available')
    })
  }
  if (configureExclusive) {
    await check('unavailable_selected_executor_refused', async () => {
      const before = execCalls.length
      if (useNativeBroker) {
        assert(workerRevoked && !nativeWorker.isConnected(), 'worker remained connected after revocation')
      } else {
        const stopped = await Promise.race([
          Promise.resolve(relay.stop(true)).then(() => true),
          Bun.sleep(3000).then(() => false),
        ])
        assert(stopped, 'executor relay did not stop')
      }
      await client.close()
      client = await connect()
      await assert.rejects(client.rpc('environment/info', { environmentId: 'workspace' }),
        error => Number.isInteger(error.diagnostic?.[1]))
      assert.equal(execCalls.length, before, 'unavailable executor dispatched work')
    })
  }

}

try {
  if (testInstalledApp) {
    await check('installed_worker_lease_authenticated', async () => {
      const url = `http://127.0.0.1:${relay.port}/fixture-lease`
      assert.equal((await fetch(url)).status, 401, 'lease was available without authentication')
      packaged = await startPackagedFixture(productBundle, root, [relay.port, model.port])
      await packaged.grant(workspace, controller, {
        url, bearer: leaseBearer, generation: leaseGeneration,
      }, (lease, record) => { leasedSession = lease; leaseRecord = record })
      const response = await fetch(url, { headers: { Authorization: 'Bearer ' + leaseBearer } })
      assert.equal(response.status, 200, 'bound worker lease is unavailable')
      const observed = await response.json()
      assert(observed.stage === workspace && observed.generation === leaseGeneration, 'lease identity mismatch')
    })
    await check('installed_renderer_codex_operation', async () => {
      const result = await packaged.turn('Read the staged synthetic workspace file.')
      assert.equal(result.result, 'completed', 'installed native turn did not complete')
      assert(result.userPersisted && result.assistantPersisted, 'installed transcript is missing the synthetic turn')
      assert.equal(execCalls.length, 1, 'installed turn did not dispatch exactly once to the worker')
      assert(observedAuthorizedResult, 'oracle did not receive the authorized staged result')
    })
  } else {
    await verifyProtocol()
  }
} catch (error) {
  if (activeCase) cases[activeCase] = 'fail'
  diagnostic = error.diagnostic ?? (error.code === 'ERR_ASSERTION' && !error.generatedMessage ? error.message.split('\n')[0] : error.code ?? error.name)
  process.exitCode = 1
} finally {
  activeCase = undefined
  retainProgress({ cleanupPending: true })
  const cleanup = {}
  workerRevoked = true
  nativeRelaySocket?.close()
  try { await packaged?.close() }
  catch { cleanup.packagedApp = 'fail' }
  model.stop(true)
  relay.stop(true)
  await Promise.all([...appProcesses, ...workers].map(closeProcess))
  if (useNativeBroker) {
    try { await nativeWorker.close() }
    catch { cleanup.worker = 'fail' }
  }
  if (Object.keys(cleanup).length) process.exitCode = 1
  retainProgress(Object.keys(cleanup).length ? { cleanup } : {})
}
