import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { createHash } from 'crypto'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import {
  ALLOWED_PUBLIC_VALUES,
  DEFAULT_CHUNK_BYTES,
  FORBIDDEN_BUILD_ENV,
  MAX_PATTERN_MATCH,
  SECRET_PATTERNS,
  checkBuildEnv,
  findForbiddenEnv,
  matchesEnvName,
  scanPaths,
} from '../check-build-env'

const SCRIPT = resolve(import.meta.dir, '..', 'check-build-env.ts')
// The forbidden-variable lists the script imports (shared with the child-process env filters).
const SECRET_ENV_REL = 'packages/session-tools-core/src/runtime/secret-env.ts'
const SECRET_ENV = resolve(import.meta.dir, '..', '..', '..', SECRET_ENV_REL)

// Fake secrets are assembled at runtime so this file never contains a pattern-shaped literal
// (GitHub push protection / secret scanning would flag it).
const j = (...parts: string[]) => parts.join('')
const FAKE = {
  'google-oauth-client-secret': j('GOC', 'SPX-', 'Fake1234567890abcdefGHIJKLmn'),
  'microsoft-entra-client-secret': j('Ab1', '8Q', '~', 'fake.secret_value-0123456789ABCDEF'),
  'slack-token': j('xo', 'xb-', '1234567890', '-', '9876543210', '-', 'FakeTokenValue0123456789'),
  'slack-rotating-token': j('xo', 'xe.xo', 'xp-1-', 'FakeRotatingTokenValue0123456789'),
  'slack-app-token': j('xa', 'pp-1-', 'A0FAKE01', '-', '1234567890', '-', 'abcdef0123456789abcdef0123456789'),
  'github-token': j('gh', 'p_', 'Fake0123456789abcdefABCDEF0123456789zz'),
  'github-fine-grained-pat': j('github', '_pat_', '11FAKE0123456789abcdef_', 'Fake0123456789abcdefABCDEF0123456789abcdefABCDEF0123456789xyz'),
  'sentry-dsn': j('https://', '0123456789abcdef0123456789abcdef', '@o12345.ingest.us.', 'sentry.io/6789'),
  'sentry-ingest-host': j('https://o12345.', 'ingest.', 'sentry.io/api/1/envelope/'),
} as const
// The part after the printable prefix must never appear in output.
const secretTail = (id: keyof typeof FAKE) => FAKE[id].slice(12)

const GUID = '0f8fad5b-d9cb-469f-a165-70867728950e'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'check-build-env-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

/** Runs a copy of the script inside `root`, so the repo root it resolves is the temp fixture. */
function runCli(args: string[], env: Record<string, string> = {}) {
  const dir = join(root, 'scripts/release')
  mkdirSync(dir, { recursive: true })
  const copy = join(dir, 'check-build-env.ts')
  copyFileSync(SCRIPT, copy)
  mkdirSync(join(root, SECRET_ENV_REL, '..'), { recursive: true })
  copyFileSync(SECRET_ENV, join(root, SECRET_ENV_REL))
  const proc = Bun.spawnSync(['bun', 'run', copy, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    cwd: root,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? root, ...env },
  })
  return { code: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() }
}

function write(rel: string, content: string | Buffer) {
  const path = join(root, rel)
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, content)
  return path
}

/** Deterministic filler with no pattern anchors (all lowercase letters and spaces). */
function filler(n: number, seed = 1): Buffer {
  const b = Buffer.alloc(n)
  let x = seed
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff
    b[i] = (x >> 16) % 5 === 0 ? 0x20 : 0x61 + ((x >> 8) % 26)
  }
  return b
}

describe('env check', () => {
  it('passes a clean environment', () => {
    expect(checkBuildEnv({ PATH: '/usr/bin', HOME: '/home/x', CI: 'true' }, root)).toEqual([])
  })

  it('fails on every forbidden variable class, case-insensitively', () => {
    const names = FORBIDDEN_BUILD_ENV.map((r) => r.name.replace(/^\*/, 'ACME').replace(/\*$/, 'SOMETHING'))
    names.push(
      'SLACK_OAUTH_CLIENT_SECRET', 'GOOGLE_OAUTH_CLIENT_SECRET', 'MICROSOFT_OAUTH_CLIENT_SECRET', 'GITLAB_OAUTH_CLIENT_SECRET',
      'GOOGLE_OAUTH_CLIENT_ID', 'SLACK_OAUTH_CLIENT_ID', 'SENTRY_ELECTRON_INGEST_URL', 'CRAFT_DEV_RUNTIME',
      'CSC_LINK', 'WIN_CSC_LINK', 'CSC_KEY_PASSWORD', 'WIN_CSC_KEY_PASSWORD', 'AZURE_CLIENT_SECRET', 'AZURE_TENANT_ID',
      'AZURE_CLIENT_ID', 'MUSKEG_ALLOW_SENTRY', 'CRAFT_ALLOW_SENTRY', 'S3_VERSIONS_BUCKET_SECRET_ACCESS_KEY',
      'SENTRY_AUTH_TOKEN', 'SENTRY_ORG', 'SENTRY_PROJECT', 'CSC_NAME', 'APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD',
      'APPLE_TEAM_ID', 'APPLE_API_KEY_ID', 'NOTARIZE', 'google_oauth_client_secret',
    )
    for (const name of names) {
      const problems = checkBuildEnv({ [name]: 'some-value-1234' }, root)
      expect(problems, name).toHaveLength(1)
      expect(problems[0]).toStartWith(`${name} is set`)
      expect(problems[0]).not.toContain('some-value-1234')
    }
  })

  it('ignores empty values', () => {
    expect(checkBuildEnv({ GOOGLE_OAUTH_CLIENT_SECRET: '', SLACK_OAUTH_CLIENT_ID: '', CSC_LINK: undefined }, root)).toEqual([])
  })

  it('allows MICROSOFT_OAUTH_CLIENT_ID alone when it is a GUID', () => {
    expect(checkBuildEnv({ MICROSOFT_OAUTH_CLIENT_ID: GUID }, root)).toEqual([])
    expect(findForbiddenEnv({ MICROSOFT_OAUTH_CLIENT_ID: GUID })).toEqual([])
  })

  it('rejects a MICROSOFT_OAUTH_CLIENT_ID that is not a GUID', () => {
    for (const bad of ['not-a-guid', `${GUID}"`, `${GUID}"+require("x")+"`, ` ${GUID}`]) {
      const problems = checkBuildEnv({ MICROSOFT_OAUTH_CLIENT_ID: bad }, root)
      expect(problems).toHaveLength(1)
      expect(problems[0]).toContain('not a GUID')
      expect(problems[0]).not.toContain(bad)
    }
  })

  it('only forbids GH_TOKEN/GITHUB_TOKEN with forbidGithubToken', () => {
    const env = { GH_TOKEN: 'ghs_faketoken', GITHUB_TOKEN: 'ghs_faketoken' }
    expect(checkBuildEnv(env, root)).toEqual([])
    const problems = checkBuildEnv(env, root, { forbidGithubToken: true })
    expect(problems).toHaveLength(2)
    expect(problems.join('\n')).not.toContain('ghs_faketoken')
  })

  it('matches name rules', () => {
    expect(matchesEnvName('*_OAUTH_CLIENT_SECRET', 'x_oauth_client_secret')).toBe(true)
    expect(matchesEnvName('*_OAUTH_CLIENT_SECRET', 'X_OAUTH_CLIENT_SECRETS')).toBe(false)
    expect(matchesEnvName('APPLE_*', 'APPLE_ID')).toBe(true)
    expect(matchesEnvName('APPLE_*', 'PINEAPPLE_ID')).toBe(false)
    expect(matchesEnvName('CSC_LINK', 'WIN_CSC_LINK')).toBe(false)
  })
})

describe('dotenv files', () => {
  const forbidden = [
    '.env',
    '.env.local',
    '.env.production',
    '.env.production.local',
    'apps/electron/.env',
    'apps/electron/.env.local',
    'apps/electron/src/renderer/.env',
    'apps/electron/src/renderer/.env.production',
  ]
  for (const rel of forbidden) {
    it(`fails when ${rel} exists`, () => {
      write(rel, 'X=1\n')
      const problems = checkBuildEnv({}, root)
      expect(problems).toHaveLength(1)
      expect(problems[0]).toContain(join(root, rel))
    })
  }

  it('allows .env.example everywhere and unrelated root files', () => {
    write('.env.example', 'GOOGLE_OAUTH_CLIENT_SECRET=\n')
    write('apps/electron/.env.example', 'X=\n')
    write('apps/electron/src/renderer/.env.example', 'X=\n')
    write('.envrc.md', 'x')
    expect(checkBuildEnv({}, root)).toEqual([])
  })

  it('counts a dangling .env symlink', () => {
    symlinkSync(join(root, 'nowhere'), join(root, '.env'))
    expect(checkBuildEnv({}, root)).toHaveLength(1)
  })
})

describe('scan patterns', () => {
  it('keeps every pattern within MAX_PATTERN_MATCH and anchored', () => {
    for (const p of SECRET_PATTERNS) {
      const sample = FAKE[p.id as keyof typeof FAKE]
      expect(sample, p.id).toBeDefined()
      const m = new RegExp(p.re.source, p.re.flags.replace('g', '')).exec(` ${sample} `)
      expect(m, p.id).not.toBeNull()
      expect(m![0].length).toBeLessThanOrEqual(MAX_PATTERN_MATCH)
      const anchorAt = m![0].indexOf(p.anchor)
      expect(anchorAt, p.id).toBeGreaterThanOrEqual(0)
      expect(anchorAt).toBeLessThanOrEqual(p.before)
    }
  })

  for (const [id, secret] of Object.entries(FAKE)) {
    it(`detects ${id} in a file`, () => {
      const file = write('bundle/main.cjs', `var a=1;\nconst k = "${secret}";\nmodule.exports = k;\n`)
      const result = scanPaths([join(root, 'bundle')])
      expect(result.filesScanned).toBe(1)
      // The bare-host pattern matches from the host, not the scheme.
      const offset = `var a=1;\nconst k = "`.length + (id === 'sentry-ingest-host' ? 'https://'.length : 0)
      const pattern = SECRET_PATTERNS.find((p) => p.id === id)!
      const hit = result.findings.find((f) => f.label === pattern.label)
      expect(hit).toEqual(expect.objectContaining({ file, offset }) as never)
    })
  }

  it('does not flag placeholders, docs or bare hex', () => {
    const text = [
      'token: "xoxb-your-bot-token"',
      'secret = "GOCSPX-short"',
      'see https://docs.sentry.io/platforms/ for ingestion docs',
      'slack client secret looks like 0123456789abcdef0123456789abcdef',
      'tilde Q~ in prose, aa8Q~short',
      'xoxe-1-short',
      'env GH_TOKEN=ghp_your_token_here, ghs_short, github_pat_short',
      'a highway_and_thoroughfare_go_github_pages',
    ].join('\n')
    write('docs.js', text)
    const result = scanPaths([root])
    expect(result.findings).toEqual([])
  })

  it('finds secrets in an app.asar-like binary blob', () => {
    // asar: a pickle header (uint32 sizes + JSON index), then raw uncompressed file contents.
    const header = Buffer.from(JSON.stringify({ files: { 'dist': { files: { 'main.cjs': { size: 400, offset: '0' } } } } }))
    const sizes = Buffer.alloc(16)
    sizes.writeUInt32LE(4, 0)
    sizes.writeUInt32LE(header.length + 8, 4)
    const bin = Buffer.from([0x00, 0xff, 0x7f, 0x80, 0x1b, 0x00, 0xfe])
    const blob = Buffer.concat([
      sizes,
      header,
      bin,
      filler(100_000),
      Buffer.from(`process.env.GOOGLE_OAUTH_CLIENT_SECRET||"${FAKE['google-oauth-client-secret']}"`),
      bin,
      filler(50_000, 7),
      Buffer.from(`\0"${FAKE['slack-token']}"\0`),
      filler(10, 3),
    ])
    write('resources/app.asar', blob)
    const result = scanPaths([join(root, 'resources')])
    const labels = result.findings.map((f) => f.label)
    expect(labels).toContain(SECRET_PATTERNS.find((p) => p.id === 'google-oauth-client-secret')!.label)
    expect(labels).toContain(SECRET_PATTERNS.find((p) => p.id === 'slack-token')!.label)
    expect(result.bytesScanned).toBe(blob.length)
  })

  it('finds a match split across a chunk boundary exactly once, at every split point', () => {
    const chunk = 4096
    for (const id of ['google-oauth-client-secret', 'microsoft-entra-client-secret', 'sentry-dsn'] as const) {
      const secret = `"${FAKE[id]}"`
      for (let shift = 1; shift < secret.length; shift++) {
        const start = chunk - shift
        const content = Buffer.concat([filler(start), Buffer.from(secret), filler(chunk * 2)])
        write('split.bin', content)
        const result = scanPaths([join(root, 'split.bin')], { chunkBytes: chunk })
        const label = SECRET_PATTERNS.find((p) => p.id === id)!.label
        const hits = result.findings.filter((f) => f.label === label)
        expect(hits.map((h) => h.offset), `${id} shift ${shift}`).toEqual([start + 1])
      }
    }
  })

  it('does not accept a too-long token cut off at a chunk boundary', () => {
    // 3 + digit + Q~ + 40 chars: Entra-shaped prefix, but longer than any Entra secret.
    const tooLong = `"${j('Ab1', '8Q', '~', 'x'.repeat(40))}"`
    const chunk = 4096
    for (let shift = 1; shift < tooLong.length; shift++) {
      write('long.bin', Buffer.concat([filler(chunk - shift), Buffer.from(tooLong), filler(chunk * 2)]))
      expect(scanPaths([join(root, 'long.bin')], { chunkBytes: chunk }).findings, `shift ${shift}`).toEqual([])
    }
  })

  it('gives the same findings for small chunks as for one whole-file window', () => {
    const parts: Buffer[] = []
    let pos = 0
    for (let i = 0; i < 40; i++) {
      const pad = filler(300 + ((i * 977) % 3000), i + 1)
      const secret = Buffer.from(`'${Object.values(FAKE)[i % 7]}'`)
      parts.push(pad, secret)
      pos += pad.length + secret.length
    }
    write('many.bin', Buffer.concat(parts))
    const file = join(root, 'many.bin')
    const whole = scanPaths([file], { chunkBytes: 1 << 24, maxListed: 1000 })
    expect(whole.findings.length).toBeGreaterThanOrEqual(40)
    for (const chunkBytes of [1, 1500, 2048, 4099]) {
      const chunked = scanPaths([file], { chunkBytes, maxListed: 1000 })
      expect(chunked.findings).toEqual(whole.findings)
    }
  })

  it('finds the literal value of a set forbidden variable without a known shape', () => {
    write('dist/main.cjs', `x="${'custom-confidential-value-42'}";`)
    const result = scanPaths([root], { literals: [{ label: 'AZURE_CLIENT_SECRET', value: 'custom-confidential-value-42' }] })
    expect(result.findings).toEqual([
      expect.objectContaining({ label: 'value of AZURE_CLIENT_SECRET', offset: 3, shown: '…' }) as never,
    ])
  })

  it('does not follow symlinks and reports them as skipped', () => {
    const outside = mkdtempSync(join(tmpdir(), 'check-build-env-outside-'))
    try {
      writeFileSync(join(outside, 'leak.js'), `"${FAKE['google-oauth-client-secret']}"`)
      write('scan/ok.js', 'ok')
      symlinkSync(join(outside, 'leak.js'), join(root, 'scan/link.js'))
      symlinkSync(outside, join(root, 'scan/linkdir'))
      const result = scanPaths([join(root, 'scan')])
      expect(result.findings).toEqual([])
      expect(result.filesScanned).toBe(1)
      expect(result.skipped.map((s) => s.why)).toEqual(['symlink (not followed)', 'symlink (not followed)'])
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('skips known vendored binaries and reports them', () => {
    const vendored = [
      'resources/app/node_modules/@anthropic-ai/claude-agent-sdk-binary/claude',
      'resources/app/node_modules/@anthropic-ai/claude-agent-sdk-binary/claude.exe',
      'resources/app/node_modules/@vscode/ripgrep/bin/rg',
      'resources/app/vendor/bun/bun',
      'resources/vendor/bun/bun.exe',
    ]
    for (const rel of vendored) write(rel, `o1.${'ingest.'}sentry.io`)
    write('resources/app/node_modules/@anthropic-ai/claude-agent-sdk-binary/package.json', `"${FAKE['slack-token']}"`)
    const result = scanPaths([join(root, 'resources')])
    expect(result.skipped.map((s) => s.file).sort()).toEqual(vendored.map((r) => join(root, r)).sort())
    // Only the exact binaries are skipped; the package.json next to one is still scanned.
    expect(result.findings).toHaveLength(1)
    expect(result.filesScanned).toBe(1)
  })
})

describe('allowlist of known-public third-party values', () => {
  const value = FAKE['google-oauth-client-secret']
  const allowlist = [
    {
      pathSuffix: 'resources/pi-agent-server/index.js',
      pattern: 'google-oauth-client-secret',
      sha256: createHash('sha256').update(value).digest('hex'),
      package: '@example/pkg',
    },
  ]
  const label = SECRET_PATTERNS.find((p) => p.id === 'google-oauth-client-secret')!.label

  it('allows a listed value in the listed path', () => {
    const file = write('resources/app/resources/pi-agent-server/index.js', `x={clientSecret:"${value}"}`)
    const result = scanPaths([join(root, 'resources')], { allowlist })
    expect(result.findings).toEqual([])
    expect(result.allowed).toEqual([{ file, offset: 'x={clientSecret:"'.length, package: '@example/pkg', pattern: 'google-oauth-client-secret' }])
  })

  it('fails the same value at another path', () => {
    write('resources/app/dist/main.cjs', `x="${value}"`)
    write('resources/app/resources/pi-agent-server/index.js.bak', `x="${value}"`)
    write('resources/app/resources/not-pi-agent-server/index.js', `x="${value}"`)
    const result = scanPaths([join(root, 'resources')], { allowlist })
    expect(result.allowed).toEqual([])
    expect(result.findings.map((f) => f.label)).toEqual([label, label, label])
  })

  it('fails a different value at the listed path, and still lists the allowed one', () => {
    const other = j('GOC', 'SPX-', 'AnotherFakeValue0123456789xy')
    write('resources/app/resources/pi-agent-server/index.js', `a="${value}";b="${other}"`)
    const result = scanPaths([join(root, 'resources')], { allowlist })
    expect(result.allowed).toHaveLength(1)
    expect(result.findings).toEqual([expect.objectContaining({ label, offset: 3 + value.length + 5 }) as never])
  })

  it('does not allow a listed value under a different pattern', () => {
    write('resources/pi-agent-server/index.js', `x="${value}"`)
    const result = scanPaths([root], { allowlist: [{ ...allowlist[0]!, pattern: 'slack-token' }] })
    expect(result.findings).toHaveLength(1)
  })

  it('ships well-formed entries', () => {
    const ids = new Set(SECRET_PATTERNS.map((p) => p.id))
    for (const entry of ALLOWED_PUBLIC_VALUES) {
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(ids.has(entry.pattern)).toBe(true)
      expect(entry.package.length).toBeGreaterThan(0)
      expect(entry.pathSuffix).not.toStartWith('/')
    }
  })

  it('still scans Darwin Codex binaries for other Sentry DSNs', () => {
    write('app/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex', FAKE['sentry-dsn'])
    write('app/node_modules/@openai/codex-darwin-x64/vendor/x86_64-apple-darwin/bin/codex', FAKE['sentry-dsn'])
    const result = scanPaths([root])
    expect(result.filesScanned).toBe(2)
    expect(result.allowed).toEqual([])
    expect(result.findings).toHaveLength(4)
  })

  // End to end with the real upstream file, when node_modules is installed. The value itself never
  // appears in this repo; only its hash does (ALLOWED_PUBLIC_VALUES).
  const piClientIdentity = resolve(import.meta.dir, '../../../node_modules/@earendil-works/pi-coding-agent/dist/core/client-identity.js')
  it.skipIf(!existsSync(piClientIdentity))('allows the real pi client in the packaged pi-agent-server bundle only', () => {
    mkdirSync(join(root, 'res/app/resources/pi-agent-server'), { recursive: true })
    mkdirSync(join(root, 'res/app/dist'), { recursive: true })
    copyFileSync(piClientIdentity, join(root, 'res/app/resources/pi-agent-server/index.js'))
    const ok = runCli(['--scan', 'res'])
    expect(ok.code).toBe(0)
    expect(ok.stderr).toContain('allowed: known public third-party value (@earendil-works/pi-coding-agent) in res/app/resources/pi-agent-server/index.js')
    expect(ok.stderr).not.toMatch(/GOCSPX-[A-Za-z0-9_-]{8}/)
    copyFileSync(piClientIdentity, join(root, 'res/app/dist/main.cjs'))
    const bad = runCli(['--scan', 'res'])
    expect(bad.code).toBe(1)
    expect(bad.stderr).toContain(`res/app/dist/main.cjs: ${label}`)
    expect(bad.stderr).not.toMatch(/GOCSPX-[A-Za-z0-9_-]{8}/)
  })
})

describe('CLI', () => {
  it('passes a clean env with no scan', () => {
    const r = runCli([])
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('')
    expect(r.stderr).toContain('release:check-env: OK')
  })

  it('passes with MICROSOFT_OAUTH_CLIENT_ID alone', () => {
    expect(runCli([], { MICROSOFT_OAUTH_CLIENT_ID: GUID }).code).toBe(0)
  })

  it('lists every problem, exits 1, and never prints a value', () => {
    write('.env', `GOOGLE_OAUTH_CLIENT_SECRET=${FAKE['google-oauth-client-secret']}\n`)
    write('out/main.cjs', Object.values(FAKE).map((s) => `"${s}"`).join(';') + ';"custom-confidential-value-42"')
    const env = {
      GOOGLE_OAUTH_CLIENT_SECRET: FAKE['google-oauth-client-secret'],
      SLACK_OAUTH_CLIENT_SECRET: 'abcdef0123456789abcdef0123456789',
      AZURE_CLIENT_SECRET: 'custom-confidential-value-42',
      GH_TOKEN: 'ghs_fakeGithubTokenValue',
    }
    const r = runCli(['--scan', 'out'], env)
    expect(r.code).toBe(1)
    expect(r.stdout).toBe('')
    for (const name of ['GOOGLE_OAUTH_CLIENT_SECRET is set', 'SLACK_OAUTH_CLIENT_SECRET is set', 'AZURE_CLIENT_SECRET is set', '.env exists']) {
      expect(r.stderr).toContain(name)
    }
    expect(r.stderr).not.toContain('GH_TOKEN is set')
    for (const p of SECRET_PATTERNS) expect(r.stderr).toContain(p.label)
    expect(r.stderr).toContain('value of AZURE_CLIENT_SECRET')
    for (const id of Object.keys(FAKE) as (keyof typeof FAKE)[]) expect(r.stderr).not.toContain(secretTail(id))
    for (const v of Object.values(env)) expect(r.stderr).not.toContain(v.slice(6))
    expect(r.stderr).toContain('GOCSPX-…')
  })

  it('fails on GH_TOKEN with --forbid-github-token', () => {
    const r = runCli(['--forbid-github-token'], { GH_TOKEN: 'ghs_fakeGithubTokenValue' })
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('GH_TOKEN is set')
    expect(r.stderr).not.toContain('fakeGithubTokenValue')
  })

  it('finds a secret straddling the default chunk boundary and reports bytes and files', () => {
    const secret = `"${FAKE['microsoft-entra-client-secret']}"`
    const start = DEFAULT_CHUNK_BYTES - 17
    write('big/app.bin', Buffer.concat([filler(start), Buffer.from(secret), filler(4096)]))
    write('big/small.js', 'clean')
    const r = runCli(['--scan', 'big'])
    expect(r.code).toBe(1)
    expect(r.stderr).toContain(`Microsoft Entra client secret (xxx8Q~…) at byte ${start + 1}`)
    expect(r.stderr).toMatch(/scanned 2 file\(s\), 8\.0 MiB/)
  })

  it('reports a clean scan with counts and skipped files', () => {
    write('res/app/dist/main.cjs', 'console.log("hi")')
    write('res/app/vendor/bun/bun', 'binary')
    const r = runCli(['--scan', 'res'])
    expect(r.code).toBe(0)
    expect(r.stderr).toContain('skipped res/app/vendor/bun/bun (Bun runtime binary')
    expect(r.stderr).toMatch(/scanned 1 file\(s\), .* skipped 1 \(/)
    expect(r.stderr).toContain('release:check-env: OK (environment and scan clean)')
  })

  it('fails when a scan finds no files', () => {
    mkdirSync(join(root, 'empty'))
    const r = runCli(['--scan', 'empty'])
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('no files to scan')
  })

  it('exits 2 on usage errors', () => {
    for (const args of [['--bogus'], ['--scan'], ['--scan', '--forbid-github-token'], ['positional'], ['--scan', 'does/not/exist']]) {
      const r = runCli(args)
      expect(r.code, args.join(' ')).toBe(2)
      expect(r.stderr).toContain('Usage:')
    }
  })

  it('prints usage and exits 0 for --help', () => {
    const r = runCli(['--help'])
    expect(r.code).toBe(0)
    expect(r.stderr).toContain('Usage:')
  })
})
