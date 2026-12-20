import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renameSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import {
  atomicWriteFile,
  atomicWriteFileSyncDurable,
  beginAtomicWrite,
  isAtomicWriteInFlight,
  replaceFile,
  replaceFileSync,
  setAtomicReplaceOpsForTests,
} from '../atomic-replace.ts';
import { atomicWriteFileSync } from '../files.ts';

// Issue #185: replacing a file must never delete the old one first, so a kill at any point
// leaves the previous contents (or the new ones), never neither.

function errno(code: string): NodeJS.ErrnoException {
  const error = new Error(`${code}: simulated`) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

describe('atomic replace', () => {
  let dir: string;
  let target: string;
  let restore: (() => void) | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'atomic-replace-'));
    target = join(dir, 'data.txt');
    writeFileSync(target, 'old contents');
  });
  afterEach(() => {
    restore?.();
    restore = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  it('replaces the target with the new contents', async () => {
    await atomicWriteFile(target, 'new contents');
    expect(readFileSync(target, 'utf-8')).toBe('new contents');
    expect(existsSync(`${target}.tmp`)).toBe(false);
  });

  it('sync variant replaces the target too', () => {
    atomicWriteFileSyncDurable(target, 'new contents');
    expect(readFileSync(target, 'utf-8')).toBe('new contents');
    expect(existsSync(`${target}.tmp`)).toBe(false);
  });

  it('atomicWriteFileSync (shared writer) replaces the target and leaves no temp file', () => {
    atomicWriteFileSync(target, 'via shared writer');
    expect(readFileSync(target, 'utf-8')).toBe('via shared writer');
    expect(readdirSync(dir)).toEqual(['data.txt']);
  });

  describe('a crash after the temp write (the rename throws)', () => {
    it('async: the target keeps its previous contents; the new data waits in the temp file', async () => {
      restore = setAtomicReplaceOpsForTests({ rename: async () => { throw errno('EIO'); } });
      await expect(atomicWriteFile(target, 'new contents')).rejects.toThrow('EIO');
      expect(readFileSync(target, 'utf-8')).toBe('old contents');
      const leftovers = readdirSync(dir).filter(name => name.endsWith('.tmp'));
      expect(leftovers).toHaveLength(1);
      expect(readFileSync(join(dir, leftovers[0]!), 'utf-8')).toBe('new contents');
    });

    it('sync: the target keeps its previous contents', () => {
      restore = setAtomicReplaceOpsForTests({ renameSync: () => { throw errno('EIO'); } });
      expect(() => atomicWriteFileSyncDurable(target, 'new contents')).toThrow('EIO');
      expect(readFileSync(target, 'utf-8')).toBe('old contents');
    });

    it('atomicWriteFileSync cleans its unique temp file up and keeps the old contents', () => {
      restore = setAtomicReplaceOpsForTests({ renameSync: () => { throw errno('EIO'); } });
      expect(() => atomicWriteFileSync(target, 'new contents')).toThrow('EIO');
      expect(readFileSync(target, 'utf-8')).toBe('old contents');
      expect(readdirSync(dir)).toEqual(['data.txt']);
    });

    it('the target is never missing while the rename runs', async () => {
      let existedAtRename: boolean | undefined;
      restore = setAtomicReplaceOpsForTests({
        rename: async (from, to) => { existedAtRename = existsSync(to); await rename(from, to); },
      });
      await atomicWriteFile(target, 'new contents');
      expect(existedAtRename).toBe(true);
    });
  });

  describe('Windows rename refusals', () => {
    it('retries EPERM twice, then replaces the file; the target is never deleted', async () => {
      let calls = 0;
      const targetPresent: boolean[] = [];
      restore = setAtomicReplaceOpsForTests({
        rename: async (from, to) => {
          calls++;
          targetPresent.push(existsSync(to));
          if (calls <= 2) throw errno('EPERM');
          await rename(from, to);
        },
      });
      writeFileSync(`${target}.tmp`, 'new contents');
      await replaceFile(`${target}.tmp`, target, { platform: 'win32', retryDelaysMs: [1, 1, 1] });
      expect(calls).toBe(3);
      expect(targetPresent).toEqual([true, true, true]);
      expect(readFileSync(target, 'utf-8')).toBe('new contents');
    });

    it('sync: retries EBUSY then EACCES, then replaces the file', () => {
      const codes = ['EBUSY', 'EACCES'];
      let calls = 0;
      restore = setAtomicReplaceOpsForTests({
        renameSync: (from, to) => {
          calls++;
          const code = codes.shift();
          if (code) throw errno(code);
          renameSync(from, to);
        },
      });
      writeFileSync(`${target}.tmp`, 'new contents');
      replaceFileSync(`${target}.tmp`, target, { platform: 'win32', retryDelaysMs: [1, 1, 1] });
      expect(calls).toBe(3);
      expect(readFileSync(target, 'utf-8')).toBe('new contents');
    });

    it('gives up after the bounded retries and leaves the target as it was', async () => {
      let calls = 0;
      restore = setAtomicReplaceOpsForTests({ rename: async () => { calls++; throw errno('EPERM'); } });
      writeFileSync(`${target}.tmp`, 'new contents');
      await expect(replaceFile(`${target}.tmp`, target, { platform: 'win32', retryDelaysMs: [1, 1] })).rejects.toThrow('EPERM');
      expect(calls).toBe(3); // first try + 2 retries
      expect(readFileSync(target, 'utf-8')).toBe('old contents');
    });

    it('does not retry other errors, nor EPERM on other platforms', async () => {
      let calls = 0;
      writeFileSync(`${target}.tmp`, 'new contents');
      restore = setAtomicReplaceOpsForTests({ rename: async () => { calls++; throw errno('EPERM'); } });
      await expect(replaceFile(`${target}.tmp`, target, { platform: 'linux', retryDelaysMs: [1, 1] })).rejects.toThrow('EPERM');
      expect(calls).toBe(1);

      calls = 0;
      restore();
      restore = setAtomicReplaceOpsForTests({ rename: async () => { calls++; throw errno('ENOSPC'); } });
      await expect(replaceFile(`${target}.tmp`, target, { platform: 'win32', retryDelaysMs: [1, 1] })).rejects.toThrow('ENOSPC');
      expect(calls).toBe(1);
    });
  });

  describe('in-flight registry', () => {
    it('marks a target while a write to it runs, and counts overlapping writers', async () => {
      expect(isAtomicWriteInFlight(target)).toBe(false);
      let seen: boolean | undefined;
      restore = setAtomicReplaceOpsForTests({
        rename: async (from, to) => { seen = isAtomicWriteInFlight(to); await rename(from, to); },
      });
      await atomicWriteFile(target, 'x');
      expect(seen).toBe(true);
      expect(isAtomicWriteInFlight(target)).toBe(false);

      const endA = beginAtomicWrite(target);
      const endB = beginAtomicWrite(target);
      endA();
      endA(); // idempotent
      expect(isAtomicWriteInFlight(target)).toBe(true);
      endB();
      expect(isAtomicWriteInFlight(target)).toBe(false);
    });

    it('clears the mark when the write fails', async () => {
      restore = setAtomicReplaceOpsForTests({ rename: async () => { throw errno('EIO'); } });
      await expect(atomicWriteFile(target, 'x')).rejects.toThrow('EIO');
      expect(isAtomicWriteInFlight(target)).toBe(false);
    });
  });

  it('writes into a directory that exists only (no stray files) and creates no directories', async () => {
    const missing = join(dir, 'nope', 'file.txt');
    await expect(atomicWriteFile(missing, 'x')).rejects.toThrow();
    expect(existsSync(join(dir, 'nope'))).toBe(false);
    mkdirSync(join(dir, 'nope'));
    await atomicWriteFile(missing, 'x');
    expect(readFileSync(missing, 'utf-8')).toBe('x');
  });

  describe('permissions (umask 022 would otherwise widen a 0600 file to 0644)', () => {
    const posix = process.platform === 'win32' ? it.skip : it;
    let previousUmask: number;
    beforeEach(() => { previousUmask = process.umask(0o022); });
    afterEach(() => { process.umask(previousUmask); });

    const modeOf = (path: string) => statSync(path).mode & 0o777;

    posix('a 0600 target stays 0600 (async, sync and the shared writer)', async () => {
      chmodSync(target, 0o600);
      await atomicWriteFile(target, 'one');
      expect(modeOf(target)).toBe(0o600);
      atomicWriteFileSyncDurable(target, 'two');
      expect(modeOf(target)).toBe(0o600);
      atomicWriteFileSync(target, 'three');
      expect(modeOf(target)).toBe(0o600);
      expect(readFileSync(target, 'utf-8')).toBe('three');
    });

    posix('other modes are kept too, also a 0644 file and a read-only-for-group one', async () => {
      chmodSync(target, 0o640);
      await atomicWriteFile(target, 'one');
      expect(modeOf(target)).toBe(0o640);
      chmodSync(target, 0o644);
      atomicWriteFileSync(target, 'two');
      expect(modeOf(target)).toBe(0o644);
    });

    posix('replaceFile gives the temp file the target mode (header patches use it)', async () => {
      chmodSync(target, 0o600);
      writeFileSync(`${target}.tmp`, 'new');
      chmodSync(`${target}.tmp`, 0o644);
      await replaceFile(`${target}.tmp`, target);
      expect(modeOf(target)).toBe(0o600);
    });

    posix('a new file gets options.mode, and the default mode without one', async () => {
      const a = join(dir, 'new-a.json');
      atomicWriteFileSync(a, '{}', { mode: 0o600 });
      expect(modeOf(a)).toBe(0o600);
      const b = join(dir, 'new-b.json');
      await atomicWriteFile(b, '{}', { mode: 0o600 });
      expect(modeOf(b)).toBe(0o600);
      const c = join(dir, 'new-c.json');
      atomicWriteFileSync(c, '{}');
      expect(modeOf(c)).toBe(0o644); // unchanged behavior: 0666 & ~umask
    });

    posix('options.mode does not override the mode of an existing target', () => {
      chmodSync(target, 0o644);
      atomicWriteFileSync(target, 'x', { mode: 0o600 });
      expect(modeOf(target)).toBe(0o644);
    });
  });

  describe('symlinked targets are replaced, never written through', () => {
    const posix = process.platform === 'win32' ? it.skip : it;
    let previousUmask: number;
    beforeEach(() => { previousUmask = process.umask(0o022); });
    afterEach(() => { process.umask(previousUmask); });

    posix('atomicWriteFileSync on a symlink leaves the link target byte-identical and replaces the link', () => {
      const outsideDir = join(dir, 'outside');
      mkdirSync(outsideDir);
      const outside = join(outsideDir, 'victim.json');
      writeFileSync(outside, 'victim bytes', { mode: 0o600 });
      const link = join(dir, 'STATE.md');
      symlinkSync(outside, link);

      atomicWriteFileSync(link, 'agent text');

      expect(readFileSync(outside, 'utf-8')).toBe('victim bytes');
      expect(statSync(outside).mode & 0o777).toBe(0o600);
      expect(lstatSync(link).isSymbolicLink()).toBe(false);
      expect(readFileSync(link, 'utf-8')).toBe('agent text');
      expect(readdirSync(outsideDir)).toEqual(['victim.json']); // nothing written beside it either
    });

    posix('a dangling link creates nothing behind it', () => {
      const behind = join(dir, 'created-behind.txt');
      const link = join(dir, 'dangling.txt');
      symlinkSync(behind, link);

      atomicWriteFileSync(link, 'data');

      expect(existsSync(behind)).toBe(false);
      expect(lstatSync(link).isSymbolicLink()).toBe(false);
      expect(readFileSync(link, 'utf-8')).toBe('data');
    });

    posix('the replaced link gets the new-file mode, not the mode of what it pointed to', async () => {
      const outside = join(dir, 'outside.txt');
      writeFileSync(outside, 'x');
      chmodSync(outside, 0o644);
      const link = join(dir, 'config.json');
      symlinkSync(outside, link);

      atomicWriteFileSync(link, '{}', { mode: 0o600 });
      expect(statSync(link).mode & 0o777).toBe(0o600);

      rmSync(link);
      symlinkSync(outside, link);
      await atomicWriteFile(link, '{}', { mode: 0o600 });
      expect(lstatSync(link).isSymbolicLink()).toBe(false);
      expect(statSync(link).mode & 0o777).toBe(0o600);
      expect(readFileSync(outside, 'utf-8')).toBe('x');
    });

    posix('the session writers behave the same (default temp name)', async () => {
      const outside = join(dir, 'session-outside.jsonl');
      writeFileSync(outside, 'untouched');
      const link = join(dir, 'link.txt');
      symlinkSync(outside, link);
      await atomicWriteFile(link, 'new');
      expect(lstatSync(link).isSymbolicLink()).toBe(false);
      expect(readFileSync(link, 'utf-8')).toBe('new');
      expect(readFileSync(outside, 'utf-8')).toBe('untouched');
    });
  });

  describe('a directory fsync that fails after the rename', () => {
    const failing = () => setAtomicReplaceOpsForTests({
      syncDirectory: async () => { throw errno('EIO'); },
      syncDirectorySync: () => { throw errno('EIO'); },
    });

    it('async: the write counts as done (the data is committed) and a warning is logged', async () => {
      const warn = spyOn(console, 'warn').mockImplementation(() => {});
      restore = failing();
      try {
        await atomicWriteFile(target, 'new contents');
        expect(readFileSync(target, 'utf-8')).toBe('new contents');
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0]![0])).toContain('syncing its directory');
      } finally {
        warn.mockRestore();
      }
    });

    it('sync: the same', () => {
      const warn = spyOn(console, 'warn').mockImplementation(() => {});
      restore = failing();
      try {
        atomicWriteFileSyncDurable(target, 'new contents');
        atomicWriteFileSync(target, 'newer');
        expect(readFileSync(target, 'utf-8')).toBe('newer');
        expect(warn).toHaveBeenCalledTimes(2);
      } finally {
        warn.mockRestore();
      }
    });

    it('a failed rename still throws (only the directory sync is forgiven)', async () => {
      restore = setAtomicReplaceOpsForTests({
        rename: async () => { throw errno('EIO'); },
        syncDirectory: async () => { throw errno('EIO'); },
      });
      await expect(atomicWriteFile(target, 'x')).rejects.toThrow('EIO');
      expect(readFileSync(target, 'utf-8')).toBe('old contents');
    });
  });
});
