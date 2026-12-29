import { isAbsolute, resolve } from 'node:path'
import { realpathSync } from 'node:fs'
import { assertUnconfiguredDelegationRecovery } from './delegation-recovery-profile.ts'
import { openOperatorDelegationRecovery, provisionOperatorDelegationRecovery } from './delegation-recovery-store.bun.ts'
import { emptyCompositeRecoveryState, parseCompositeRecoveryState } from './delegation-recovery-coordinator.ts'

const [command, profile, ...extra] = process.argv.slice(2)
if (!profile || !isAbsolute(profile) || resolve(profile) !== profile || extra.length
  || !['provision', 'verify', 'check-legacy'].includes(command ?? '')) {
  console.error('Usage: bun delegation-recovery-operator-cli.bun.ts {provision|verify|check-legacy} /absolute/profile')
  process.exit(2)
}

try {
  if (command === 'check-legacy') {
    if (realpathSync(profile) !== profile) throw new Error('Legacy rollback check requires a canonical profile')
    assertUnconfiguredDelegationRecovery(profile)
    console.log('Unconfigured delegation recovery profile')
  } else if (command === 'provision') {
    provisionOperatorDelegationRecovery(profile, emptyCompositeRecoveryState(), parseCompositeRecoveryState)
    console.log('Provisioned operator recovery authority')
  } else {
    const opened = openOperatorDelegationRecovery(profile, emptyCompositeRecoveryState(), parseCompositeRecoveryState)
    try {
      opened.store.read()
    } finally {
      opened.close()
    }
    console.log('Verified operator recovery authority')
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Operator recovery refused')
  process.exitCode = 1
}
