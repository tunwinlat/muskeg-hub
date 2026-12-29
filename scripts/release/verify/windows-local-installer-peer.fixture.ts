import { createConnection } from 'node:net'
import { createInterface } from 'node:readline'
import type { InstallerRequest } from '../../../apps/electron/src/main/renderer-transport/windows-installer-client.ts'

const [pipe, mode] = process.argv.slice(2)
if (!pipe?.startsWith('\\\\.\\pipe\\muskeg-installer-proof-')) throw new Error('Invalid fixture pipe')
const connection = createConnection(pipe)
let active: InstallerRequest | undefined
for await (const line of createInterface({ input: connection })) {
  const request = JSON.parse(line) as InstallerRequest
  const { protocol, operation, host, workspace, attachment, provider, intent } = request
  if (protocol !== 1) break
  let phase: string | undefined
  if (intent === 'install' || intent === 'update') {
    if (!operation || active) break
    active = request
    if (mode === 'stalled') continue
    phase = 'checking'
  } else if (intent === 'cancelOperation' || intent === 'operationStatus') {
    if (!active || operation !== active.operation || provider !== active.provider ||
        workspace !== active.workspace || host !== active.host || attachment !== active.attachment) break
    if (mode === 'restart') { connection.destroy(); break }
    phase = intent === 'cancelOperation' ? 'cancelled' : 'checking'
  } else if (intent !== 'status' || operation !== null) break
  connection.write(JSON.stringify({
    protocol, operation, host, workspace: mode === 'foreign-workspace' ? 'foreign' : workspace,
    attachment, provider, request: request.request, kind: 'missing', availableVersion: 'fixture-1',
    canInstall: !active || phase === 'cancelled', phase,
  }) + '\n')
}
connection.end()
