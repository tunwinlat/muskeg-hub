import { writeFileSync } from 'node:fs'
import { platform, arch } from 'node:process'

// Results are explicit: a fixture or unsupported host must never be recorded as a pass.
export function createReceipt({ revision, artifactSha256, transport, environment }) {
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error('Expected a full revision SHA')
  if (!/^[a-f0-9]{64}$/.test(artifactSha256)) throw new Error('Expected an artifact SHA-256')
  if (!['local-workspace', 'remote-workspace'].includes(transport)) throw new Error('Invalid transport')
  if (!['installed', 'fixture'].includes(environment)) throw new Error('Invalid environment')
  const checks = []
  return {
    record(id, outcome, evidence) {
      if (!/^[a-z0-9-]+$/.test(id) || checks.some(check => check.id === id)) throw new Error('Invalid or duplicate case ID')
      if (!['pass', 'fail', 'unsupported', 'not-run'].includes(outcome)) throw new Error('Invalid outcome')
      if (typeof evidence !== 'string' || !evidence.trim()) throw new Error('Evidence is required')
      checks.push({ id, outcome, evidence })
    },
    save(path) {
      writeFileSync(path, JSON.stringify({ revision, artifactSha256, platform, arch, transport, environment, checks }, null, 2) + '\n', { flag: 'wx' })
    },
  }
}
