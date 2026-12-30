/**
 * WhatsApp linked-device (Baileys) keys live at `workspaces/<id>/messaging/whatsapp-auth/`, under the
 * otherwise readable `workspaces/` entry, and in the legacy `<workspace root>/messaging/` of a
 * workspace outside the config dir. Agent reads must be refused there; the rest of a workspace stays readable.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getProtectedReadPaths, isProtectedReadPath } from '../protected-paths.ts';
import { isAgentReadOfProtectedPath, registeredWorkspaceRoots } from '../current-protected-paths.ts';

let dir: string;
let config: string;
let legacyRoot: string;
const savedEnv = process.env.CRAFT_CONFIG_DIR;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'craft-protected-wa-')));
  config = join(dir, 'config');
  legacyRoot = join(dir, 'legacy-ws');
  mkdirSync(join(config, 'workspaces', 'ws1', 'messaging', 'whatsapp-auth'), { recursive: true });
  mkdirSync(join(config, 'workspaces', 'ws1', 'sessions'), { recursive: true });
  mkdirSync(join(legacyRoot, 'messaging', 'whatsapp-auth'), { recursive: true });
  writeFileSync(join(config, 'workspaces', 'ws1', 'messaging', 'whatsapp-auth', 'creds.json'), 'dummy');
  writeFileSync(join(config, 'workspaces', 'ws1', 'messaging', 'bindings.json'), '[]');
  writeFileSync(join(config, 'workspaces', 'ws1', 'notes.md'), 'note');
  writeFileSync(join(legacyRoot, 'messaging', 'whatsapp-auth', 'creds.json'), 'dummy');
  writeFileSync(join(legacyRoot, 'notes.md'), 'note');
  writeFileSync(join(config, 'config.json'), JSON.stringify({ workspaces: [{ id: 'legacy', name: 'legacy', rootPath: legacyRoot }] }));
  process.env.CRAFT_CONFIG_DIR = config;
});

afterEach(() => {
  if (savedEnv === undefined) delete process.env.CRAFT_CONFIG_DIR;
  else process.env.CRAFT_CONFIG_DIR = savedEnv;
  rmSync(dir, { recursive: true, force: true });
});

describe('WhatsApp auth state is protected', () => {
  it('getProtectedReadPaths lists workspaces/<id>/messaging/whatsapp-auth for every workspace dir and each given root', () => {
    mkdirSync(join(config, 'workspaces', 'ws2'));
    const paths = getProtectedReadPaths({ configDir: config, workspaceRoots: [legacyRoot] });
    expect(paths).toContain(join(config, 'workspaces', 'ws1', 'messaging', 'whatsapp-auth'));
    expect(paths).toContain(join(config, 'workspaces', 'ws2', 'messaging', 'whatsapp-auth'));
    expect(paths).toContain(join(legacyRoot, 'messaging', 'whatsapp-auth'));
    // the rest of the workspace stays out of the list
    expect(paths).not.toContain(join(config, 'workspaces'));
    expect(paths).not.toContain(join(config, 'workspaces', 'ws1'));
    expect(paths).not.toContain(join(config, 'workspaces', 'ws1', 'messaging'));
  });

  it('does not fail without a workspaces dir or workspace roots', () => {
    rmSync(join(config, 'workspaces'), { recursive: true });
    expect(() => getProtectedReadPaths({ configDir: config })).not.toThrow();
  });

  it('refuses the keys and allows the rest of the workspace (isProtectedReadPath)', () => {
    const protectedPaths = getProtectedReadPaths({ configDir: config, workspaceRoots: [legacyRoot] });
    for (const p of [
      join(config, 'workspaces', 'ws1', 'messaging', 'whatsapp-auth', 'creds.json'),
      join(config, 'workspaces', 'ws1', 'messaging', 'whatsapp-auth', 'pre-key-9.json'), // not created yet
      join(config, 'workspaces', 'ws1', 'sessions', '..', 'messaging', 'whatsapp-auth', 'creds.json'),
      join(legacyRoot, 'messaging', 'whatsapp-auth', 'creds.json'),
    ]) {
      expect(isProtectedReadPath(p, protectedPaths)).toBe(true);
    }
    for (const p of [
      join(config, 'workspaces', 'ws1', 'notes.md'),
      join(config, 'workspaces', 'ws1', 'messaging', 'bindings.json'),
      join(legacyRoot, 'notes.md'),
    ]) {
      expect(isProtectedReadPath(p, protectedPaths)).toBe(false);
    }
  });

  it('refuses a symlink to the keys', () => {
    const link = join(dir, 'link-to-creds');
    symlinkSync(join(config, 'workspaces', 'ws1', 'messaging', 'whatsapp-auth', 'creds.json'), link);
    expect(isProtectedReadPath(link, getProtectedReadPaths({ configDir: config }))).toBe(true);
  });

  it('isAgentReadOfProtectedPath (the agent read check) covers both locations, workspaces read from config.json', () => {
    expect(isAgentReadOfProtectedPath(join(config, 'workspaces', 'ws1', 'messaging', 'whatsapp-auth', 'creds.json'))).toBe(true);
    expect(isAgentReadOfProtectedPath(join(legacyRoot, 'messaging', 'whatsapp-auth', 'creds.json'))).toBe(true);
    expect(isAgentReadOfProtectedPath(join(config, 'workspaces', 'ws1', 'notes.md'))).toBe(false);
    expect(isAgentReadOfProtectedPath(join(legacyRoot, 'notes.md'))).toBe(false);
  });

  it.each(['malformed', 'missing', 'unregistered'])('reserves legacy auth with %s registration data on the first check', state => {
    const filename = join(config, 'config.json');
    if (state === 'missing') rmSync(filename);
    else writeFileSync(filename, state === 'malformed' ? '{not json' : '{"workspaces":[]}');
    const standard = join(config, 'workspaces', 'ws1', 'messaging', 'whatsapp-auth', 'creds.json');
    const legacy = join(legacyRoot, 'messaging', 'whatsapp-auth', 'creds.json');
    expect(isAgentReadOfProtectedPath(standard)).toBe(true);
    expect(isAgentReadOfProtectedPath(legacy)).toBe(true);
    expect(isAgentReadOfProtectedPath(join(config, 'workspaces', 'unlisted', 'messaging', 'whatsapp-auth'))).toBe(true);
    expect(isAgentReadOfProtectedPath(join(legacyRoot, 'messaging', 'whatsapp-auth-notes', 'note.txt'))).toBe(false);
    expect(isAgentReadOfProtectedPath(join(legacyRoot, 'docs', 'whatsapp-auth', 'note.txt'))).toBe(false);
    expect(isAgentReadOfProtectedPath(join(legacyRoot, 'notes.md'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('denies auth when the workspace directory permits traversal but denies listing', () => {
    writeFileSync(join(config, 'config.json'), '{"workspaces":[]}');
    const workspaces = join(config, 'workspaces');
    chmodSync(workspaces, 0o311);
    try {
      if (process.getuid?.() !== 0) expect(() => readdirSync(workspaces)).toThrow();
      expect(isAgentReadOfProtectedPath(join(workspaces, 'ws1', 'messaging', 'whatsapp-auth', 'creds.json'))).toBe(true);
      expect(isAgentReadOfProtectedPath(join(workspaces, 'ws1', 'messaging', 'bindings.json'))).toBe(false);
    } finally {
      chmodSync(workspaces, 0o700);
    }
  });

  it('refreshes cached registration on replacement even with the same modification time and size', () => {
    const file = join(config, 'config.json');
    const replacement = join(config, 'config.next');
    const nextRoot = join(dir, 'newest-ws');
    const contents = (rootPath: string) => JSON.stringify({ workspaces: [{ rootPath }] });
    writeFileSync(file, contents(legacyRoot));
    const timestamp = new Date('2000-01-01T00:00:00Z');
    utimesSync(file, timestamp, timestamp);
    expect(registeredWorkspaceRoots(config)).toEqual([legacyRoot]);
    writeFileSync(replacement, contents(nextRoot));
    utimesSync(replacement, timestamp, timestamp);
    expect(statSync(replacement).mtimeMs).toBe(statSync(file).mtimeMs);
    expect(statSync(replacement).size).toBe(statSync(file).size);
    renameSync(replacement, file);
    expect(registeredWorkspaceRoots(config)).toEqual([nextRoot]);
    writeFileSync(file, contents(legacyRoot));
    utimesSync(file, timestamp, timestamp);
    expect(registeredWorkspaceRoots(config)).toEqual([legacyRoot]);
    writeFileSync(file, contents(nextRoot));
    expect(isAgentReadOfProtectedPath(join(legacyRoot, 'messaging', 'whatsapp-auth', 'creds.json'))).toBe(true);
  });

  it('discovers a new canonical auth target without a config update', () => {
    const rootedAuth = join(config, 'workspaces', 'ws2', 'messaging', 'whatsapp-auth');
    const authTarget = join(dir, 'linked-state');
    mkdirSync(authTarget);
    mkdirSync(join(rootedAuth, '..'), { recursive: true });
    const fixture = join(authTarget, 'fixture');
    writeFileSync(fixture, 'synthetic');
    expect(isAgentReadOfProtectedPath(fixture)).toBe(false);
    symlinkSync(authTarget, rootedAuth, 'junction');
    expect(isAgentReadOfProtectedPath(fixture)).toBe(true);
  });
});
