#!/usr/bin/env bun
/**
 * Release build-environment guard (contract: docs/releasing.md §4, "everything baked in is public").
 *
 *   bun run --silent release:check-env                                   # env check only
 *   bun run --silent release:check-env --scan apps/electron/release/linux-unpacked/resources
 *   bun run --silent release:check-env --forbid-github-token             # also fail on GH_TOKEN/GITHUB_TOKEN
 *
 * The main-process bundle inlines some environment variables as string literals
 * (scripts/electron-build-main.ts, scripts/build/win32.ts + apps/electron/scripts/build-win.ps1, and
 * the apps/electron `build:main` script all pass `--define:process.env.X`), and every build path
 * also loads a repo-root `.env`. Whatever is set there ships in every installer. Owner decision for
 * release builds: no OAuth client secrets at all, Google and Slack client IDs unset for now;
 * MICROSOFT_OAUTH_CLIENT_ID (a public PKCE client) is allowed.
 *
 * Always (env check), fail when:
 *   - a variable in FORBIDDEN_BUILD_ENV (packages/session-tools-core/src/runtime/secret-env.ts) is non-empty; that includes any `*_OAUTH_CLIENT_SECRET`;
 *   - MICROSOFT_OAUTH_CLIENT_ID is set but not a GUID (it is inlined verbatim; a `"` would inject code);
 *   - a file in FORBIDDEN_DOTENV exists: the repo-root `.env`, `.env.local`, `.env.production*`, or
 *     any `.env*` in apps/electron or the renderer's Vite root apps/electron/src/renderer
 *     (`.env.example` is allowed). The repo root is resolved from this file, not the cwd.
 *   GH_TOKEN/GITHUB_TOKEN are only forbidden with --forbid-github-token (runners may set them).
 *
 * With --scan <path> (repeatable; a file or a directory, walked without following symlinks), the
 * raw bytes of every file are searched for SECRET_PATTERNS plus the literal value of any forbidden
 * variable that is set (8+ bytes), so a leaked value is caught even without a known shape. Electron
 * packaging here uses `asar: false`, so the bundle is plain files under resources/app/; an app.asar,
 * if one is ever used, stores file contents uncompressed, so raw bytes work either way. Files are
 * read in chunks with an overlap, so a match spanning a chunk boundary is still found exactly once.
 * Known vendored binaries (VENDORED_SKIP) are not scanned; they come from checksummed downloads,
 * not from this build's environment, and are reported as skipped. Known-public third-party values
 * (ALLOWED_PUBLIC_VALUES: path suffix + pattern + sha256 of the value) are reported as allowed.
 *
 * Known blind spots:
 *   - A Slack *client secret* is 32 bare hex characters, indistinguishable from any hash, so it
 *     has no pattern here and a clean scan does NOT prove one is absent. Its protection is the env
 *     check (SLACK_OAUTH_CLIENT_SECRET and `.env` must be absent in the build step), plus the
 *     literal-value scan when the variable is set in the environment that runs the scan.
 *   - Literal-value scanning only sees the raw UTF-8 bytes of the value. It misses values that were
 *     escaped, split, minified or encoded (base64, UTF-16) on their way into the bundle, and values
 *     shorter than 8 bytes.
 *   - Secrets that only existed in a `.env` loaded at build time and match no pattern are only
 *     caught indirectly (the `.env` check), not by the scan.
 *   - Vendored binaries in VENDORED_SKIP are not scanned.
 *   - The scan runs on what you point it at; the Electron executable and Chromium files outside
 *     resources/ are not expected inputs (they are prebuilt, not built from this environment).
 *   - Upstream SDKs carry example/diagnostic Sentry DSNs (e.g. @sentry/browser diagnose-sdk); if one
 *     is ever bundled, the Sentry patterns flag it, same as scripts/check-bundle-telemetry.ts.
 *
 * Exit codes: 0 clean, 1 at least one problem (every problem is listed on stderr), 2 usage error
 * (including a --scan path that does not exist). All output goes to stderr. Values are never
 * printed: problems name the variable or file, the pattern and a byte offset, and at most a
 * pattern's fixed, non-secret prefix (e.g. `GOCSPX-…`).
 */

import { closeSync, lstatSync, openSync, readdirSync, readSync } from 'fs'
import { createHash } from 'crypto'
import { join, relative, resolve, sep } from 'path'
import {
  FORBIDDEN_BUILD_ENV,
  GITHUB_TOKEN_VARS,
  matchesEnvName,
  type EnvNameRule,
} from '../../packages/session-tools-core/src/runtime/secret-env.ts'

/** Repo root, resolved from this file so the cwd doesn't matter. */
export const REPO_ROOT = resolve(import.meta.dir, '..', '..')

/**
 * The forbidden-variable lists and the name matcher live in session-tools-core's secret-env module,
 * so the child-process env filters strip the same secrets (one list). Edit them there.
 */
export type ForbiddenEnvVar = EnvNameRule
export { FORBIDDEN_BUILD_ENV, GITHUB_TOKEN_VARS, matchesEnvName }

/** Literal values shorter than this aren't searched for (they would match everywhere). */
export const MIN_LITERAL_LENGTH = 8

export interface SetForbiddenVar {
  name: string
  rule: ForbiddenEnvVar
  value: string
}

/** Forbidden variables that are set to a non-empty value, sorted by name. */
export function findForbiddenEnv(
  env: Record<string, string | undefined>,
  opts: { forbidGithubToken?: boolean } = {},
): SetForbiddenVar[] {
  const rules = opts.forbidGithubToken ? [...FORBIDDEN_BUILD_ENV, ...GITHUB_TOKEN_VARS] : FORBIDDEN_BUILD_ENV
  const found: SetForbiddenVar[] = []
  for (const name of Object.keys(env).sort()) {
    const value = env[name]
    if (value === undefined || value === '') continue
    const rule = rules.find((r) => matchesEnvName(r.name, name))
    if (rule) found.push({ name, rule, value })
  }
  return found
}

/**
 * Dotenv files that must not exist in a release checkout, by directory (relative to the repo root).
 * `.env.example` (tracked, no values) is always allowed.
 */
export const FORBIDDEN_DOTENV: readonly { dir: string; name: RegExp; why: string }[] = [
  { dir: '.', name: /^\.env$/, why: 'loaded by every build path (electron-build-main.ts, build-*.sh/.ps1, build:main), which inline what it sets' },
  { dir: '.', name: /^\.env\.local$/, why: 'local overrides; must not be present in a release checkout' },
  { dir: '.', name: /^\.env\.production/, why: 'production overrides; must not be present in a release checkout' },
  { dir: 'apps/electron', name: /^\.env/, why: 'app-level env file; must not be present in a release checkout' },
  { dir: 'apps/electron/src/renderer', name: /^\.env/, why: 'the renderer Vite root (apps/electron/vite.config.ts); Vite loads .env* from it and inlines VITE_* values' },
]
const ALLOWED_DOTENV = new Set(['.env.example'])

/** If set, MICROSOFT_OAUTH_CLIENT_ID is inlined verbatim, so it must be a plain GUID. */
const GUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

export function findForbiddenDotenv(rootDir: string = REPO_ROOT): { path: string; why: string }[] {
  const found: { path: string; why: string }[] = []
  for (const rule of FORBIDDEN_DOTENV) {
    let names: string[]
    try {
      names = readdirSync(join(rootDir, rule.dir))
    } catch {
      continue
    }
    for (const name of names.sort()) {
      if (rule.name.test(name) && !ALLOWED_DOTENV.has(name)) found.push({ path: join(rootDir, rule.dir, name), why: rule.why })
    }
  }
  return found
}

/**
 * Env check: problems for every forbidden variable that is set, a malformed
 * MICROSOFT_OAUTH_CLIENT_ID, and every forbidden dotenv file (readdir, so dangling symlinks count).
 */
export function checkBuildEnv(
  env: Record<string, string | undefined>,
  rootDir: string = REPO_ROOT,
  opts: { forbidGithubToken?: boolean } = {},
): string[] {
  const problems = findForbiddenEnv(env, opts).map(
    ({ name, rule, value }) => `${name} is set (${value.length} chars) but must be empty or unset: ${rule.why}`,
  )
  for (const name of Object.keys(env)) {
    const value = env[name]
    if (name.toUpperCase() === 'MICROSOFT_OAUTH_CLIENT_ID' && value && !GUID_RE.test(value)) {
      problems.push(`${name} is set (${value.length} chars) but is not a GUID; it is inlined verbatim into the main bundle`)
    }
  }
  for (const { path, why } of findForbiddenDotenv(rootDir)) {
    problems.push(`${path} exists (${why}). Remove it from the release checkout`)
  }
  return problems
}

// ---------------------------------------------------------------------------------------------
// Byte scan

export interface SecretPattern {
  id: string
  label: string
  /**
   * A literal every match contains. The scan finds it with Buffer.indexOf (native, fast) and only
   * then runs `re` on a small slice around it: lookbehind regexes over hundreds of MB are far too
   * slow to run directly.
   */
  anchor: string
  /** Most characters a match can have before its anchor. */
  before: number
  /** Global regex over latin1-decoded bytes (1 char = 1 byte). Quantifiers must be bounded. */
  re: RegExp
  /** Length of the fixed, non-secret prefix that may be printed (0 = print nothing). */
  showPrefix: number
}

/** Longest match any SECRET_PATTERNS entry can produce (keep in sync; the tests check it). */
export const MAX_PATTERN_MATCH = 256

export const SECRET_PATTERNS: readonly SecretPattern[] = [
  {
    id: 'google-oauth-client-secret',
    label: 'Google OAuth client secret (GOCSPX-…)',
    anchor: 'GOCSPX-',
    before: 0,
    re: /(?<![A-Za-z0-9_-])GOCSPX-[A-Za-z0-9_-]{24,64}/g,
    showPrefix: 7,
  },
  {
    // Entra ID (Azure AD) client secrets since 2021: 3 chars, a version digit, `Q~`, then 31-34
    // chars from [A-Za-z0-9_~.-], 40 chars in total (the shape gitleaks' azure-ad-client-secret
    // rule and Microsoft Purview's "Microsoft Entra client secret" SIT look for).
    id: 'microsoft-entra-client-secret',
    label: 'Microsoft Entra client secret (xxx8Q~…)',
    anchor: 'Q~',
    before: 4,
    re: /(?<![A-Za-z0-9_~.-])[A-Za-z0-9_~.]{3}[0-9]Q~[A-Za-z0-9_~.-]{31,34}(?![A-Za-z0-9_~.-])/g,
    showPrefix: 0,
  },
  {
    // Bot/user/legacy tokens: xoxb-<team id>-<…>, xoxp-<team>-<user>-<…>, xoxa/xoxo/xoxs/xoxr.
    id: 'slack-token',
    label: 'Slack token (xox[abposr]-…)',
    anchor: 'xox',
    before: 0,
    re: /(?<![A-Za-z0-9])xox[abposr]-[0-9]{6,15}-[0-9A-Za-z-]{8,120}/g,
    showPrefix: 5,
  },
  {
    // Rotating tokens: xoxe-1-… (refresh) and xoxe.xoxp-1-… / xoxe.xoxb-1-… (access).
    id: 'slack-rotating-token',
    label: 'Slack rotating token (xoxe-1-… / xoxe.xox?-1-…)',
    anchor: 'xoxe',
    before: 0,
    re: /(?<![A-Za-z0-9])xoxe(?:\.xox[bp])?-1-[A-Za-z0-9-]{20,200}/g,
    showPrefix: 4,
  },
  {
    id: 'slack-app-token',
    label: 'Slack app-level token (xapp-1-…)',
    anchor: 'xapp-',
    before: 0,
    re: /(?<![A-Za-z0-9])xapp-1-[A-Z0-9]{6,20}-[0-9]{6,20}-[a-f0-9]{20,100}/g,
    showPrefix: 5,
  },
  {
    // GitHub tokens: classic PAT (ghp_), OAuth (gho_), user-to-server (ghu_), server-to-server
    // (ghs_, e.g. a workflow's GITHUB_TOKEN) and refresh (ghr_): prefix + 36+ base62 characters.
    id: 'github-token',
    label: 'GitHub token (gh[pousr]_…)',
    anchor: 'gh',
    before: 0,
    re: /(?<![A-Za-z0-9_])gh[pousr]_[A-Za-z0-9]{36,251}(?![A-Za-z0-9])/g,
    showPrefix: 4,
  },
  {
    // Fine-grained personal access tokens: github_pat_ + 82 characters ([A-Za-z0-9_]).
    id: 'github-fine-grained-pat',
    label: 'GitHub fine-grained token (github_pat_…)',
    anchor: 'github_pat_',
    before: 0,
    re: /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{80,245}(?![A-Za-z0-9_])/g,
    showPrefix: 11,
  },
  {
    // https://<32 hex public key>@o<org>.ingest[.us|.de].sentry.io/<project>
    id: 'sentry-dsn',
    label: 'Sentry DSN (https://<key>@…ingest…sentry.io/…)',
    anchor: '.sentry.io/',
    before: 190,
    re: /https?:\/\/[0-9a-f]{32}@[a-z0-9.-]{0,100}ingest[a-z0-9.-]{0,40}\.sentry\.io\/[0-9]{1,20}/g,
    showPrefix: 8,
  },
  {
    // A bare ingest host (an ingest URL without a key still means a baked-in Sentry endpoint).
    id: 'sentry-ingest-host',
    label: 'Sentry ingest host (…ingest[.us|.de].sentry.io)',
    anchor: 'ingest',
    before: 22,
    re: /(?<![A-Za-z0-9-])(?:o[0-9]{1,20}\.)?ingest(?:\.[a-z]{2})?\.sentry\.io/g,
    showPrefix: 0,
  },
]

export interface VendoredSkip {
  /** Matched against the path relative to the --scan root, with `/` separators. */
  re: RegExp
  why: string
}

/**
 * Vendored native binaries that are not scanned: they are downloaded (checksummed) or copied from
 * npm, not built from this environment, and they are big (the Claude binary alone is ~340 MB) and
 * may contain their own vendors' public endpoints. Paths are as packaged under resources/.
 */
export const VENDORED_SKIP: readonly VendoredSkip[] = [
  { re: /(^|\/)app\/node_modules\/@anthropic-ai\/claude-agent-sdk-binary\/claude(\.exe)?$/, why: 'Claude Agent SDK native binary' },
  { re: /(^|\/)app\/node_modules\/@vscode\/ripgrep\/bin\/rg(\.exe)?$/, why: 'ripgrep binary' },
  { re: /(^|\/)vendor\/bun\/bun(\.exe)?$/, why: 'Bun runtime binary' },
]

export interface AllowedPublicValue {
  /** Path suffix (`/` separators) of the file the value may appear in; any other file still fails. */
  pathSuffix: string
  /** SECRET_PATTERNS id the value matches. */
  pattern: string
  /** sha256 (hex) of the exact matched bytes. Never store the value itself. */
  sha256: string
  /** Package that ships the value (printed when it is allowed). */
  package: string
}

/**
 * Known-public third-party values that a pattern flags, allowed only in the listed file. Anything
 * else still fails: another value in that file, or this value in any other file. Each entry says
 * where the value comes from and why it is public. To add one, hash the matched bytes locally
 * (never paste the value into the repo, a log or a PR).
 */
export const ALLOWED_PUBLIC_VALUES: readonly AllowedPublicValue[] = [
  {
    // @earendil-works/pi-coding-agent 1.9.0, dist/core/client-identity.js, PI_GOOGLE_AI_ULTRA_CLIENT:
    // pi's Google "Desktop app" OAuth client. Upstream documents the secret as public by design
    // (an installed app can't keep it secret, RFC 8252 §8.5; Google treats it as non-confidential;
    // PKCE + loopback redirect protect sign-in). It ships because packages/pi-agent-server bundles
    // pi-coding-agent into resources/pi-agent-server/index.js (packaged at
    // resources/app/resources/pi-agent-server/index.js).
    pathSuffix: 'resources/pi-agent-server/index.js',
    pattern: 'google-oauth-client-secret',
    sha256: '4cfcbab0e26cc1dad201d9b482e2aa3cf674e2ad48f4e49ec8b88777ece03ad5',
    package: '@earendil-works/pi-coding-agent',
  },
  {
    // @openai/codex 0.177.1-win32-x64. The executable embeds the public feedback
    // DSN from codex-rs/feedback/src/lib.rs at the upstream rust-v0.177.1 tag.
    pathSuffix: 'app/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe',
    pattern: 'sentry-dsn',
    sha256: '75da7b84f76b59c8b7dc7d971310dadb7401960e69640320eaa89505d82f43db',
    package: '@openai/codex-win32-x64',
  },
  {
    // The ingest-host pattern also matches within that same upstream feedback DSN.
    pathSuffix: 'app/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe',
    pattern: 'sentry-ingest-host',
    sha256: '9df25f62892e8f20954dde6a93c523449d8cf927a36edea10526056fb9097a5f',
    package: '@openai/codex-win32-x64',
  },
  // Both lockfile-verified Darwin Codex 0.177.1 tarballs embed the same public feedback DSN.
  {
    pathSuffix: 'app/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex',
    pattern: 'sentry-dsn',
    sha256: '75da7b84f76b59c8b7dc7d971310dadb7401960e69640320eaa89505d82f43db',
    package: '@openai/codex-darwin-arm64',
  },
  {
    pathSuffix: 'app/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex',
    pattern: 'sentry-ingest-host',
    sha256: '9df25f62892e8f20954dde6a93c523449d8cf927a36edea10526056fb9097a5f',
    package: '@openai/codex-darwin-arm64',
  },
  {
    pathSuffix: 'app/node_modules/@openai/codex-darwin-x64/vendor/x86_64-apple-darwin/bin/codex',
    pattern: 'sentry-dsn',
    sha256: '75da7b84f76b59c8b7dc7d971310dadb7401960e69640320eaa89505d82f43db',
    package: '@openai/codex-darwin-x64',
  },
  {
    pathSuffix: 'app/node_modules/@openai/codex-darwin-x64/vendor/x86_64-apple-darwin/bin/codex',
    pattern: 'sentry-ingest-host',
    sha256: '9df25f62892e8f20954dde6a93c523449d8cf927a36edea10526056fb9097a5f',
    package: '@openai/codex-darwin-x64',
  },
]

export function pathHasSuffix(file: string, suffix: string): boolean {
  const posix = file.split(sep).join('/').replace(/\\/g, '/')
  return posix === suffix || posix.endsWith(`/${suffix}`)
}

export const DEFAULT_CHUNK_BYTES = 8 * 1024 * 1024

export interface ScanFinding {
  file: string
  label: string
  offset: number
  shown: string
}

export interface ScanResult {
  findings: ScanFinding[]
  /** Matches beyond the first few per file and pattern, by `file\0label`. */
  extraCounts: Map<string, number>
  filesScanned: number
  bytesScanned: number
  skipped: { file: string; bytes: number; why: string }[]
  /** Matches allowed by ALLOWED_PUBLIC_VALUES (not problems). */
  allowed: { file: string; offset: number; package: string; pattern: string }[]
  /** Paths that couldn't be read (problems). */
  errors: string[]
}

export interface ScanOptions {
  /** Literal values to search for (e.g. set forbidden variables), labelled by variable name. */
  literals?: { label: string; value: string }[]
  chunkBytes?: number
  /** How many matches per file and pattern are listed individually. */
  maxListed?: number
  /** Override ALLOWED_PUBLIC_VALUES (tests). */
  allowlist?: readonly AllowedPublicValue[]
}

interface Matcher {
  /** SECRET_PATTERNS id, or undefined for literal values (never allowlisted). */
  id?: string
  label: string
  showPrefix: number
  /** First match starting in [from, limit) of `window`, or null. */
  find(window: Buffer, from: number, limit: number): { index: number; length: number } | null
}

function patternMatcher(p: SecretPattern): Matcher {
  const anchor = Buffer.from(p.anchor, 'latin1')
  const re = new RegExp(p.re.source, p.re.flags.includes('g') ? p.re.flags : `${p.re.flags}g`)
  return {
    id: p.id,
    label: p.label,
    showPrefix: p.showPrefix,
    find(window, from, limit) {
      for (let a = window.indexOf(anchor, from); a >= 0 && a - p.before < limit; a = window.indexOf(anchor, a + 1)) {
        // One extra byte on each side so lookbehind/lookahead see real context.
        const s0 = Math.max(0, a - p.before - 1)
        const s1 = Math.min(window.length, a + MAX_PATTERN_MATCH + 1)
        const text = window.toString('latin1', s0, s1)
        re.lastIndex = Math.max(0, from - s0)
        const m = re.exec(text)
        // A match that starts after this anchor belongs to a later anchor; it is found from there.
        if (m && s0 + m.index <= a && s0 + m.index < limit) return { index: s0 + m.index, length: m[0].length }
      }
      return null
    },
  }
}

function literalMatcher(label: string, value: string): Matcher {
  const needle = Buffer.from(value, 'utf8')
  return {
    label,
    showPrefix: 0,
    find(window, from, limit) {
      const index = window.indexOf(needle, from)
      return index < 0 || index >= limit ? null : { index, length: needle.length }
    },
  }
}

function walk(root: string, onFile: (path: string, rel: string, size: number) => void, onSymlink: (path: string) => void) {
  const visit = (path: string, rel: string) => {
    const st = lstatSync(path)
    if (st.isSymbolicLink()) return onSymlink(path)
    if (st.isDirectory()) {
      for (const name of readdirSync(path).sort()) visit(join(path, name), rel ? `${rel}/${name}` : name)
      return
    }
    if (st.isFile()) onFile(path, rel, st.size)
  }
  visit(root, '')
}

/**
 * Scan files for secret patterns and literal values, in overlapping chunks.
 *
 * Each window is `carry` (2·M bytes from the previous window) + up to chunkBytes new bytes, where
 * M exceeds the longest possible match plus the context a matcher reads around it. A window only accepts matches that *start*
 * in its owned range [M, len - M) (the first window from 0, the last up to len), and the ranges of
 * consecutive windows tile the file. Searching starts at the owned start, so lookbehind still sees
 * the bytes before it, and every accepted match ends (with its lookahead) inside the window. Per
 * matcher, the search resumes after the previous match, so results equal a single whole-file scan.
 */
export function scanPaths(paths: string[], opts: ScanOptions = {}): ScanResult {
  const literals = (opts.literals ?? []).filter((l) => Buffer.byteLength(l.value) >= MIN_LITERAL_LENGTH)
  const longestLiteral = Math.max(0, ...literals.map((l) => Buffer.byteLength(l.value)))
  // A pattern match lies within [anchor - before, anchor + MAX_PATTERN_MATCH], and the matcher reads
  // one byte past each end; M must cover that so every owned match is fully inside its window.
  const maxBefore = Math.max(...SECRET_PATTERNS.map((p) => p.before))
  const M = Math.max(maxBefore + MAX_PATTERN_MATCH + 2, longestLiteral + 2)
  const carryBytes = 2 * M
  const chunkBytes = Math.max(opts.chunkBytes ?? DEFAULT_CHUNK_BYTES, carryBytes)
  const maxListed = opts.maxListed ?? 3
  const matchers: Matcher[] = [
    ...SECRET_PATTERNS.map(patternMatcher),
    ...literals.map((l) => literalMatcher(`value of ${l.label}`, l.value)),
  ]
  const result: ScanResult = {
    findings: [],
    extraCounts: new Map(),
    filesScanned: 0,
    bytesScanned: 0,
    skipped: [],
    allowed: [],
    errors: [],
  }
  const allowlist = opts.allowlist ?? ALLOWED_PUBLIC_VALUES
  const buf = Buffer.allocUnsafe(carryBytes + chunkBytes)

  const scanFile = (file: string) => {
    const firstFinding = result.findings.length
    const counts = new Map<string, number>()
    const allowHere = allowlist.filter((a) => pathHasSuffix(file, a.pathSuffix))
    const nextAbs = new Array<number>(matchers.length).fill(0)
    let fd: number
    try {
      fd = openSync(file, 'r')
    } catch (err) {
      result.errors.push(`${file}: cannot open (${(err as NodeJS.ErrnoException).code ?? err})`)
      return
    }
    try {
      let abs = 0 // absolute offset of buf[0]
      let carry = 0
      let first = true
      for (;;) {
        let n = 0
        while (n < chunkBytes) {
          const got = readSync(fd, buf, carry + n, chunkBytes - n, null)
          if (got === 0) break
          n += got
        }
        const eof = n < chunkBytes
        const len = carry + n
        result.bytesScanned += n
        const window = buf.subarray(0, len)
        const ownStart = first ? 0 : M
        const ownEnd = eof ? len : len - M
        for (let i = 0; i < matchers.length; i++) {
          const matcher = matchers[i]!
          let from = Math.max(ownStart, nextAbs[i]! - abs)
          while (from < ownEnd) {
            const m = matcher.find(window, from, ownEnd)
            if (!m || m.index >= ownEnd) break
            from = m.index + Math.max(m.length, 1)
            nextAbs[i] = abs + from
            const candidates = allowHere.filter((a) => a.pattern === matcher.id)
            if (candidates.length > 0) {
              const digest = createHash('sha256').update(window.subarray(m.index, m.index + m.length)).digest('hex')
              const entry = candidates.find((a) => a.sha256 === digest)
              if (entry) {
                result.allowed.push({ file, offset: abs + m.index, package: entry.package, pattern: entry.pattern })
                continue
              }
            }
            const count = (counts.get(matcher.label) ?? 0) + 1
            counts.set(matcher.label, count)
            if (count <= maxListed) {
              const prefix = matcher.showPrefix > 0 ? window.toString('latin1', m.index, m.index + matcher.showPrefix) : ''
              result.findings.push({ file, label: matcher.label, offset: abs + m.index, shown: `${prefix}…` })
            }
          }
        }
        if (eof) break
        buf.copy(buf, 0, len - carryBytes, len)
        abs += len - carryBytes
        carry = carryBytes
        first = false
      }
    } catch (err) {
      result.errors.push(`${file}: read failed (${(err as NodeJS.ErrnoException).code ?? err})`)
    } finally {
      closeSync(fd)
    }
    result.filesScanned++
    // Report in file order (windows interleave the matchers).
    const own = result.findings.splice(firstFinding).sort((a, b) => a.offset - b.offset || a.label.localeCompare(b.label))
    result.findings.push(...own)
    for (const [label, count] of counts) {
      if (count > maxListed) result.extraCounts.set(`${file}\0${label}`, count - maxListed)
    }
  }

  for (const root of paths) {
    walk(
      root,
      (file, rel, size) => {
        const relPosix = rel.split(sep).join('/')
        const skip = VENDORED_SKIP.find((s) => s.re.test(relPosix || file.split(sep).join('/')))
        if (skip) result.skipped.push({ file, bytes: size, why: skip.why })
        else scanFile(file)
      },
      (link) => result.skipped.push({ file: link, bytes: 0, why: 'symlink (not followed)' }),
    )
  }
  return result
}

// ---------------------------------------------------------------------------------------------
// CLI

interface CliArgs {
  scan: string[]
  forbidGithubToken: boolean
  help: boolean
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { scan: [], forbidGithubToken: false, help: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    switch (arg) {
      case '--scan': {
        const v = argv[++i]
        if (!v || v.startsWith('--')) throw new Error('--scan needs a path')
        args.scan.push(resolve(v))
        break
      }
      case '--forbid-github-token':
        args.forbidGithubToken = true
        break
      case '-h':
      case '--help':
        args.help = true
        break
      default:
        throw new Error(arg.startsWith('-') ? `Unknown option: ${arg}` : `Unexpected argument: ${arg}`)
    }
  }
  return args
}

const USAGE = `Usage: bun run --silent release:check-env [--scan <file-or-dir>]... [--forbid-github-token]
Fails (exit 1) if the build environment holds OAuth secrets or other values that must not be baked
into a release build, or a repo-root .env exists; with --scan, also if built files contain secret
patterns or the value of a forbidden variable. Exit 0 = clean, 2 = usage error. See docs/releasing.md §4.`

function mib(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

export function main(argv: string[], env: Record<string, string | undefined> = process.env, rootDir: string = REPO_ROOT): number {
  let args: CliArgs
  try {
    args = parseArgs(argv)
  } catch (err) {
    console.error(`release:check-env: ${(err as Error).message}\n${USAGE}`)
    return 2
  }
  if (args.help) {
    console.error(USAGE)
    return 0
  }
  const missing = args.scan.filter((p) => {
    try {
      lstatSync(p)
      return false
    } catch {
      return true
    }
  })
  if (missing.length > 0) {
    for (const p of missing) console.error(`release:check-env: --scan path does not exist: ${p}`)
    console.error(USAGE)
    return 2
  }

  const problems = checkBuildEnv(env, rootDir, { forbidGithubToken: args.forbidGithubToken })
  const parts = ['environment']

  if (args.scan.length > 0) {
    const literals = findForbiddenEnv(env, { forbidGithubToken: true }).map((v) => ({ label: v.name, value: v.value }))
    const started = performance.now()
    const scan = scanPaths(args.scan, { literals })
    const secs = ((performance.now() - started) / 1000).toFixed(1)
    const rel = (p: string) => relative(process.cwd(), p) || p
    for (const f of scan.findings) {
      problems.push(`${rel(f.file)}: ${f.label} at byte ${f.offset}${f.shown === '…' ? '' : ` (${f.shown})`}`)
    }
    for (const [key, extra] of scan.extraCounts) {
      const [file, label] = key.split('\0') as [string, string]
      problems.push(`${rel(file)}: ${label}: ${extra} more match(es) not listed`)
    }
    problems.push(...scan.errors)
    if (scan.filesScanned === 0) problems.push(`--scan found no files to scan in ${args.scan.map(rel).join(', ')}`)
    for (const a of scan.allowed) {
      console.error(`release:check-env: allowed: known public third-party value (${a.package}) in ${rel(a.file)} (${a.pattern} at byte ${a.offset})`)
    }
    for (const s of scan.skipped) {
      console.error(`release:check-env: skipped ${rel(s.file)} (${s.why}${s.bytes ? `, ${mib(s.bytes)}` : ''})`)
    }
    const skippedBytes = scan.skipped.reduce((sum, s) => sum + s.bytes, 0)
    const shortLiterals = literals.filter((l) => Buffer.byteLength(l.value) < MIN_LITERAL_LENGTH).map((l) => l.label)
    if (shortLiterals.length > 0) {
      console.error(`release:check-env: values shorter than ${MIN_LITERAL_LENGTH} bytes not searched for: ${shortLiterals.join(', ')}`)
    }
    const searched = literals.length - shortLiterals.length
    const literalNote = searched ? `, plus the value(s) of ${searched} set variable(s)` : ''
    // Always reported, pass or fail, so the workflow log shows what was covered.
    console.error(
      `release:check-env: scanned ${scan.filesScanned} file(s), ${mib(scan.bytesScanned)} in ${secs}s for ` +
        `${SECRET_PATTERNS.length} patterns${literalNote}; skipped ${scan.skipped.length} (${mib(skippedBytes)})`,
    )
    parts.push('scan')
  }

  if (problems.length > 0) {
    console.error(`release:check-env: FAILED (${problems.length} problem(s))`)
    for (const p of problems) console.error(`  - ${p}`)
    return 1
  }
  console.error(`release:check-env: OK (${parts.join(' and ')} clean)`)
  return 0
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)))
}
