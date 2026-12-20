import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import electron from 'electron'
import { build } from 'esbuild'

const dir = mkdtempSync(join(tmpdir(), 'thin-client-proxy-'))
const cert = join(dir, 'server.pem')
const key = join(dir, 'server.key')
const bundle = join(dir, 'probe.cjs')
const nativeHelper = join(dir, 'native-proxy')
const nativeMac = process.env.THIN_CLIENT_NATIVE_MAC_PROBE === '1'
const opensslConfig = join(dir, 'openssl.cnf')

try {
  writeFileSync(opensslConfig, [
    '[req]', 'prompt = no', 'distinguished_name = dn', 'x509_extensions = extensions',
    '[dn]', 'CN = server.test', '[extensions]', 'subjectAltName = DNS:server.test,IP:192.0.2.1', '',
  ].join('\n'))
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', key, '-out', cert, '-days', '1', '-config', opensslConfig,
  ], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 10_000 })
  await build({
    entryPoints: [fileURLToPath(new URL('./probe.ts', import.meta.url))],
    outfile: bundle, bundle: true, platform: 'node', format: 'cjs', external: ['electron'],
  })
  if (nativeMac) {
    if (process.platform !== 'darwin' || process.env.GITHUB_ACTIONS !== 'true' ||
        process.env.RUNNER_ENVIRONMENT !== 'github-hosted') {
      throw new Error('Native dynamic store probe requires a GitHub-hosted macOS runner')
    }
    execFileSync('clang', [
      '-Wall', '-Wextra', '-Werror', '-framework', 'CoreFoundation', '-framework', 'SystemConfiguration',
      fileURLToPath(new URL('./native-macos.c', import.meta.url)), '-o', nativeHelper,
    ], { stdio: 'inherit', timeout: 30_000 })
  }
  const env = {
    ...process.env,
    CRAFT_CONFIG_DIR: join(dir, 'config'),
    CRAFT_IS_PACKAGED: 'true',
    NODE_EXTRA_CA_CERTS: cert,
  }
  for (const key of Object.keys(env)) {
    if (/^(?:https?_proxy|all_proxy|no_proxy|electron_run_as_node|node_options|node_tls_reject_unauthorized)$/i.test(key)) {
      delete env[key]
    }
  }
  let pac
  let writer
  let restored
  let nativeFetches = 0
  let controlFetches = 0
  try {
    if (nativeMac) {
      // Allocate an unused loopback port for the Electron fixture proxy.
      const reservation = createServer()
      reservation.listen(0, '127.0.0.1')
      await once(reservation, 'listening')
      const proxyPort = reservation.address().port
      await new Promise((resolve, reject) => {
        reservation.close(error => error ? reject(error) : resolve())
      })

      pac = createServer((req, res) => {
        if (req.url === '/native.pac') nativeFetches++
        else if (req.url === '/control.pac') controlFetches++
        else {
          res.writeHead(404).end()
          return
        }
        res.setHeader('Content-Type', 'application/x-ns-proxy-autoconfig')
        res.setHeader('Cache-Control', 'no-store')
        res.end("function FindProxyForURL(url, host) { return host === 'server.test' ? 'PROXY 127.0.0.1:" + proxyPort + "' : 'DIRECT'; }")
      })
      pac.listen(0, '127.0.0.1')
      await once(pac, 'listening')
      const pacUrl = 'http://127.0.0.1:' + pac.address().port + '/native.pac'
      writer = spawn('sudo', ['-n', nativeHelper, pacUrl], { stdio: ['pipe', 'pipe', 'inherit'] })
      restored = once(writer, 'exit')
      restored.catch(() => {})
      writer.stdin.on('error', () => {}) // The helper may already have failed and closed its pipe.
      const lines = createInterface({ input: writer.stdout })
      const result = await Promise.race([
        once(lines, 'line').then(([line]) => line),
        restored.then(() => null),
      ])
      if (result !== 'ready') throw new Error('Native helper did not confirm the volatile fixture')
      execFileSync(nativeHelper, ['--check', pacUrl], { stdio: 'inherit', timeout: 5_000 })
      env.THIN_CLIENT_NATIVE_PAC_URL = pacUrl
      env.THIN_CLIENT_NATIVE_PROXY_PORT = String(proxyPort)
      console.log('Native fixture confirmed before Electron launch')
    }

    const child = spawn(electron, [
      '--disable-background-networking', bundle, dir,
      fileURLToPath(new URL('./socks.py', import.meta.url)),
    ], { env, stdio: 'inherit' })
    const timer = setTimeout(() => child.kill('SIGKILL'), nativeMac ? 50_000 : 150_000)
    try {
      const [code] = await once(child, 'exit')
      process.exitCode = code ?? 1
    } finally {
      clearTimeout(timer)
    }
  } finally {
    pac?.close()
    if (writer) {
      console.log('Fixture PAC requests, native: ' + nativeFetches + ', injected control: ' + controlFetches)
      writer.stdin.end()
      const [code] = await restored
      if (code !== 0) throw new Error('Native helper failed or did not verify restoration')
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
}
