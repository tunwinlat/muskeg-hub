import { expect, test } from 'bun:test'
import { directCoordinationTransport } from './direct-transport.ts'

test('Node transport keeps proxy, redirect and logging sinks clear', async () => {
  const bundle = await Bun.build({
    entrypoints: [import.meta.dir + '/direct-transport-node-suite.ts'],
    target: 'node',
  })
  expect(bundle.success).toBe(true)
  const process = Bun.spawn(['node', '--input-type=module'], {
    stdin: bundle.outputs[0],
    stdout: 'pipe',
    stderr: 'pipe',
  })
  expect(await checkedFixtureOutput(process)).toMatch(/(?:#|ℹ) pass 2\b/)
})

async function checkedFixtureOutput(child: Pick<Bun.Subprocess<'pipe', 'pipe', 'pipe'>, 'kill' | 'stdout' | 'stderr' | 'exited'>) {
  const timeout = setTimeout(() => child.kill(), 5000)
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ])
    if (/synthetic coordination brief sentinel|synthetic-coordination-token-sentinel/.test(stdout + stderr)) {
      throw new Error('Coordination fixture emitted sensitive sentinel data')
    }
    if (exitCode !== 0) throw new Error(stdout + stderr)
    return stdout + stderr
  } finally {
    clearTimeout(timeout)
  }
}

async function runBunFixture(envCase?: string, suite = 'direct-transport-node-suite.ts') {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '' }
  if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR
  if (envCase) env.COORDINATION_FIXTURE_ENV_CASE = envCase
  return checkedFixtureOutput(Bun.spawn([
    process.execPath, '--no-env-file', 'test', import.meta.dir + '/' + suite,
  ], { env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' }))
}

test('Bun fixture reaches the verified TLS origin directly in a clean process', async () => {
  expect(await runBunFixture()).toMatch(/2 pass\b/)
})

test('Bun fixture refuses each ambient network setting with zero sink hits', async () => {
  const cases = [
    'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy',
    'NO_PROXY', 'no_proxy', 'NO_PROXY_EMPTY', 'NODE_USE_ENV_PROXY', 'NODE_DEBUG',
    'NODE_DEBUG_NATIVE', 'NODE_OPTIONS', 'BUN_CONFIG_VERBOSE_FETCH',
    'OTEL_EXPORTER_OTLP_ENDPOINT', 'SSLKEYLOGFILE', 'NODE_TLS_REJECT_UNAUTHORIZED',
  ]
  // Each child starts clean because a refusal disqualifies that process permanently.
  for (const envCase of cases) {
    expect(await runBunFixture(envCase)).toMatch(/1 pass\b/)
  }
}, 25_000)

test('refuses Bun before dispatch', async () => {
  await expect(directCoordinationTransport('https://api.openai.com/v1/responses', {
    method: 'POST', redirect: 'error', credentials: 'omit',
    body: '{}', signal: new AbortController().signal,
    headers: { authorization: 'Bearer synthetic-test-token' },
  })).rejects.toThrow('COORDINATION_TRANSPORT_FAILED')
})

test('Bun terminates an oversized stream against a separate Node TLS origin', async () => {
  expect(await runBunFixture(undefined, 'direct-transport-stream-bun-suite.ts'))
    .toMatch(/Node TLS origin observed peer socket closure after \d+ ms/)
}, 6000)
