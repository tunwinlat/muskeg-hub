import './shell-env'
import { writeSync } from 'node:fs'
import { CONFIG_DIR } from '@craft-agent/shared/config/paths'
import { assertUnconfiguredDelegationRecovery } from '@craft-agent/server-core/delegation-recovery-profile'

try {
  assertUnconfiguredDelegationRecovery(CONFIG_DIR)
} catch (error) {
  try {
    const message = error instanceof Error ? error.message : String(error)
    writeSync(2, `${message}\n`)
  } finally {
    process.exit(1)
  }
}
