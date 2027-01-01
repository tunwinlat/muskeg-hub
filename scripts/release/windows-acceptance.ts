import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const NATIVE_PROVIDERS = ['codex', 'antigravity', 'muse'] as const
const NATIVE_CHECKS = [
  'safe-install',
  'safe-update',
  'rollback',
  'login',
  'models',
  'local-turn',
  'cancel-descendant-drain',
  'cold-resume',
  'sign-out-cleanup',
  'permission-modes',
  'private-isolation',
  'workspace-scope',
] as const

export const REQUIRED_CHECKS = [
  'clean-standalone-install',
  'claude-local-turn',
  'pi-local-turn',
  'permission-modes',
  'private-isolation',
  'workspace-scope',
  'app-updater-download-and-integrity',
  'app-updater-rejects-invalid-download',
  'app-updater-restart-and-state',
  'app-updater-up-to-date',
  ...NATIVE_PROVIDERS.flatMap(provider => NATIVE_CHECKS.map(check => `${provider}-${check}` as const)),
] as const

export const RECEIPT_NAMESPACE = 'windows-acceptance@muskeg-hub'
const SIGNER = 'windows-acceptance'
const BASELINE_INSTALLER_SHA256 = 'cc597aee745c2110a7eb3e975af24e6b00f071440b7c6ef33363fecdeb73e76b'
const SHA256 = /^[a-f0-9]{64}$/
const MAX_RECEIPT_BYTES = 16 * 1024

interface Candidate {
  repository: string
  commit: string
  runId: string
  sumsSha256: string
  installerSha256: string
  manifestSha256: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function checkReceipt(receipt: unknown, candidate: Candidate) {
  if (!isRecord(receipt) || receipt.schema !== 1 || receipt.tag !== 'v1.0.6' ||
      receipt.kind !== 'installed-windows11-acceptance') {
    throw new Error('Invalid Windows 11 acceptance receipt schema, tag or kind')
  }
  for (const [field, expected] of Object.entries(candidate)) {
    if (!expected || receipt[field] !== expected) throw new Error(`Receipt does not match candidate ${field}`)
  }

  const os = receipt.os
  if (!isRecord(os) || typeof os.caption !== 'string' || !/\bWindows 11\b/.test(os.caption) ||
      os.productType !== 1 || os.architecture !== 'x64' ||
      typeof os.build !== 'number' || !Number.isSafeInteger(os.build) || os.build < 22000) {
    throw new Error('Receipt must identify an x64 Windows 11 workstation')
  }
  if (receipt.baselineInstallerSha256 !== BASELINE_INSTALLER_SHA256) {
    throw new Error('Receipt must use the published v1.0.5 installer for upgrade')
  }
  const updater = receipt.updater
  if (!isRecord(updater) || updater.feed !== 'isolated-loopback' ||
      updater.downloadedInstallerSha256 !== candidate.installerSha256 ||
      updater.servedManifestSha256 !== candidate.manifestSha256) {
    throw new Error('Updater evidence must match the exact installer and manifest served in the isolated rehearsal')
  }

  const checks = receipt.checks
  if (!isRecord(checks) || Object.keys(checks).length !== REQUIRED_CHECKS.length) {
    throw new Error('Receipt must contain the complete installed acceptance matrix')
  }
  for (const id of REQUIRED_CHECKS) {
    const row = checks[id]
    if (!isRecord(row) || row.result !== 'pass' ||
        typeof row.evidenceSha256 !== 'string' || !SHA256.test(row.evidenceSha256)) {
      throw new Error(`Missing passing installed evidence for ${id}`)
    }
  }
}

export function verifyReceipt(receipt: string, signature: string, signerKey: string, candidate: Candidate) {
  if (!receipt || Buffer.byteLength(receipt) > MAX_RECEIPT_BYTES ||
      !signature || Buffer.byteLength(signature) > 4096) {
    throw new Error('Missing or oversized signed Windows 11 acceptance receipt')
  }
  const key = signerKey.trim()
  if (!/^ssh-ed25519 [A-Za-z0-9+/]+={0,2}$/.test(key)) {
    throw new Error('Missing or invalid trusted Windows acceptance signing key')
  }
  const temp = mkdtempSync(join(tmpdir(), 'windows-acceptance-'))
  try {
    const signers = join(temp, 'allowed_signers')
    const sig = join(temp, 'receipt.sig')
    writeFileSync(signers, `${SIGNER} namespaces="${RECEIPT_NAMESPACE}" ${key}\n`, { mode: 0o600 })
    writeFileSync(sig, signature, { mode: 0o600 })
    const verify = spawnSync('ssh-keygen', [
      '-Y', 'verify', '-f', signers, '-I', SIGNER, '-n', RECEIPT_NAMESPACE, '-s', sig,
    ], { input: receipt, stdio: ['pipe', 'ignore', 'ignore'] })
    if (verify.status !== 0) throw new Error('Windows acceptance signature failed verification')
    // Do not surface JSON parser diagnostics, which could include private receipt fields.
    let parsed: unknown
    try {
      parsed = JSON.parse(receipt)
    } catch {
      throw new Error('Windows acceptance receipt is not valid JSON')
    }
    checkReceipt(parsed, candidate)
  } finally {
    rmSync(temp, { recursive: true })
  }
}

if (import.meta.main) {
  const [sumsSha256, installerSha256, manifestSha256, ...rest] = process.argv.slice(2)
  const { GITHUB_REPOSITORY, GITHUB_SHA, GITHUB_RUN_ID } = process.env
  try {
    if (rest.length || !sumsSha256 || !SHA256.test(sumsSha256) ||
        !installerSha256 || !SHA256.test(installerSha256) || !manifestSha256 || !SHA256.test(manifestSha256) ||
        !GITHUB_REPOSITORY || !GITHUB_SHA || !GITHUB_RUN_ID) {
      throw new Error('Missing exact build context for Windows 11 acceptance')
    }
    const receipt = Buffer.from(process.env.WINDOWS_ACCEPTANCE_RECEIPT_B64 ?? '', 'base64').toString('utf8')
    verifyReceipt(
      receipt,
      Buffer.from(process.env.WINDOWS_ACCEPTANCE_SIGNATURE_B64 ?? '', 'base64').toString('utf8'),
      process.env.WINDOWS_ACCEPTANCE_SIGNER_KEY ?? '',
      {
        repository: GITHUB_REPOSITORY, commit: GITHUB_SHA, runId: GITHUB_RUN_ID,
        sumsSha256, installerSha256, manifestSha256,
      },
    )
    const receiptSha256 = createHash('sha256').update(receipt).digest('hex')
    console.log(`Verified Windows 11 installed acceptance for installer ${installerSha256} (receipt ${receiptSha256})`)
  } catch (error) {
    console.error(`windows-acceptance: ${(error as Error).message}`)
    process.exitCode = 1
  }
}
