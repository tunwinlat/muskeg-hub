import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { DELEGATION_RECOVERY_DIRECTORY, DELEGATION_RECOVERY_FENCE } from '@craft-agent/shared/config/paths'

function existsEvenIfDangling(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return false
  }
}

/** Fail before normal bootstrap can operate on an operator or interrupted prototype profile. */
export function assertUnconfiguredDelegationRecovery(profile: string): void {
  if (existsEvenIfDangling(join(profile, DELEGATION_RECOVERY_FENCE))
    || existsEvenIfDangling(join(profile, DELEGATION_RECOVERY_DIRECTORY))) {
    throw new Error('Protected delegation recovery profile requires an operator. Legacy startup is unavailable.')
  }
}

/** Existing prototype fixtures can open version 1, but never an operator-fenced profile. */
export function assertPrototypeDelegationRecovery(profile: string): void {
  if (existsEvenIfDangling(join(profile, DELEGATION_RECOVERY_FENCE))) {
    throw new Error('Protected delegation recovery requires an exclusive operator lease')
  }
}
