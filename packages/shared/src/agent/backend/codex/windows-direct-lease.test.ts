import { expect, test } from 'bun:test';
import { borrowWindowsDirectCodexAccountOperation, endWindowsDirectCodexAccountOperation, isWindowsDirectCodexAccountBusy, tryAcquireWindowsDirectCodexLease, tryBeginWindowsDirectCodexAccountOperation } from './windows-direct-lease.ts';
import { runWindowsDirectCodex } from './windows-direct-turn.ts';
import { listNativeCodexModels } from './session-client.ts';

test('account ownership excludes direct turns and release is idempotent', async () => {
  const account = tryAcquireWindowsDirectCodexLease();
  expect(account).toBeDefined();
  expect(isWindowsDirectCodexAccountBusy()).toBe(false);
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

test('Windows model discovery refuses a busy lease or forged operation before spawn', async () => {
  const platform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  const release = tryAcquireWindowsDirectCodexLease()!;
  try {
    const runtime = { operation: 'account' } as never;
    await expect(listNativeCodexModels({} as never, runtime)).rejects.toThrow('active');
    await expect(listNativeCodexModels({} as never)).rejects.toThrow('active');
    await expect(listNativeCodexModels({} as never, runtime, {} as never)).rejects.toThrow('Invalid');
  } finally {
    release();
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  }
});

test('account operation rejects forged or expired borrows and retains ownership through unconfirmed exit', async () => {
  expect(() => borrowWindowsDirectCodexAccountOperation({} as never)).toThrow();
  const operation = tryBeginWindowsDirectCodexAccountOperation()!;
  expect(isWindowsDirectCodexAccountBusy()).toBe(true);
  const borrow = borrowWindowsDirectCodexAccountOperation(operation);
  const exited = Promise.withResolvers<void>();
  borrow.retainUntilExit(exited.promise);
  endWindowsDirectCodexAccountOperation(operation);
  expect(() => borrowWindowsDirectCodexAccountOperation(operation)).toThrow();
  borrow.end();
  expect(isWindowsDirectCodexAccountBusy()).toBe(true);
  expect(tryAcquireWindowsDirectCodexLease()).toBeUndefined();
  exited.resolve();
  await Promise.resolve();
  expect(isWindowsDirectCodexAccountBusy()).toBe(false);
  const next = tryAcquireWindowsDirectCodexLease();
  expect(next).toBeDefined();
  next?.();
});
