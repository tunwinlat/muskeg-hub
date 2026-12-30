/**
 * Real TLS and real proxy connections for the thin client's remote socket. The scenarios run in a
 * Node subprocess (fixtures/node-harness.ts) because Bun replaces `ws` with its own implementation,
 * and the production code runs in Electron's Node. Certificates are generated with openssl into a
 * temp dir.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const HERE = import.meta.dir
const HARNESS_SOURCE = join(HERE, 'fixtures', 'node-harness.ts')
const REPO_ROOT = join(HERE, '..', '..', '..', '..', '..', '..')

function have(command: string, args: string[]): boolean {
  try {
    execFileSync(command, args, { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

const TOOLS_AVAILABLE = have('openssl', ['version']) && have('node', ['--version'])
if (!TOOLS_AVAILABLE) console.log('  (skipped: openssl and node are required for the remote TLS tests)')

const SAN = 'subjectAltName=DNS:server.test,DNS:localhost,IP:127.0.0.1'

let work = ''
let certDir = ''
let harness = ''

function openssl(...args: string[]) {
  execFileSync('openssl', args, { cwd: certDir, stdio: 'pipe' })
}

function selfSigned(stem: string) {
  openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', `${stem}.key`, '-out', `${stem}.crt`, '-days', '2', '-subj', `/CN=${stem}`, '-addext', SAN)
}

beforeAll(() => {
  if (!TOOLS_AVAILABLE) return
  work = mkdtempSync(join(tmpdir(), 'remote-tls-'))
  certDir = join(work, 'certs')
  mkdirSync(certDir)

  // A private CA and a leaf it signed.
  openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '2', '-subj', '/CN=Test CA',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign')
  openssl('req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', '/CN=leaf')
  writeFileSync(join(certDir, 'leaf.ext'), `${SAN}\nbasicConstraints=CA:FALSE\n`)
  openssl('x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial',
    '-out', 'leaf.crt', '-days', '2', '-extfile', 'leaf.ext')
  // A certificate the CA signed that is valid only for the name `localhost`: not for 127.0.0.1 or any IP.
  openssl('req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', 'nameOnly.key', '-out', 'nameOnly.csr', '-subj', '/CN=nameOnly')
  writeFileSync(join(certDir, 'nameOnly.ext'), 'subjectAltName=DNS:localhost\nbasicConstraints=CA:FALSE\n')
  openssl('x509', '-req', '-in', 'nameOnly.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial',
    '-out', 'nameOnly.crt', '-days', '2', '-extfile', 'nameOnly.ext')
  // Two unrelated self-signed certificates.
  selfSigned('selfA')
  selfSigned('selfB')

  harness = join(work, 'harness.cjs')
  execFileSync(join(REPO_ROOT, 'node_modules', '.bin', 'esbuild'), [
    HARNESS_SOURCE, '--bundle', '--platform=node', '--format=cjs', `--outfile=${harness}`, '--log-level=error',
  ], { stdio: 'pipe' })
})

afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true })
})

interface Scenario {
  serverCert: 'leaf' | 'selfA' | 'selfB' | 'nameOnly'
  host?: '127.0.0.1' | 'server.test' | '10.255.255.1'
  proxyHost?: string
  proxyMode?: 'tunnel' | 'deny' | 'fake101' | 'auth'
  trustCa?: boolean
  pin?: 'leaf' | 'selfA' | 'selfB' | null
  proxy?: 'none' | 'connect' | 'dead-first' | 'socks5' | 'socks4'
  prompt?: 'none' | 'trust' | 'decline'
  attempts?: number
  rpc?: boolean
}

interface Result {
  attempts: Array<{ opened: boolean; error: string | null }>
  serverConnections: number
  tokenReceived: boolean
  proxyConnects: string[]
  prompts: Array<{ endpoint: string; changed: boolean; fingerprint256: string; previousFingerprint256?: string }>
  pin: string | null
  verifiedPeers: string[]
  expected: { leaf: string; selfA: string; selfB: string }
  harnessError?: string
  rpcError: string | null
}

function run(scenario: Scenario): Promise<Result> {
  return new Promise((resolve, reject) => {
    const full = { host: '127.0.0.1', proxyHost: '127.0.0.1', proxyMode: 'tunnel', trustCa: false, pin: null, proxy: 'none', prompt: 'none', attempts: 1, ...scenario, certDir }
    // Scrub the environment: inherited proxy or CA variables would change the result.
    const child = spawnSync('node', [harness, JSON.stringify(full)], {
      env: { PATH: process.env.PATH ?? '', HOME: work },
      encoding: 'utf-8',
      timeout: 30_000,
    })
    if (child.error) return reject(child.error)
    try {
      const result = JSON.parse(child.stdout.trim().split('\n').pop() ?? '') as Result
      if (result.harnessError) return reject(new Error(result.harnessError))
      resolve(result)
    } catch {
      reject(new Error(`harness failed (${child.status}): ${child.stdout}\n${child.stderr}`))
    }
  })
}

const t = TOOLS_AVAILABLE ? it : it.skip

describe('remote socket: certificate verification is never disabled', () => {
  t('refuses an unpinned self-signed certificate and sends no token', async () => {
    const r = await run({ serverCert: 'selfA' })
    expect(r.attempts[0].opened).toBe(false)
    expect(r.attempts[0].error).toContain('is not trusted')
    expect(r.attempts[0].error).toContain(r.expected.selfA) // the user can see the fingerprint to check
    expect(r.tokenReceived).toBe(false)
    expect(r.pin).toBeNull()
    expect(r.verifiedPeers).toEqual([])
  })

  t('refuses a certificate signed by a CA the system does not trust', async () => {
    const r = await run({ serverCert: 'leaf', trustCa: false })
    expect(r.attempts[0].opened).toBe(false)
    expect(r.attempts[0].error).toContain('is not trusted')
    expect(r.tokenReceived).toBe(false)
  })

  t('accepts a certificate that verifies normally, with no pin and no prompt', async () => {
    const r = await run({ serverCert: 'leaf', trustCa: true, prompt: 'trust' })
    expect(r.attempts[0].opened).toBe(true)
    expect(r.tokenReceived).toBe(true)
    expect(r.prompts).toHaveLength(0)
    expect(r.pin).toBeNull()
    expect(r.verifiedPeers).toEqual([r.expected.leaf])
  })

  t('accepts a pinned self-signed certificate', async () => {
    const r = await run({ serverCert: 'selfA', pin: 'selfA' })
    expect(r.attempts[0].opened).toBe(true)
    expect(r.tokenReceived).toBe(true)
    expect(r.prompts).toHaveLength(0)
  })

  t('refuses a different self-signed certificate than the pinned one, with a clear message', async () => {
    const r = await run({ serverCert: 'selfB', pin: 'selfA', prompt: 'decline', rpc: true })
    expect(r.attempts[0].opened).toBe(false)
    expect(r.attempts[0].error).toContain('has changed since you trusted it')
    expect(r.attempts[0].error).toContain(r.expected.selfA)
    expect(r.attempts[0].error).toContain(r.expected.selfB)
    expect(r.tokenReceived).toBe(false)
    // The user is asked, as a *changed* certificate, and the old pin stays.
    expect(r.prompts).toHaveLength(1)
    expect(r.prompts[0]).toMatchObject({ changed: true, fingerprint256: r.expected.selfB, previousFingerprint256: r.expected.selfA })
    expect(r.pin).toBe(r.expected.selfA)
    expect(r.rpcError).toContain('has changed since you trusted it')
    expect(r.rpcError).toContain(r.expected.selfA)
    expect(r.rpcError).toContain(r.expected.selfB)
  })

  t('refuses a CA-valid certificate when it differs from the saved pin', async () => {
    const r = await run({ serverCert: 'leaf', trustCa: true, pin: 'selfA', prompt: 'decline', rpc: true })
    expect(r.attempts[0].opened).toBe(false)
    expect(r.attempts[0].error).toContain('has changed since you trusted it')
    expect(r.tokenReceived).toBe(false)
    expect(r.prompts[0]).toMatchObject({ changed: true, previousFingerprint256: r.expected.selfA })
    expect(r.pin).toBe(r.expected.selfA)
  })

  t('re-trusts a changed certificate only after the user confirms it', async () => {
    const r = await run({ serverCert: 'selfB', pin: 'selfA', prompt: 'trust', attempts: 2 })
    expect(r.attempts[0].opened).toBe(false)
    expect(r.attempts[1].opened).toBe(true)
    expect(r.pin).toBe(r.expected.selfB)
  })
})

describe('remote socket: the certificate must be valid for the server we asked for', () => {
  t('refuses a chain-valid certificate that is not valid for the host name used', async () => {
    // Trusted CA, but the certificate only names `localhost` and the URL is 127.0.0.1.
    const r = await run({ serverCert: 'nameOnly', trustCa: true, host: '127.0.0.1' })
    expect(r.attempts[0].opened).toBe(false)
    expect(r.attempts[0].error).toContain('is not trusted')
    expect(r.tokenReceived).toBe(false)
  })

  t('checks an IP target through a proxy against that IP, not against the proxy name', async () => {
    // The certificate is chain-valid and valid for `localhost`, which is also what the proxy is
    // called. The target is an IP the certificate does not cover, so it must be refused.
    const r = await run({ serverCert: 'nameOnly', trustCa: true, host: '10.255.255.1', proxy: 'connect', proxyHost: 'localhost' })
    expect(r.proxyConnects).toHaveLength(1)
    expect(r.attempts[0].opened).toBe(false)
    expect(r.attempts[0].error).toContain('is not trusted')
    expect(r.tokenReceived).toBe(false)
  })
})

describe('remote socket: SOCKS5', () => {
  t('tunnels through a SOCKS5 proxy', async () => {
    const r = await run({ serverCert: 'selfA', pin: 'selfA', host: 'server.test', proxy: 'socks5' })
    expect(r.attempts[0].opened).toBe(true)
    expect(r.proxyConnects).toHaveLength(1)
    expect(r.proxyConnects[0]).toMatch(/^server\.test:\d+$/)
    expect(r.tokenReceived).toBe(true)
  })

  t('checks an IP target through SOCKS5 against that IP, not against the proxy name', async () => {
    // As for the HTTP proxy: chain-valid, valid for `localhost` (the proxy's name), not for the IP.
    const r = await run({ serverCert: 'nameOnly', trustCa: true, host: '10.255.255.1', proxy: 'socks5', proxyHost: 'localhost' })
    expect(r.proxyConnects).toEqual([expect.stringMatching(/^10\.255\.255\.1:\d+$/)])
    expect(r.attempts[0].opened).toBe(false)
    expect(r.attempts[0].error).toContain('is not trusted')
    expect(r.serverConnections).toBe(0)
    expect(r.tokenReceived).toBe(false)
  })
})

describe('remote socket: trust on first use', () => {
  t('asks once, pins the confirmed fingerprint and connects on the next attempt', async () => {
    const r = await run({ serverCert: 'selfA', prompt: 'trust', attempts: 2 })
    expect(r.attempts[0].opened).toBe(false)
    expect(r.attempts[1].opened).toBe(true)
    expect(r.prompts).toHaveLength(1)
    expect(r.prompts[0]).toMatchObject({ changed: false, fingerprint256: r.expected.selfA })
    expect(r.pin).toBe(r.expected.selfA)
    expect(r.tokenReceived).toBe(true)
  })

  t('stays refused, stores nothing and does not nag when the user declines', async () => {
    const r = await run({ serverCert: 'selfA', prompt: 'decline', attempts: 2 })
    expect(r.attempts.map(a => a.opened)).toEqual([false, false])
    expect(r.prompts).toHaveLength(1)
    expect(r.pin).toBeNull()
    expect(r.tokenReceived).toBe(false)
    expect(r.serverConnections).toBe(0)
  })
})

describe('remote socket: proxy', () => {
  t('tunnels through an HTTP CONNECT proxy the resolver names', async () => {
    const r = await run({ serverCert: 'selfA', pin: 'selfA', host: 'server.test', proxy: 'connect' })
    expect(r.attempts[0].opened).toBe(true)
    expect(r.proxyConnects).toHaveLength(1)
    expect(r.proxyConnects[0]).toMatch(/^server\.test:\d+$/)
    expect(r.tokenReceived).toBe(true)
  })

  t('verifies a normally valid certificate through the proxy, against the host name asked for', async () => {
    const r = await run({ serverCert: 'leaf', trustCa: true, host: 'server.test', proxy: 'connect' })
    expect(r.attempts[0].opened).toBe(true)
    expect(r.proxyConnects).toHaveLength(1)
    expect(r.prompts).toHaveLength(0)
  })

  t('still refuses an untrusted certificate behind a proxy', async () => {
    const r = await run({ serverCert: 'selfA', host: 'server.test', proxy: 'connect' })
    expect(r.attempts[0].opened).toBe(false)
    expect(r.attempts[0].error).toContain('is not trusted')
    expect(r.proxyConnects).toHaveLength(1)
    expect(r.tokenReceived).toBe(false)
  })

  t('falls back to the next entry when the first proxy cannot be reached', async () => {
    const r = await run({ serverCert: 'selfA', pin: 'selfA', host: 'server.test', proxy: 'dead-first' })
    expect(r.attempts[0].opened).toBe(true)
    expect(r.proxyConnects).toHaveLength(1)
  })

  t('refuses when the proxy denies the tunnel', async () => {
    const r = await run({ serverCert: 'selfA', pin: 'selfA', host: 'server.test', proxy: 'connect', proxyMode: 'deny' })
    expect(r.attempts[0].opened).toBe(false)
    expect(r.proxyConnects).toHaveLength(1)
    expect(r.serverConnections).toBe(0)
    expect(r.tokenReceived).toBe(false)
  })

  t('refuses a proxy that answers the tunnel request with a made-up 101 upgrade', async () => {
    const r = await run({ serverCert: 'selfA', pin: 'selfA', host: 'server.test', proxy: 'connect', proxyMode: 'fake101' })
    expect(r.attempts[0].opened).toBe(false)
    expect(r.attempts[0].error).toContain('not TLS-protected')
    expect(r.serverConnections).toBe(0)
    expect(r.tokenReceived).toBe(false)
  })

  t('does not use the proxy for a loopback address', async () => {
    const r = await run({ serverCert: 'selfA', pin: 'selfA', host: '127.0.0.1', proxy: 'connect' })
    expect(r.attempts[0].opened).toBe(true)
    expect(r.proxyConnects).toHaveLength(0)
  })
})

t('tunnels through a SOCKS4 proxy', async () => {
  const r = await run({ serverCert: 'selfA', pin: 'selfA', host: '10.255.255.1', proxy: 'socks4' })
  expect(r.attempts[0].opened).toBe(true)
  expect(r.proxyConnects).toEqual([expect.stringMatching(/^10\.255\.255\.1:\d+$/)])
  expect(r.tokenReceived).toBe(true)
})

t('hands the target name to a SOCKS4a proxy', async () => {
  const r = await run({ serverCert: 'selfA', pin: 'selfA', host: 'server.test', proxy: 'socks4' })
  expect(r.attempts[0].opened).toBe(true)
  expect(r.proxyConnects).toEqual([expect.stringMatching(/^server\.test:\d+$/)])
  expect(r.tokenReceived).toBe(true)
})

t('refuses a proxy authentication challenge without sending the token', async () => {
  const r = await run({ serverCert: 'selfA', pin: 'selfA', host: 'server.test', proxy: 'connect', proxyMode: 'auth' })
  expect(r.attempts[0].opened).toBe(false)
  expect(r.proxyConnects).toEqual([expect.stringMatching(/^server\.test:\d+$/)])
  expect(r.attempts[0].error).toContain('407')
  expect(r.serverConnections).toBe(0)
  expect(r.tokenReceived).toBe(false)
})
