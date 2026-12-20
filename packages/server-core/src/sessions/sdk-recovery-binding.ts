import { realpath } from 'node:fs/promises';
import type { SdkRecoveryDiscovery } from '@craft-agent/shared/sessions';

type Candidate = Extract<SdkRecoveryDiscovery, { outcome: 'candidate' }>;
type Ownership = { sdkSessionId: string; sdkCwd: string; isPrivate: boolean };

/** A public ownership record fills omitted privacy flags only after an exact binding match. */
export async function bindRecoveryCandidate(candidate: Candidate, ownership: Ownership): Promise<Candidate | null> {
  try {
    if (candidate.sdkSessionId !== ownership.sdkSessionId || await realpath(candidate.sdkCwd) !== ownership.sdkCwd) return null;
    return { ...candidate, sdkCwd: ownership.sdkCwd, isPrivate: candidate.privacyEvidence === 'private-or-conflicting' || ownership.isPrivate };
  } catch { return null; }
}
