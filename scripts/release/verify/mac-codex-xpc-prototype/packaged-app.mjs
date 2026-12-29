import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const cdpScript = fileURLToPath(new URL('../cdp.mjs', import.meta.url))

export async function startPackagedFixture(app, root, endpointPorts, observe) {
  const node = Bun.which('node')
  assert(node, 'packaged app fixture requires Node')
  const scratch = Object.fromEntries(['home', 'temp', 'config', 'profile', 'workspace'].map(name => {
    const path = join(root, `app-${name}`)
    mkdirSync(path, { mode: 0o700 })
    return [name, path]
  }))
  const reservePort = () => Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(null, { status: 404 }) })
  const cdp = reservePort()
  const desktopRpc = reservePort()
  const excluded = reservePort()
  const port = cdp.port
  const rpcPort = desktopRpc.port
  const listeners = [port, rpcPort]
  await Promise.all([cdp.stop(true), desktopRpc.stop(true)])
  const env = {
    HOME: scratch.home, TMPDIR: scratch.temp, PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    CRAFT_CONFIG_DIR: scratch.config, MUSKEG_TEST_CODEX_ROOT: root,
    CRAFT_RPC_HOST: '127.0.0.1', CRAFT_RPC_PORT: String(rpcPort),
    HTTPS_PROXY: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1',
    ALL_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost',
  }
  const profile = join(root, 'app-test-egress.sb')
  const ports = [...endpointPorts, ...listeners]
  assert(ports.every(value => Number.isInteger(value) && value > 1023 && value <= 65535))
  writeFileSync(profile, [
    '(version 1)', '(allow default)', '(deny network*)',
    ...ports.map(value => `(allow network-outbound (remote ip "localhost:${value}"))`),
    ...listeners.flatMap(value => [
      `(allow network-bind (local ip "localhost:${value}"))`,
      `(allow network-inbound (local ip "localhost:${value}"))`,
    ]),
  ].join('\n'), { flag: 'wx', mode: 0o600 })
  const curl = ['-sS', '--max-time', '3', '-o', '/dev/null']
  const run = args => Bun.spawn(args, { env, stdout: 'ignore', stderr: 'ignore' }).exited
  try {
    const negative = `http://127.0.0.1:${excluded.port}/`
    observe('unconfined_network_control')
    assert.equal(await run(['/usr/bin/curl', ...curl, negative]), 0, 'network positive control unavailable')
    observe('sandboxed_allowed_endpoint')
    assert.equal(await run(['/usr/bin/sandbox-exec', '-f', profile, '/usr/bin/curl', ...curl,
      `http://127.0.0.1:${endpointPorts[0]}/fixture-lease`]), 0, 'allowed fixture endpoint unavailable')
    observe('sandboxed_denied_endpoint')
    assert.notEqual(await run(['/usr/bin/sandbox-exec', '-f', profile, '/usr/bin/curl', ...curl, negative]), 0,
      'egress control reached unrelated listener')
  } finally {
    await excluded.stop(true)
  }
  async function invoke(command, ...args) {
    const proc = Bun.spawn([node, cdpScript, String(port), command, ...args], {
      env, stdout: 'pipe', stderr: 'ignore', timeout: 60_000,
    })
    const result = await new Response(proc.stdout).text()
    assert.equal(await proc.exited, 0, `packaged renderer ${command} failed`)
    return result
  }
  let child
  async function verifyListeners() {
    assert(child && child.exitCode === null, 'packaged candidate process is unavailable')
    const expectedPid = `p${child.pid}`
    for (const listener of listeners) {
      const query = Bun.spawn(['/usr/sbin/lsof', '-nP', '-a', `-iTCP:${listener}`, '-sTCP:LISTEN', '-Fpn'], {
        env, stdout: 'pipe', stderr: 'ignore', timeout: 2000,
      })
      const rows = (await new Response(query.stdout).text()).trim().split('\n')
      assert.equal(await query.exited, 0, 'fixture listener is unavailable')
      const owners = rows.filter(row => row.startsWith('p'))
      const addresses = rows.filter(row => row.startsWith('n'))
      assert(owners.length > 0 && owners.every(owner => owner === expectedPid), 'fixture listener owner differs')
      assert(addresses.includes(`n127.0.0.1:${listener}`) &&
        addresses.every(address => [`n127.0.0.1:${listener}`, `n[::1]:${listener}`].includes(address)),
      'fixture listener is not IPv4 loopback confined')
    }
  }
  async function launch() {
    assert(!child)
    observe('packaged_app_launch')
    child = Bun.spawn(['/usr/bin/sandbox-exec', '-f', profile, join(app, 'Contents/MacOS/Muskeg Hub'), `--user-data-dir=${scratch.profile}`,
      '--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${port}`], {
      env, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore',
    })
    observe('packaged_renderer_ready')
    let waiting = true
    try {
      await Promise.race([
        invoke('wait-ready', '45'),
        child.exited.then(() => {
          if (waiting) observe('packaged_child_early_exit')
          throw new Error('packaged app exited before renderer readiness')
        }),
      ])
    } finally { waiting = false }
    assert.equal(child.exitCode, null, 'packaged app exited before readiness')
    observe('owned_loopback_listeners')
    await verifyListeners()
    observe('renderer_readonly_rpc')
    assert.equal(JSON.parse(await invoke('mac-codex-fixture-app-rpc')), true, 'embedded renderer RPC is unavailable')
  }
  async function close() {
    if (!child) return
    child.kill()
    if (await Promise.race([child.exited, Bun.sleep(4000).then(() => null)]) === null) {
      child.kill('SIGKILL')
      assert.notEqual(await Promise.race([child.exited, Bun.sleep(2000).then(() => null)]), null,
        'packaged app did not quit')
    }
    child = undefined
  }
  try {
    await launch()
  } catch (error) {
    await close()
    throw error
  }
  let session
  return {
    async grant(stage, controllerHome, broker, register) {
      assert(!session)
      observe('owned_loopback_listeners')
      await verifyListeners()
      observe('synthetic_session_create')
      session = JSON.parse(await invoke('mac-codex-fixture-session', scratch.workspace, stage))
      for (const key of ['sessionId', 'workspaceId', 'connectionSlug']) {
        assert(typeof session[key] === 'string' && session[key].length > 0, 'missing synthetic session identity')
      }
      const { sessionId, workspaceId, connectionSlug } = session
      const record = JSON.stringify({ version: 1, sessionId, workspaceId, connectionSlug, stage, controllerHome, broker }) + '\n'
      observe('synthetic_session_register')
      writeFileSync(join(root, 'session.json'), record, { mode: 0o600, flag: 'wx' })
      register({ sessionId, workspaceId, connectionSlug, stage, generation: broker.generation }, record)
    },
    async turn(prompt) {
      assert(session)
      observe('owned_loopback_listeners')
      await verifyListeners()
      observe('installed_renderer_turn')
      return JSON.parse(await invoke('mac-codex-fixture-turn', session.workspaceId, session.sessionId, prompt))
    },
    async restart() {
      await close()
      await launch()
    },
    close,
  }
}
