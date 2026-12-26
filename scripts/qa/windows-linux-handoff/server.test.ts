// Test-only service replacement. Run inside a disposable Linux guest with bun test.
// The product server, RPC handler, workspace admission and transport remain real.
// Run from the product checkout after a frozen dependency install:
// QA_PRODUCT_ROOT=<absolute checkout> QA_HANDOFF_WORKSPACE=<workspace id>
// QA_HANDOFF_EVIDENCE=<fresh absolute file> bun test <absolute path to this file>
// Supply an isolated HOME/config, CRAFT_SERVER_TOKEN, CRAFT_RPC_HOST/PORT,
// CRAFT_RPC_TLS_CERT/KEY, and CRAFT_NATIVE_AGENT_MANAGEMENT_WORKSPACE=<workspace id>.
// Events contain only action names and a workspace-match boolean. The sole accepted
// code is synthetic-handoff-code; the returned model id is fixture-model. Touch
// <evidence>.stop to stop the test loop. Never use a real profile or vendor account.
import { appendFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { mock, test } from 'bun:test'

const root = process.env.QA_PRODUCT_ROOT
const evidence = process.env.QA_HANDOFF_EVIDENCE
const workspace = process.env.QA_HANDOFF_WORKSPACE
if (process.platform !== 'linux' || !root || !evidence || !workspace) throw new Error('Disposable Linux fixture configuration required')
const servicePath = resolve(root, 'packages/shared/src/agent/backend/native/service.ts')
const actual = { ...await import(servicePath) }
let submitted = false
mock.module(servicePath, () => ({
  ...actual,
  // The synthetic service has no provider process. This is not a Bubblewrap test.
  supportsRemoteAntigravityLogin: () => true,
  nativeSetupRuntime: () => ({ kind: 'external', canInstall: false, canUpdate: false }),
  async nativeSetup(provider: string, action: string, owner: string, options?: { remoteAntigravity?: boolean; authorizationCode?: string }) {
    if (provider !== 'antigravity') return { state: 'unsupported' }
    if (owner === 'connection-list') return { state: 'signed-out' }
    let ownerWorkspace = ''
    try { ownerWorkspace = JSON.parse(owner)[1] } catch { throw new Error('Invalid fixture owner') }
    if (ownerWorkspace !== workspace || options?.remoteAntigravity !== true) throw new Error('Fixture request outside authorized remote workspace')
    appendFileSync(evidence, JSON.stringify({ action, workspaceMatches: true }) + '\n')
    if (action === 'submitLoginCode') {
      if (submitted || options.authorizationCode !== 'synthetic-handoff-code') throw new Error('Unexpected fixture submission')
      submitted = true
    }
    if (submitted) return { state: 'connected', models: [{ id: 'fixture-model', name: 'Fixture Model' }] }
    if (action === 'login' || action === 'poll') return {
      state: 'pending', remoteLogin: 'authorization-code', awaitingCode: true,
      url: 'https://accounts.google.com/o/oauth2/auth?client_id=fixture&response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&code_challenge_method=S256&code_challenge=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&state=fixture-state-12345',
    }
    return { state: 'signed-out', remoteLogin: 'authorization-code' }
  },
}))

test('serve disposable product server with synthetic native provider', async () => {
  await import(resolve(root, 'packages/server/src/index.ts'))
  while (!existsSync(evidence + '.stop')) await Bun.sleep(100)
}, 600_000)
