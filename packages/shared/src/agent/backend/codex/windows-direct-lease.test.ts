import { expect, test } from 'bun:test';
import { tryAcquireWindowsDirectCodexLease } from './windows-direct-lease.ts';
import { runWindowsDirectCodex } from './windows-direct-turn.ts';

test('account ownership excludes direct turns and release is idempotent', async () => {
  const account = tryAcquireWindowsDirectCodexLease();
  expect(account).toBeDefined();
  try {
    await expect(runWindowsDirectCodex({} as never)).rejects.toThrow('account or another direct turn');
    expect(tryAcquireWindowsDirectCodexLease()).toBeUndefined();
  } finally { account?.(); }
  const turn = tryAcquireWindowsDirectCodexLease();
  expect(turn).toBeDefined();
  account?.(); // A stale owner cannot release the next owner's lease.
  expect(tryAcquireWindowsDirectCodexLease()).toBeUndefined();
  turn?.();
  const next = tryAcquireWindowsDirectCodexLease();
  expect(next).toBeDefined();
  next?.();
});
