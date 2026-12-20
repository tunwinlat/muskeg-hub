import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { chmodSync, lstatSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../../../utils/files.ts';
import {
  enableProtectedIdentityHistory, isKnownProtectedIdentity, noteProtectedIdentity, PROTECTED_IDENTITY_DIRECTORY, recordReplacedProtectedFile, resetProtectedIdentitiesForTests,
} from '../../../utils/protected-identities.ts';
import { PROTECTED_HARDLINK_DENIED, withVerifiedReadFile } from '../verified-read.ts';

// Failure-path tests for issues #153 (swap after the check), #154 (hardlinks) and the non-Linux
// directory-metadata verification. Fixtures are built in a temp dir; nothing is real user data.

describe('withVerifiedReadFile', () => {
  let root: string;
  let config: string;
  let project: string;
  let ordinary: string;
  let previousConfig: string | undefined;

  beforeEach(() => {
    resetProtectedIdentitiesForTests();
    root = realpathSync(mkdtempSync(join(tmpdir(), 'verified-read-shared-')));
    config = join(root, 'instance');
    project = join(root, 'project');
    ordinary = join(project, 'notes.txt');
    mkdirSync(join(config, 'codex'), { recursive: true });
    mkdirSync(project);
    writeFileSync(join(config, 'config.json'), '{"fixture":"private-config"}', { mode: 0o600 });
    writeFileSync(join(config, 'credentials.enc'), 'fixture-credentials', { mode: 0o600 });
    writeFileSync(join(config, 'codex', 'auth.json'), '{"fixture":"private-auth"}', { mode: 0o600 });
    writeFileSync(ordinary, 'public notes');
    writeFileSync(join(project, 'config.json'), '{"fixture":"public"}'); // same name as the secret, other folder
    previousConfig = process.env.CRAFT_CONFIG_DIR;
    process.env.CRAFT_CONFIG_DIR = config;
  });

  afterEach(() => {
    if (previousConfig === undefined) delete process.env.CRAFT_CONFIG_DIR;
    else process.env.CRAFT_CONFIG_DIR = previousConfig;
    resetProtectedIdentitiesForTests();
    rmSync(root, { recursive: true, force: true });
  });

  const text = ({ handle }: { handle: { readFile(encoding: 'utf-8'): Promise<string> } }) => handle.readFile('utf-8');

  describe('hardlinks (#154)', () => {
    it('refuses links to nested protected files', async () => {
      const nested = join(config, 'codex', 'nested', 'deeper');
      mkdirSync(nested, { recursive: true });
      writeFileSync(join(nested, 'secret'), 'fixture');
      const alias = join(project, 'nested-alias');
      linkSync(join(nested, 'secret'), alias);
      await expect(withVerifiedReadFile(alias, text)).rejects.toThrow(PROTECTED_HARDLINK_DENIED);
    });

    it('does not walk a nested symlink into a readable directory', async () => {
      symlinkSync(project, join(config, 'codex', 'external'), 'junction');
      const alias = join(project, 'ordinary-alias');
      linkSync(ordinary, alias);
      await expect(withVerifiedReadFile(alias, text)).resolves.toBe('public notes');
    });

    it('checks known config and systemd credential names before a capped walk and warns once', async () => {
      for (let i = 0; i < 4100; i++) writeFileSync(join(config, `aaa-item-${i}`), 'fixture');
      const alias = join(project, 'known-alias');
      linkSync(join(config, 'credentials.enc'), alias);
      const credentialDir = join(root, 'systemd');
      mkdirSync(credentialDir);
      const credential = join(credentialDir, 'CRAFT_WEBUI_SESSION_SECRET');
      writeFileSync(credential, 'synthetic credential');
      const priorCredentialDir = process.env.CREDENTIALS_DIRECTORY;
      process.env.CREDENTIALS_DIRECTORY = credentialDir;
      const credentialAlias = join(project, 'credential-alias');
      linkSync(credential, credentialAlias);
      const warn = spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await expect(withVerifiedReadFile(alias, text)).rejects.toThrow(PROTECTED_HARDLINK_DENIED);
        expect(warn).toHaveBeenCalled();
        expect(String(warn.mock.calls[0]?.[0])).not.toContain(root);
        await expect(withVerifiedReadFile(credentialAlias, text)).rejects.toThrow(PROTECTED_HARDLINK_DENIED);
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
        if (priorCredentialDir === undefined) delete process.env.CREDENTIALS_DIRECTORY;
        else process.env.CREDENTIALS_DIRECTORY = priorCredentialDir;
      }
    // Creating and scanning thousands of files is slower on hosted Windows runners.
    }, process.platform === 'win32' ? 90_000 : undefined);
    it('retains a singly linked identity across fresh processes', async () => {
      const alias = join(project, 'old-fixture');
      const original = join(config, 'config.json');
      // Separate true birth time from ctime on filesystems that expose both.
      await Bun.sleep(25);
      chmodSync(original, 0o600);
      const before = lstatSync(original, { bigint: true });
      expect(before.nlink).toBe(1n);
      const probe = (path?: string) => spawnSync(process.execPath, [
        'run', join(import.meta.dir, 'fixtures', 'protected-identity-probe.ts'), ...(path ? [path] : []),
      ], { env: { ...process.env, HOME: root, USERPROFILE: root, CRAFT_CONFIG_DIR: config }, encoding: 'utf8' });
      const primed = probe();
      expect(primed.stderr).toBe('');
      expect(primed.status).toBe(0);
      if (before.birthtimeNs !== 0n && before.birthtimeNs !== before.ctimeNs) {
        const identityDir = join(config, PROTECTED_IDENTITY_DIRECTORY, `${before.dev}_${before.ino}`);
        expect(lstatSync(join(identityDir, String(before.birthtimeNs))).size).toBe(0);
      }
      linkSync(original, alias);
      const next = join(config, 'replacement');
      writeFileSync(next, 'synthetic replacement');
      renameSync(next, original);
      const after = lstatSync(alias, { bigint: true });
      if (after.birthtimeNs !== 0n && after.birthtimeNs !== after.ctimeNs
        && before.birthtimeNs !== 0n && before.birthtimeNs !== before.ctimeNs) {
        expect(after.birthtimeNs).toBe(before.birthtimeNs);
      }
      const restarted = probe(alias);
      expect(restarted.stderr).toBe('');
      expect(restarted.status).toBe(0);
      expect(restarted.stdout.trim()).toBe(PROTECTED_HARDLINK_DENIED);
    });

    it('rejects a symlink in place of the history directory', () => {
      symlinkSync(project, join(config, PROTECTED_IDENTITY_DIRECTORY), 'junction');
      expect(enableProtectedIdentityHistory).toThrow();
    });

    it.each([
      ['config.json', ['config.json']],
      ['credentials.enc', ['credentials.enc']],
      ['a file inside a protected folder (the Codex profile)', ['codex', 'auth.json']],
    ])('refuses a hardlink to %s', async (_label, parts) => {
      const alias = join(project, 'alias.txt');
      linkSync(join(config, ...parts), alias);
      let consumed = false;
      await expect(withVerifiedReadFile(alias, () => { consumed = true; })).rejects.toThrow(PROTECTED_HARDLINK_DENIED);
      expect(consumed).toBe(false);
    });

    it('says what is wrong: the error names a protected hard link, not a generic sensitive-file refusal', async () => {
      const alias = join(project, 'alias.txt');
      linkSync(join(config, 'config.json'), alias);
      await expect(withVerifiedReadFile(alias, text)).rejects.toThrow('hard link to a protected file');
    });

    it('allows an ordinary file that has several links, like a package-manager hardlink', async () => {
      const store = join(root, 'store');
      const modules = join(project, 'node_modules', 'pkg');
      mkdirSync(store);
      mkdirSync(modules, { recursive: true });
      writeFileSync(join(store, 'package.json'), '{"name":"pkg"}');
      for (let i = 0; i < 5; i++) linkSync(join(store, 'package.json'), join(modules, `package-${i}.json`));
      linkSync(join(store, 'package.json'), join(modules, 'package.json'));
      await expect(withVerifiedReadFile(join(modules, 'package.json'), text)).resolves.toBe('{"name":"pkg"}');
      await expect(withVerifiedReadFile(join(store, 'package.json'), text)).resolves.toBe('{"name":"pkg"}');
    });

    it('allows an ordinary single-link file, and a link to one', async () => {
      await expect(withVerifiedReadFile(ordinary, text)).resolves.toBe('public notes');
      const copy = join(project, 'notes-link.txt');
      linkSync(ordinary, copy);
      await expect(withVerifiedReadFile(copy, text)).resolves.toBe('public notes');
    });

    it('refuses a link that outlives the original when a verified read has seen it', async () => {
      const alias = join(project, 'alias.txt');
      linkSync(join(config, 'config.json'), alias);
      // Any verified read sees the protected file with two links and remembers its inode
      await expect(withVerifiedReadFile(ordinary, text)).resolves.toBe('public notes');
      // The original is replaced by rename: the path names a new inode, the link keeps the old secret
      writeFileSync(join(config, 'config.json.next'), '{"fixture":"rotated"}');
      renameSync(join(config, 'config.json.next'), join(config, 'config.json'));
      await expect(withVerifiedReadFile(alias, text)).rejects.toThrow(PROTECTED_HARDLINK_DENIED);
    });

    it('refuses a link that outlives the original when the writer replaced it through the atomic writer', async () => {
      const alias = join(project, 'alias.txt');
      linkSync(join(config, 'config.json'), alias);
      // No read happens between the link and the replacement: the writer records the old inode
      atomicWriteFileSync(join(config, 'config.json'), '{"fixture":"rotated"}', { mode: 0o600 });
      await expect(withVerifiedReadFile(alias, text)).rejects.toThrow(PROTECTED_HARDLINK_DENIED);
    });

    it('records the new generation at a resolved credential path outside the config dir', () => {
      enableProtectedIdentityHistory();
      const target = join(config, 'credentials.enc');
      const actualPath = join(root, 'credential-store');
      writeFileSync(actualPath, 'new synthetic credentials');
      renameSync(target, join(config, 'old-credential-fixture'));
      symlinkSync(actualPath, target, 'file');
      recordReplacedProtectedFile(target, { actualPath, afterReplace: true });
      resetProtectedIdentitiesForTests();
      enableProtectedIdentityHistory();
      expect(isKnownProtectedIdentity(lstatSync(actualPath, { bigint: true }))).toBe(true);
    });

    it('does not record the old inode of a protected file nothing else links to', async () => {
      atomicWriteFileSync(join(config, 'config.json'), '{"fixture":"rotated-1"}', { mode: 0o600 });
      atomicWriteFileSync(join(config, 'config.json'), '{"fixture":"rotated-2"}', { mode: 0o600 });
      // An unrelated file is never refused because an inode number was reused
      await expect(withVerifiedReadFile(ordinary, text)).resolves.toBe('public notes');
    });

    it('known limit: a link made and replaced before this process ever looked is not known', async () => {
      const alias = join(project, 'alias.txt');
      linkSync(join(config, 'config.json'), alias);
      writeFileSync(join(config, 'config.json.next'), '{"fixture":"rotated"}');
      renameSync(join(config, 'config.json.next'), join(config, 'config.json'));
      // Documented in the codex README: nothing marks the old inode, so this read goes through.
      await expect(withVerifiedReadFile(alias, text)).resolves.toBe('{"fixture":"private-config"}');
    });
  });

  describe('protected identity set', () => {
    const stats = (over: Partial<{ dev: bigint; ino: bigint; nlink: bigint; birthtimeNs: bigint; ctimeNs: bigint }>) =>
      ({ dev: 1n, ino: 7n, nlink: 2n, birthtimeNs: 100n, ctimeNs: 200n, ...over }) as never;

    it('conservatively handles mutable ctime substituted for birth time on either side', () => {
      noteProtectedIdentity(stats({ ino: 10n, birthtimeNs: 100n, ctimeNs: 100n }));
      expect(isKnownProtectedIdentity(stats({ ino: 10n, birthtimeNs: 200n, ctimeNs: 200n }))).toBe(true);
      noteProtectedIdentity(stats({ ino: 11n, birthtimeNs: 100n, ctimeNs: 200n }));
      expect(isKnownProtectedIdentity(stats({ ino: 11n, birthtimeNs: 300n, ctimeNs: 300n }))).toBe(true);
    });

    it('only remembers inodes with another name', () => {
      noteProtectedIdentity(stats({ ino: 7n, nlink: 1n }));
      expect(isKnownProtectedIdentity(stats({ ino: 7n }))).toBe(false);
      noteProtectedIdentity(stats({ ino: 8n, nlink: 2n }));
      expect(isKnownProtectedIdentity(stats({ ino: 8n }))).toBe(true);
    });

    it('does not match a recycled inode number with a different birth time', () => {
      noteProtectedIdentity(stats({ ino: 9n, birthtimeNs: 100n }));
      expect(isKnownProtectedIdentity(stats({ ino: 9n, birthtimeNs: 100n }))).toBe(true);
      expect(isKnownProtectedIdentity(stats({ ino: 9n, birthtimeNs: 555n }))).toBe(false);
      expect(isKnownProtectedIdentity(stats({ ino: 9n, dev: 2n, birthtimeNs: 100n }))).toBe(false);
      // A file system without birth times falls back to the inode number
      expect(isKnownProtectedIdentity(stats({ ino: 9n, birthtimeNs: 0n }))).toBe(true);
    });

    it('keeps distinct durable birth values and matches the unavailable value conservatively', () => {
      enableProtectedIdentityHistory();
      noteProtectedIdentity(stats({ nlink: 1n }));
      noteProtectedIdentity(stats({ nlink: 1n, birthtimeNs: 400n }));
      const identityDir = join(config, PROTECTED_IDENTITY_DIRECTORY, '1_7');
      expect(lstatSync(identityDir).isDirectory()).toBe(true);
      expect(lstatSync(join(identityDir, '100')).size).toBe(0);
      expect(lstatSync(join(identityDir, '400')).size).toBe(0);
      resetProtectedIdentitiesForTests();
      enableProtectedIdentityHistory();
      expect(isKnownProtectedIdentity(stats({ birthtimeNs: 100n }))).toBe(true);
      expect(isKnownProtectedIdentity(stats({ birthtimeNs: 400n }))).toBe(true);
      expect(isKnownProtectedIdentity(stats({ birthtimeNs: 555n }))).toBe(false);
      expect(isKnownProtectedIdentity(stats({ birthtimeNs: 0n }))).toBe(true);
    });

    it('never matches an unknown inode number (0)', () => {
      noteProtectedIdentity(stats({ ino: 0n }));
      expect(isKnownProtectedIdentity(stats({ ino: 0n }))).toBe(false);
    });
  });

  const verificationPlatforms: NodeJS.Platform[] = process.platform === 'linux'
    ? [process.platform, 'darwin']
    : [process.platform];

  describe('a path swapped after the check (#153)', () => {
    it.each(verificationPlatforms)('refuses a leaf replaced by a symlink to a protected file (%s verification)', async platform => {
      let consumed = false;
      await expect(withVerifiedReadFile(ordinary, () => { consumed = true; }, {
        platform,
        authorize: async () => {
          renameSync(ordinary, join(project, 'original.txt'));
          symlinkSync(join(config, 'config.json'), ordinary, 'file');
        },
      })).rejects.toThrow('Access denied');
      expect(lstatSync(ordinary).isSymbolicLink()).toBe(true);
      expect(consumed).toBe(false);
    });

    it.each(verificationPlatforms)('refuses a parent folder replaced by a symlink to the config dir (%s verification)', async platform => {
      let consumed = false;
      await expect(withVerifiedReadFile(join(project, 'config.json'), () => { consumed = true; }, {
        platform,
        authorize: async () => {
          renameSync(project, join(root, 'original-project'));
          symlinkSync(config, project, 'junction');
        },
      })).rejects.toThrow('Access denied');
      expect(lstatSync(project).isSymbolicLink()).toBe(true);
      expect(consumed).toBe(false);
    });

    it('reads an ordinary native path with a dot segment and refuses a protected one', async () => {
      await expect(withVerifiedReadFile(`${project}/./notes.txt`, text)).resolves.toBe('public notes');
      await expect(withVerifiedReadFile(`${config}/./config.json`, text)).rejects.toThrow('Access denied');
    });

    it('refuses a file replaced by another file between the check and the open', async () => {
      await expect(withVerifiedReadFile(ordinary, text, {
        authorize: async () => {
          writeFileSync(join(project, 'other.txt'), 'attacker copy');
          renameSync(join(project, 'other.txt'), ordinary);
        },
      })).rejects.toThrow('Access denied');
    });
  });

  describe('directory-metadata verification where /proc/self/fd is unavailable', () => {
    it('retries once when only an unrelated file was created in the folder', async () => {
      let created = 0;
      await expect(withVerifiedReadFile(ordinary, text, {
        platform: 'darwin',
        authorize: async () => { writeFileSync(join(project, `unrelated-${created++}.txt`), 'x'); },
      })).resolves.toBe('public notes');
      expect(created).toBe(1);
    });

    it('retries once when an unrelated file was created in a folder further up', async () => {
      const deep = join(project, 'a', 'b');
      mkdirSync(deep, { recursive: true });
      writeFileSync(join(deep, 'deep.txt'), 'deep');
      await expect(withVerifiedReadFile(join(deep, 'deep.txt'), text, {
        platform: 'darwin',
        authorize: async () => { writeFileSync(join(project, 'a', 'unrelated.txt'), 'x'); },
      })).resolves.toBe('deep');
    });

    it('still refuses when an unrelated file appears and the leaf is swapped too', async () => {
      await expect(withVerifiedReadFile(ordinary, text, {
        platform: 'darwin',
        authorize: async () => {
          writeFileSync(join(project, 'unrelated.txt'), 'x');
          renameSync(ordinary, join(project, 'original.txt'));
          symlinkSync(join(config, 'config.json'), ordinary, 'file');
        },
      })).rejects.toThrow('Access denied');
    });
  });
});
