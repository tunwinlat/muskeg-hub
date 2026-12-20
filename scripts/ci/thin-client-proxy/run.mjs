import { execFileSync, spawnSync } from 'node:child_process'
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
    THIN_CLIENT_NATIVE_HELPER: nativeMac ? nativeHelper : '',
    CRAFT_CONFIG_DIR: join(dir, 'config'),
    CRAFT_IS_PACKAGED: 'true',
    NODE_EXTRA_CA_CERTS: cert,
  }
  for (const key of Object.keys(env)) {
    if (/^(?:https?_proxy|all_proxy|no_proxy|electron_run_as_node|node_options|node_tls_reject_unauthorized)$/i.test(key)) {
      delete env[key]
    }
  }
  const child = spawnSync(electron, [
    '--disable-background-networking', bundle, dir,
    fileURLToPath(new URL('./socks.py', import.meta.url)),
  ], { env, stdio: 'inherit', timeout: 150_000 })
  if (child.error) throw child.error
  process.exitCode = child.status ?? 1
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
}
