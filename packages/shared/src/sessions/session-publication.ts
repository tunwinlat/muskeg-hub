import { closeSync, openSync, readdirSync, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';

const CLAIM = /^\.session-publish-([1-9]\d*)-[a-f0-9]{24}$/;

export function mayBeLive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/**
 * Announce before checking for another active publisher. Two simultaneous contenders may both
 * yield, but neither can acquire while the other holds a claim. Each claim has its own name, so
 * cleanup of a dead owner's claim cannot unlink a successor's claim. This coordinates instances
 * on the same filesystem and in the same PID namespace.
 */
export function tryClaimSessionPublication(sessionDir: string): (() => void) | undefined {
  const name = `.session-publish-${process.pid}-${randomBytes(12).toString('hex')}`;
  const path = join(sessionDir, name);
  closeSync(openSync(path, 'wx', 0o600));
  const release = () => {
    try { unlinkSync(path); } catch { /* already removed or directory unavailable */ }
  };
  try {
    let busy = false;
    for (const candidate of readdirSync(sessionDir)) {
      if (candidate === name) continue;
      const match = CLAIM.exec(candidate);
      if (!match) continue;
      if (mayBeLive(Number(match[1]))) busy = true;
      else {
        try { unlinkSync(join(sessionDir, candidate)); } catch { /* another contender cleaned it up */ }
      }
    }
    if (!busy) return release;
  } catch (error) {
    release();
    throw error;
  }
  release();
}

export class SessionPublicationBusy extends Error {
  readonly code = 'EBUSY';

  constructor(message = 'Another process is publishing this session') {
    super(message);
  }
}

/** Tests only: allows a second publication to win before the async writer claims the folder. */
export const sessionPublicationTestHooks: { beforeClaim?: (target: string) => void; beforeSyncClaim?: (target: string) => void } = {};

export async function publishSessionFile(target: string, publish: () => Promise<void>): Promise<void> {
  const dir = dirname(target);
  sessionPublicationTestHooks.beforeClaim?.(target);
  for (let attempt = 0; attempt < 10; attempt++) {
    const release = tryClaimSessionPublication(dir);
    if (release) {
      try { await publish(); }
      finally { release(); }
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 10 + Math.random() * 30));
  }
  throw new SessionPublicationBusy();
}

export function publishSessionFileSync(target: string, publish: () => void): void {
  sessionPublicationTestHooks.beforeSyncClaim?.(target);
  const release = tryClaimSessionPublication(dirname(target));
  // Waiting synchronously could deadlock a publication already active in this process.
  if (!release) throw new SessionPublicationBusy();
  try { publish(); }
  finally { release(); }
}
