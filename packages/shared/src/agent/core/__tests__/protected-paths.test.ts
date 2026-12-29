import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import {
  CONFIG_DIR_KNOWN_PROTECTED_ENTRIES, getProtectedReadPaths, hasWindowsShortName, isAmbiguousWindowsReadPath,
  isProtectedReadPath, resolveThroughExistingAncestor,
} from '../protected-paths.ts';

// A disposable config dir laid out like a real one (dummy files only).
let dir: string;
let config: string;

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'craft-protected-')));
  config = join(dir, 'config');
  for (const d of ['codex', 'workspaces/ws/sessions/s1/plans', 'workspaces/ws/skills/a', 'docs', 'permissions', 'themes', 'tool-icons', 'logs', 'run']) {
    mkdirSync(join(config, d), { recursive: true });
  }
  for (const f of ['credentials.enc', 'config.json', 'config.json.bak-2026', 'drafts.json', 'preferences.json', 'codex/auth.json', 'docs/sources.md', 'brand-new-secret.json']) {
    writeFileSync(join(config, f), 'dummy');
  }
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('getProtectedReadPaths', () => {
  it('denies every top-level config entry except the readable ones, plus known secrets that do not exist yet', () => {
    const paths = getProtectedReadPaths({ configDir: config, codexHome: join(config, 'codex') });
    for (const name of ['codex', 'credentials.enc', 'config.json', 'config.json.bak-2026', 'drafts.json', 'preferences.json', 'logs', 'run', 'brand-new-secret.json']) {
      expect(paths).toContain(join(config, name));
    }
    for (const name of ['workspaces', 'docs', 'permissions', 'themes', 'tool-icons']) {
      expect(paths).not.toContain(join(config, name));
    }
    expect(paths).toContain(join(config, '.server.lock')); // known, not created yet
    expect(paths).toContain(join(config, 'credentials.enc.legacy-craft-v2.bak')); // migration backups
    expect(paths).toContain(join(config, 'credentials.enc.legacy-craft-v1.bak'));
    expect(CONFIG_DIR_KNOWN_PROTECTED_ENTRIES).toContain('credentials.enc');
    expect(paths).toEqual([...new Set(paths)].sort());
  });

  it('adds a Codex profile outside the config dir and the systemd credentials dir, in literal and real form', () => {
    const real = join(dir, 'real-profile');
    mkdirSync(real);
    const link = join(dir, 'profile-link');
    symlinkSync(real, link, 'junction');
    const creds = join(dir, 'creds');
    mkdirSync(creds);
    const paths = getProtectedReadPaths({ configDir: config, codexHome: link, credentialsDir: creds });
    expect(paths).toContain(link);
    expect(paths).toContain(real);
    expect(paths).toContain(creds);
  });

  it('covers a symlinked config dir by its real path too', () => {
    const link = join(dir, 'config-link');
    symlinkSync(config, link, 'junction');
    const paths = getProtectedReadPaths({ configDir: link });
    expect(paths).toContain(join(link, 'credentials.enc'));
    expect(paths).toContain(join(config, 'credentials.enc'));
  });

  it('still protects the known names when the config dir does not exist', () => {
    const missing = join(dir, 'nope');
    const paths = getProtectedReadPaths({ configDir: missing });
    expect(paths).toContain(join(missing, 'credentials.enc'));
    expect(paths).toContain(join(missing, 'codex'));
    expect(paths).toContain(join(missing, 'sdk-recovery-receipts'));
    expect(paths).toContain(join(missing, '.delegation-recovery'));
    expect(paths).toContain(join(missing, '.delegation-recovery-required'));
    expect(isProtectedReadPath(join(missing, '.delegation-recovery-required'), paths)).toBe(true);
    expect(isProtectedReadPath(join(missing, '.delegation-recovery', 'authority.db-wal'), paths)).toBe(true);
    expect(isProtectedReadPath(join(missing, 'sdk-recovery-receipts', 'receipt.json'), paths)).toBe(true);
    expect(isProtectedReadPath(join(missing, 'project-links', 'workspace', 'project-coordination-records.json'), paths)).toBe(true);
  });

  it('ignores relative inputs', () => {
    expect(getProtectedReadPaths({ configDir: 'relative/dir', codexHome: 'x' })).toEqual([]);
  });
});

describe('isProtectedReadPath', () => {
  it('matches protected files, directories and anything inside them, not their readable siblings', () => {
    const paths = getProtectedReadPaths({ configDir: config, codexHome: join(config, 'codex') });
    expect(isProtectedReadPath(join(config, 'codex/auth.json'), paths)).toBe(true);
    expect(isProtectedReadPath(join(config, 'credentials.enc'), paths)).toBe(true);
    expect(isProtectedReadPath(join(config, 'logs/new.log'), paths)).toBe(true); // not created yet
    expect(isProtectedReadPath(join(config, 'docs/sources.md'), paths)).toBe(false);
    expect(isProtectedReadPath(join(config, 'workspaces/ws/skills/a'), paths)).toBe(false);
    expect(isProtectedReadPath(config, paths)).toBe(false); // listing the dir itself is allowed
    // `credentials.enc.*` and `config.json.*` are protected by name prefix even when absent
    expect(isProtectedReadPath(join(config, 'credentials.enc.txt'), paths)).toBe(true);
    // a different name in the same dir is not covered by the prefix rule (and is not on disk)
    expect(isProtectedReadPath(join(config, 'credentials.encx'), paths)).toBe(false);
  });

  it('resolves relative paths, dot segments and symlinks to protected files', () => {
    const paths = getProtectedReadPaths({ configDir: config });
    expect(isProtectedReadPath('../credentials.enc', paths, { cwd: join(config, 'docs') })).toBe(true);
    expect(isProtectedReadPath(join(config, 'docs/../credentials.enc'), paths)).toBe(true);
    const link = join(config, 'workspaces/ws/innocent');
    symlinkSync(join(config, 'credentials.enc'), link, 'file');
    expect(isProtectedReadPath(link, paths)).toBe(true);
    const dirLink = join(dir, 'outside-link');
    symlinkSync(join(config, 'codex'), dirLink, 'junction');
    expect(isProtectedReadPath(join(dirLink, 'auth.json'), paths)).toBe(true);
  });

  it('is case-insensitive only where the filesystem usually is', () => {
    const paths = getProtectedReadPaths({ configDir: config });
    const upper = join(config, 'CREDENTIALS.ENC');
    expect(isProtectedReadPath(upper, paths, { platform: 'darwin' })).toBe(true);
    expect(isProtectedReadPath(upper, paths, {
      platform: 'linux',
      resolvePhysical: path => ({ path, opaque: false }),
    })).toBe(false);
    expect(isProtectedReadPath(upper, paths)).toBe(process.platform !== 'linux');
  });
});

describe('resolveThroughExistingAncestor', () => {
  it('keeps the missing tail on the real path of the nearest existing ancestor', () => {
    const link = join(dir, 'cfg-link');
    symlinkSync(config, link, 'junction');
    expect(resolveThroughExistingAncestor(join(link, 'a/b.txt'))).toBe(join(config, 'a/b.txt'));
  });
});

describe('extra config dirs and name prefixes', () => {
  it('protects an extra config dir with the same rules, including its codex profile', () => {
    const other = join(dir, 'other-config');
    for (const d of ['codex', 'workspaces/ws/messaging/whatsapp-auth', 'docs']) mkdirSync(join(other, d), { recursive: true });
    writeFileSync(join(other, 'config.json'), 'dummy');
    const paths = getProtectedReadPaths({ configDir: config, extraConfigDirs: [other] });
    for (const name of ['codex', 'config.json', 'credentials.enc', 'logs']) expect(paths).toContain(join(other, name));
    expect(paths).toContain(join(other, 'workspaces', 'ws', 'messaging', 'whatsapp-auth'));
    expect(paths).not.toContain(join(other, 'docs'));
    expect(paths).toContain(join(config, 'config.json'));
  });

  it('refuses absent config.json.* and credentials.enc.* names next to a protected entry, and what is under them', () => {
    const paths = getProtectedReadPaths({ configDir: config });
    for (const name of ['config.json.bak-2099-01-01', 'config.json.tmp', 'credentials.enc.corrupt-9', 'credentials.enc.x/y', 'config.json.d/z']) {
      expect(isProtectedReadPath(join(config, name), paths)).toBe(true);
    }
    expect(isProtectedReadPath(join(config, 'CONFIG.JSON.bak-1'), paths, { platform: 'darwin' })).toBe(true);
  });

  it('also refuses absent names that continue a stem with ~, - or _ (editor and manual backups)', () => {
    const paths = getProtectedReadPaths({ configDir: config });
    for (const name of ['config.json~', 'config.json-old', 'config.json_bak', 'credentials.enc_bak', 'credentials.enc-2026/x', 'config.json~/y']) {
      expect(isProtectedReadPath(join(config, name), paths)).toBe(true);
    }
    // a longer name that merely starts with the stem is a different file
    for (const name of ['config.jsonx', 'config.json2', 'credentials.encx', 'config.jso', 'config-json']) {
      expect(isProtectedReadPath(join(config, name), paths)).toBe(false);
    }
  });

  it('leaves similar names elsewhere readable', () => {
    const paths = getProtectedReadPaths({ configDir: config });
    expect(isProtectedReadPath(join(dir, 'config.json.bak'), paths)).toBe(false);
    expect(isProtectedReadPath(join(config, 'workspaces', 'ws', 'config.json.bak'), paths)).toBe(false);
    expect(isProtectedReadPath(join(config, 'docs', 'credentials.enc.md'), paths)).toBe(false);
    expect(isProtectedReadPath(join(config, 'workspaces', 'ws', 'notes.md'), paths)).toBe(false);
  });
});

describe('an active config dir nested inside an extra (default) config dir', () => {
  // <extra> is the default dir; the active dir is <extra>/profiles/work, so `profiles` holds it.
  let extra: string;
  let active: string;
  beforeEach(() => {
    extra = join(dir, 'default');
    active = join(extra, 'profiles', 'work');
    for (const d of ['logs', 'codex', 'workspaces/ws', 'profiles/other/workspaces/ws', 'profiles/work/workspaces/ws/sessions/s1/plans', 'profiles/work/logs']) {
      mkdirSync(join(extra, d), { recursive: true });
    }
    for (const f of ['config.json', 'credentials.enc', 'profiles/other/config.json', 'profiles/work/config.json', 'profiles/work/workspaces/ws/sessions/s1/plans/p.md']) {
      writeFileSync(join(extra, f), 'dummy');
    }
  });

  it('protects the default dir secrets but no entry that holds the active dir', () => {
    const paths = getProtectedReadPaths({ configDir: active, extraConfigDirs: [extra] });
    for (const name of ['config.json', 'credentials.enc', 'logs', 'codex']) expect(paths).toContain(join(extra, name));
    expect(paths).toContain(join(extra, 'profiles', 'other')); // a sibling instance stays protected
    // neither the active dir nor any ancestor of it (below or at the default dir) is a deny entry
    for (const held of [extra, join(extra, 'profiles'), active]) expect(paths).not.toContain(held);
    expect(paths.filter(p => active === p || active.startsWith(p + sep))).toEqual([]);
    // the active dir keeps its own rules
    for (const name of ['config.json', 'logs']) expect(paths).toContain(join(active, name));
    expect(paths).not.toContain(join(active, 'workspaces'));
  });

  it('keeps the active dir sessions and plans readable and the default and sibling secrets refused', () => {
    const paths = getProtectedReadPaths({ configDir: active, extraConfigDirs: [extra] });
    expect(isProtectedReadPath(join(active, 'workspaces/ws/sessions/s1/plans/p.md'), paths)).toBe(false);
    expect(isProtectedReadPath(join(active, 'workspaces/ws/sessions/s1/plans/new.md'), paths)).toBe(false);
    expect(isProtectedReadPath(join(extra, 'workspaces/ws'), paths)).toBe(false);
    for (const target of [join(extra, 'config.json'), join(extra, 'credentials.enc'), join(extra, 'profiles/other/config.json'), join(active, 'config.json'), join(extra, 'config.json.bak-2099-01-01')]) {
      expect(isProtectedReadPath(target, paths)).toBe(true);
    }
  });

  it('holds when the active dir is spelled through a symlink', () => {
    const link = join(dir, 'link-to-work');
    symlinkSync(active, link, 'junction');
    const paths = getProtectedReadPaths({ configDir: link, extraConfigDirs: [extra] });
    expect(paths).not.toContain(join(extra, 'profiles'));
    expect(paths).not.toContain(active);
    expect(paths).toContain(join(extra, 'config.json'));
    expect(isProtectedReadPath(join(active, 'workspaces/ws/sessions/s1/plans/p.md'), paths)).toBe(false);
  });
});

describe('protected Windows reads', () => {
  const cwd = String.raw`C:\Users\Example Account`;
  const secret = String.raw`C:\Users\Example Account\.craft-agent\config.json`;
  const short = String.raw`C:\Users\EXAMPL~1\CRAFTA~1\CONFIG~1.JSO`;
  const doc = String.raw`C:\Users\Example Account\.craft-agent\docs\readme.md`;
  const shortDoc = String.raw`C:\Users\EXAMPL~1\CRAFTA~1\docs\readme.md`;
  const paths = [secret];
  const options = {
    platform: 'win32' as const,
    cwd,
    resolvePhysical: (path: string) => ({ path, opaque: false }),
  };

  it.each([
    String.raw`c:\users\EXAMPLE ACCOUNT\.Craft-Agent\CONFIG.JSON`,
    String.raw`C:/Users/Example Account\.craft-agent/CONFIG.JSON`,
    String.raw`C:\Users\Example Account\.craft-agent\CONFIG.JSON~`,
    String.raw`\\?\C:\Users\Example Account\.craft-agent\config.json`,
    String.raw`\\.\C:\Users\Example Account\.craft-agent\config.json`,
    String.raw`\\localhost\C$\Users\Example Account\.craft-agent\config.json`,
    String.raw`\\host\share\config.json`,
    secret + '.',
    secret + ' ',
    secret + '::$DATA',
    secret + ':alternate',
  ])('refuses %s', spelling => {
    expect(isProtectedReadPath(spelling, paths, options)).toBe(true);
  });

  it('compares expanded short names and fails closed when expansion is unavailable', () => {
    const resolvePhysical = (path: string) => ({ path: path === short ? secret : doc, opaque: false });
    expect(isProtectedReadPath(short, paths, { ...options, resolvePhysical })).toBe(true);
    expect(isProtectedReadPath(short, paths, options)).toBe(true);
    expect(isProtectedReadPath(shortDoc, paths, { ...options, resolvePhysical })).toBe(false);
  });

  it('allows ordinary drive paths and the same basename outside the protected root', () => {
    expect(isProtectedReadPath(doc, paths, options)).toBe(false);
    expect(isProtectedReadPath(String.raw`C:\Users\Example Account\project\config.json`, paths, options)).toBe(false);
  });
});

describe('Windows spelling classifiers (#155)', () => {
  const ambiguous = [
    String.raw`\\?\C:\Users\Example Account\.craft-agent\config.json`, // extended-length prefix
    String.raw`\\.\C:\Users\Example Account\.craft-agent\config.json`, // device namespace
    String.raw`\\localhost\C$\Users\Example Account\.craft-agent\config.json`, // UNC administrative share
    String.raw`\\host\share\file.txt`,
    '//localhost/C$/Users/x/config.json', // UNC with forward slashes
    String.raw`C:\Users\x\.craft-agent\config.json::$DATA`, // alternate data stream
    String.raw`C:\Users\x\.craft-agent\config.json:stream`,
    String.raw`C:\Users\x\.craft-agent\config.json.`, // Win32 trims trailing dots and spaces
    String.raw`C:\Users\x\.craft-agent\config.json `,
    String.raw`C:\Users\x\.craft-agent.\config.json`, // ... in a folder name too
    String.raw`C:\Users\x\NUL`, // DOS devices
    String.raw`C:\Users\x\con.txt`,
    String.raw`C:/Users/x/COM1`,
    String.raw`C:\Users\x\LPT3.log`,
  ];

  it.each(ambiguous)('flags %s', spelling => {
    expect(isAmbiguousWindowsReadPath(spelling)).toBe(true);
  });

  it.each([
    String.raw`C:\Users\Example Account\.craft-agent\docs\readme.md`,
    'C:/Users/x/project/notes.txt', // forward slashes alone are fine
    String.raw`C:\Users\x\project\..\other\file.txt`,
    String.raw`d:\data\.hidden`,
    String.raw`C:\Users\x\console.txt`, // starts like a device name, is not one
    String.raw`C:\Users\x\config.json`,
  ])('does not flag the ordinary path %s', spelling => {
    expect(isAmbiguousWindowsReadPath(spelling)).toBe(false);
  });

  it('spots 8.3 short names anywhere in the path, and only those', () => {
    expect(hasWindowsShortName(String.raw`C:\Users\EXAMPL~1\CRAFTA~1\CONFIG~1.JSO`)).toBe(true);
    expect(hasWindowsShortName(String.raw`C:\Users\Example Account\CRAFTA~1\config.json`)).toBe(true);
    expect(hasWindowsShortName('C:/Users/EXAMPL~2/file.txt')).toBe(true);
    expect(hasWindowsShortName(String.raw`C:\Users\Example Account\.craft-agent\config.json`)).toBe(false);
    expect(hasWindowsShortName(String.raw`C:\Users\x\backup~old\file.txt`)).toBe(false); // no digits after the tilde
  });

  it('folds case on macOS the same way, and not on Linux', () => {
    const secret = '/Users/example/.craft-agent/config.json';
    const options = { cwd: '/Users/example', resolvePhysical: (path: string) => ({ path, opaque: false }) };
    expect(isProtectedReadPath('/USERS/Example/.CRAFT-AGENT/CONFIG.JSON', [secret], { ...options, platform: 'darwin' })).toBe(true);
    expect(isProtectedReadPath('/USERS/Example/.CRAFT-AGENT/CONFIG.JSON', [secret], { ...options, platform: 'linux' })).toBe(false);
  });
});
