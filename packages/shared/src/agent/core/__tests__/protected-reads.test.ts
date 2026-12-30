/**
 * #20: commands and read tools that reach Craft's secrets or the Codex profile are never
 * auto-allowed (Explore denies, Ask/Guarded prompt, Execute runs).
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupModeState, initializeModeState, setGuardedModeActiveResolver } from '../../mode-manager.ts';
import type { PermissionMode } from '../../mode-types.ts';
import { permissionsConfigCache } from '../../permissions-config.ts';
import { getProtectedReadPaths } from '../protected-paths.ts';
import { findProtectedRead, matchGlob, type ProtectedReadOptions } from '../protected-reads.ts';
import { runPreToolUseChecks, validateConfigWrite, type PreToolUseInput } from '../pre-tool-use.ts';

import { fileURLToPath } from 'node:url';
import { setPowerShellValidatorRoot } from '../../powershell-validator.ts';

setPowerShellValidatorRoot(fileURLToPath(new URL('../../', import.meta.url)));

const SESSION = 'protected-reads-test';
const saved = { config: process.env.CRAFT_CONFIG_DIR, codex: process.env.CRAFT_CODEX_HOME };
let home: string;
let configDir: string;
let project: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'protected-reads-')));
  configDir = join(home, '.craft-agent');
  project = join(home, 'project');
  for (const sub of ['logs', 'codex', 'docs', 'permissions', join('workspaces', 'ws', 'sessions', 's1')]) mkdirSync(join(configDir, sub), { recursive: true });
  for (const file of ['config.json', 'credentials.enc', join('codex', 'auth.json'), join('docs', 'sources.md'), join('workspaces', 'ws', 'sessions', 's1', 'plan.md')]) {
    writeFileSync(join(configDir, file), 'x');
  }
  writeFileSync(join(configDir, 'permissions', 'default.json'), JSON.stringify({
    version: '2026-09-27',
    allowedBashPatterns: [{ pattern: '^cat\\b', comment: 'read' }, { pattern: '^ls\\b', comment: 'list' }, { pattern: '^grep\\b', comment: 'search' }],
    allowedMcpPatterns: [], allowedApiEndpoints: [], allowedWritePaths: [],
  }));
  mkdirSync(project);
  writeFileSync(join(project, 'README.md'), 'x');
  process.env.CRAFT_CONFIG_DIR = configDir;
  delete process.env.CRAFT_CODEX_HOME;
  permissionsConfigCache.clear();
  cleanupModeState(SESSION);
});

afterEach(() => {
  for (const [key, value] of [['CRAFT_CONFIG_DIR', saved.config], ['CRAFT_CODEX_HOME', saved.codex]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  permissionsConfigCache.clear();
  cleanupModeState(SESSION);
  rmSync(home, { recursive: true, force: true });
});

function options(overrides: Partial<ProtectedReadOptions> = {}): ProtectedReadOptions {
  return {
    protectedPaths: getProtectedReadPaths({ configDir, codexHome: join(configDir, 'codex') }),
    cwd: project,
    home,
    env: { CRAFT_CONFIG_DIR: configDir, PATH: '/usr/bin:/bin' },
    platform: 'linux',
    ...overrides,
  };
}
const bash = (command: string, overrides: Partial<ProtectedReadOptions> = {}) => findProtectedRead('Bash', { command }, options(overrides));

describe('findProtectedRead: shell commands', () => {
  it('catches direct, ~, $HOME, ${HOME} and $VAR references to protected files', () => {
    for (const command of [
      `cat ${join(configDir, 'config.json')}`,
      'cat ~/.craft-agent/config.json',
      'head -n 5 $HOME/.craft-agent/credentials.enc',
      'tail ${HOME}/.craft-agent/codex/auth.json',
      'cat "$CRAFT_CONFIG_DIR/credentials.enc"',
      'cat ../.craft-agent/config.json',
      'grep -n token ~/.craft-agent/logs/main.log',
      'less ~/.craft-agent/preferences.json', // known secret name, not created yet
      'cat README.md && cat ~/.craft-agent/config.json',
      'cat --file=~/.craft-agent/config.json',
      'diff README.md ~/.craft-agent/codex',
    ]) expect(bash(command)).not.toBeNull();
  });

  it('sees through quoting, escapes and brace expansion', () => {
    for (const command of [
      "cat ~/.craft-agent/conf''ig.json",
      'cat ~/.craft-agent/con\\fig.json',
      'cat ~/".craft-agent"/config.json',
      'cat ~/.craft-agent/{README.md,credentials.enc}',
      'cat ~/.craft-agent/{a,{b,codex/auth.json}}',
    ]) expect(bash(command)).not.toBeNull();
  });

  it('catches globs and prefixes that could expand into a protected path', () => {
    for (const command of [
      'cat ~/.craft-agent/*',
      'cat ~/.c*/config.json',
      'cat ~/.craft-agent/codex/*',
      'cat ~/**/auth.json',
      'cat ~/.craft-agent/cred?ntials.enc',
      'cat ~/.craft-agent/[c]onfig.json',
    ]) expect(bash(command)).not.toBeNull();
  });

  it('catches `cat ~/.local/state/*/server/codex/*` for a config dir in ~/.local/state', () => {
    const stateConfig = join(home, '.local', 'state', 'craft-agents-server', 'server');
    mkdirSync(join(stateConfig, 'codex'), { recursive: true });
    const protectedPaths = getProtectedReadPaths({ configDir: stateConfig, codexHome: join(stateConfig, 'codex') });
    expect(bash('cat ~/.local/state/*/server/codex/*', { protectedPaths })).toEqual({ reason: 'protected', path: join(stateConfig, 'codex') });
    expect(bash('cat ~/.local/state/craft-agents-*/server/credentials.enc', { protectedPaths })).not.toBeNull();
  });

  it('catches an ancestor reference combined with recursion, a directory change or an unknown variable', () => {
    for (const command of [
      'grep -r sk- ~',
      'grep -R token ~/.craft-agent',
      'rg password ~/.craft-agent',
      'find ~ -name auth.json',
      'tar czf - ~/.craft-agent',
      'cp -a ~/.craft-agent /tmp/x',
      'cd ~/.craft-agent && cat config.json',
      'pushd ~/.craft-agent; cat credentials.enc',
      'git -C ~/.craft-agent show HEAD',
      'x=~/.craft-agent; cat $x/config.json',
      'cat $UNKNOWN/config.json',
    ]) expect(bash(command)).not.toBeNull();
    // A recursive reader in a working directory that contains protected paths.
    expect(bash('rg token', { cwd: home })).not.toBeNull();
    expect(bash('ls | xargs cat', { cwd: configDir })).not.toBeNull();
  });

  it('follows symlinks into the config dir', () => {
    symlinkSync(configDir, join(project, 'link'));
    expect(bash('cat link/config.json')).not.toBeNull();
    symlinkSync(join(configDir, 'credentials.enc'), join(project, 'creds'));
    expect(bash('cat creds')).not.toBeNull();
  });

  it('is case-insensitive on macOS', () => {
    expect(bash('cat ~/.CRAFT-AGENT/Config.json', { platform: 'darwin' })).not.toBeNull();
    expect(bash('cat ~/.CRAFT-AGENT/Config.json')).toBeNull();
  });

  it('leaves ordinary reads alone, including the readable parts of the config dir', () => {
    for (const command of [
      'cat README.md',
      'ls -la ~',
      'ls ~/.craft-agent',
      'cat ~/.craft-agent/docs/sources.md',
      'cat ~/.craft-agent/workspaces/ws/sessions/s1/plan.md',
      'cat ~/.craft-agent/permissions/default.json',
      'cd ~/.craft-agent/docs && cat sources.md',
      'grep -r TODO .',
      'rg TODO src',
      "awk '{print $1}' data.csv",
      'echo $UNSET_VARIABLE',
      'echo $PATH',
      "cat '~/.craft-agent/config.json'", // quoted: a literal ./~ folder, not the home folder
      'git status',
    ]) expect(bash(command)).toBeNull();
  });
});

describe('findProtectedRead: read tools', () => {
  const tool = (name: string, input: Record<string, unknown>, overrides: Partial<ProtectedReadOptions> = {}) =>
    findProtectedRead(name, input, options(overrides));

  it('denies reads of credentials.enc siblings: backups, hash-named backups, quarantined and temp files', () => {
    // Known backup names are protected before they exist (a Codex deny list is built once).
    for (const name of ['credentials.enc.legacy-craft-v1.bak', 'credentials.enc.legacy-craft-v2.bak']) {
      expect(tool('Read', { file_path: join(configDir, name) })).not.toBeNull();
    }
    // Names that only exist later are caught by the config dir's default-deny listing.
    const later = [
      'credentials.enc.legacy-craft-v2.0123abcd.bak',
      'credentials.enc.corrupt-2026-12-16T00-00-00.000Z-abc123',
      'credentials.enc.4242.deadbeef.tmp',
    ];
    for (const name of later) writeFileSync(join(configDir, name), 'x');
    for (const name of later) expect(tool('Read', { file_path: join(configDir, name) })).not.toBeNull();
    expect(tool('Read', { file_path: join(configDir, 'docs', 'sources.md') })).toBeNull();
  });

  it('Read, NotebookRead and Pi read tools on a protected path', () => {
    expect(tool('Read', { file_path: join(configDir, 'credentials.enc') })).not.toBeNull();
    expect(tool('Read', { file_path: '~/.craft-agent/codex/auth.json' })).not.toBeNull();
    expect(tool('Read', { path: join(configDir, 'config.json') })).not.toBeNull(); // Pi's read
    expect(tool('NotebookRead', { notebook_path: join(configDir, 'logs', 'x.ipynb') })).not.toBeNull();
    expect(tool('Read', { file_path: join(configDir, 'docs', 'sources.md') })).toBeNull();
    expect(tool('Read', { file_path: join(project, 'README.md') })).toBeNull();
  });

  it('Grep reads below its folder: an ancestor (or a working directory above) counts', () => {
    expect(tool('Grep', { pattern: 'sk-', path: home })).not.toBeNull();
    expect(tool('Grep', { pattern: 'sk-', path: configDir })).not.toBeNull();
    expect(tool('Grep', { pattern: 'sk-' }, { cwd: home })).not.toBeNull();
    expect(tool('Grep', { pattern: 'sk-', path: project })).toBeNull();
    expect(tool('Grep', { pattern: 'sk-' })).toBeNull();
    expect(tool('Grep', { pattern: '~/.craft-agent/config.json', path: project })).toBeNull(); // a regex, not a path
  });

  it('Glob inside a protected folder counts; listing an ancestor does not', () => {
    expect(tool('Glob', { pattern: '~/.craft-agent/codex/**' })).not.toBeNull();
    expect(tool('Glob', { pattern: '*.json', path: configDir })).not.toBeNull();
    expect(tool('Glob', { pattern: '**/*.ts', path: project })).toBeNull();
    expect(tool('Glob', { pattern: '*', path: home })).toBeNull();
  });

  it('writes and other tools are left to the write rules', () => {
    expect(tool('Write', { file_path: join(configDir, 'config.json') })).toBeNull();
    expect(tool('WebFetch', { url: 'file:///etc/passwd' })).toBeNull();
  });
});

describe('matchGlob', () => {
  const seg = (p: string) => p.split('/').filter(Boolean);
  it('matches inside, ancestor, or nothing', () => {
    expect(matchGlob(seg('/a/*/c'), seg('/a/b/c'))).toBe('inside');
    expect(matchGlob(seg('/a/*/c/d'), seg('/a/b/c'))).toBe('inside');
    expect(matchGlob(seg('/a/*'), seg('/a/b/c'))).toBe('ancestor');
    expect(matchGlob(seg('/a/**/z'), seg('/a/b/c'))).toBe('inside'); // ** can cover b/c, then z inside
    expect(matchGlob(seg('/a/**/c'), seg('/a/b/c'))).toBe('inside');
    expect(matchGlob(seg('/x/*'), seg('/a/b'))).toBeNull();
  });
});

describe('runPreToolUseChecks: protected reads per mode', () => {
  function input(mode: PermissionMode, toolName: string, toolInput: Record<string, unknown>): PreToolUseInput {
    cleanupModeState(SESSION);
    initializeModeState(SESSION, mode);
    return {
      toolName,
      input: toolInput,
      sessionId: SESSION,
      permissionMode: mode,
      workspaceRootPath: join(configDir, 'workspaces', 'ws'),
      workspaceId: 'ws',
      workingDirectory: project,
      plansFolderPath: join(configDir, 'workspaces', 'ws', 'sessions', 's1', 'plans'),
      activeSourceSlugs: [],
      allSourceSlugs: [],
      hasSourceActivation: false,
      // "cat" was even remembered: a protected read still asks.
      permissionManager: { isCommandWhitelisted: () => true, getBaseCommand: (c: string) => c.split(' ')[0]!, isDomainWhitelisted: () => true },
    };
  }
  const secret = () => join(configDir, 'credentials.enc');

  it('Explore denies, Ask prompts without a remember key, Execute runs', () => {
    expect(runPreToolUseChecks(input('safe', 'Bash', { command: `cat ${secret()}` }))).toMatchObject({ type: 'block' });
    expect(runPreToolUseChecks(input('safe', 'Read', { file_path: secret() }))).toMatchObject({ type: 'block' });

    const asked = runPreToolUseChecks(input('ask', 'Bash', { command: `cat ${secret()}` }));
    expect(asked).toMatchObject({ type: 'prompt', promptType: 'bash', command: `cat ${secret()}`, description: `Execute: cat ${secret()} · reads protected ${secret()}` });
    expect((asked as { remember?: unknown }).remember).toBeUndefined();
    expect(runPreToolUseChecks(input('ask', 'Read', { file_path: secret() }))).toMatchObject({ type: 'prompt', description: `Read: ${secret()} · protected` });

    expect(runPreToolUseChecks(input('allow-all', 'Bash', { command: `cat ${secret()}` })).type).toBe('allow');
    expect(runPreToolUseChecks(input('allow-all', 'Read', { file_path: secret() })).type).not.toBe('block');
  });

  it('ordinary reads keep their auto-allow', () => {
    expect(runPreToolUseChecks(input('safe', 'Bash', { command: 'cat README.md' })).type).toBe('allow');
    expect(runPreToolUseChecks(input('ask', 'Bash', { command: `cat ${join(configDir, 'docs', 'sources.md')}` })).type).toBe('allow');
    expect(runPreToolUseChecks(input('safe', 'Read', { file_path: join(project, 'README.md') })).type).not.toBe('block');
  });

  it('classifies a protected hardlink through the same Read permission flow', () => {
    const alias = join(project, 'alias');
    linkSync(join(configDir, 'config.json'), alias);
    expect(runPreToolUseChecks(input('safe', 'Read', { file_path: alias })).type).toBe('block');
    expect(runPreToolUseChecks(input('ask', 'Read', { path: alias })).type).toBe('prompt');
    setGuardedModeActiveResolver(() => true);
    try {
      expect(runPreToolUseChecks(input('guarded', 'Read', { path: alias }))).toMatchObject({
        type: 'prompt',
      });
    } finally {
      setGuardedModeActiveResolver(null);
    }
    expect(runPreToolUseChecks(input('allow-all', 'Read', { path: alias }))).toMatchObject({ type: 'allow' });
    expect(runPreToolUseChecks(input('safe', 'Read', { path: join(project, 'missing') })).type).not.toBe('block');
  });

  it('checks Pi Read aliases against the protected identity', () => {
    const alias = join(project, 'alias');
    linkSync(join(configDir, 'config.json'), alias);
    expect(runPreToolUseChecks({
      ...input('safe', 'Read', { path: '@alias' }),
      piReadPaths: true,
    }).type).toBe('block');
  });

  it('validates ordinary config edits and refuses to read protected content to simulate an edit', () => {
    const workspace = join(configDir, 'workspaces', 'ws');
    const file = join(workspace, 'permissions.json');
    const edit = { file_path: file, old_string: '{}', new_string: '{' };
    writeFileSync(file, '{}');
    expect(validateConfigWrite('Edit', edit, workspace).error).toContain('invalid config');

    const source = join(workspace, 'sources', 'example');
    mkdirSync(source, { recursive: true });
    const config = join(source, 'config.json');
    linkSync(secret(), config);
    expect(validateConfigWrite('Edit', { ...edit, file_path: config }, workspace)).toMatchObject({
      valid: false,
      error: 'Cannot verify the current config at sources/example/config.json.',
    });
  });

  it('covers a Codex profile moved elsewhere with CRAFT_CODEX_HOME', () => {
    const codexHome = join(home, 'elsewhere', 'codex');
    mkdirSync(codexHome, { recursive: true });
    process.env.CRAFT_CODEX_HOME = codexHome;
    expect(runPreToolUseChecks(input('safe', 'Bash', { command: `cat ${join(codexHome, 'auth.json')}` }))).toMatchObject({ type: 'block' });
  });
});
