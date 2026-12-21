import { expect, test } from 'bun:test';
import { delimiter } from 'node:path';
import { buildCodexEnv, NATIVE_CODEX_THREAD_CONFIG } from './session-client.ts';

const host = { executable: '/x/codex', profileDir: '/p/codex', pathDirs: ['/x'], disabledFeatures: [] };
const source = {
  HOME: '/home/u', PATH: '/usr/bin', TMPDIR: '/tmp', LANG: 'C.UTF-8', LC_ALL: 'C', SHELL: '/usr/bin/zsh', HTTPS_PROXY: 'http://proxy:3128',
  XDG_CONFIG_HOME: '/home/u/.config', GIT_SSH_COMMAND: 'ssh -i key', GIT_DIR: '/repo/.git', DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0',
  SSH_AUTH_SOCK: '/run/user/1/agent', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1/bus', XDG_RUNTIME_DIR: '/run/user/1',
  CRAFT_SERVER_TOKEN: 'secret',
};
const desktop = ['SSH_AUTH_SOCK', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'DISPLAY', 'WAYLAND_DISPLAY', 'GIT_SSH_COMMAND', 'GIT_DIR'];
const expectedPath = ['/x', '/usr/bin'].join(delimiter);

test('standard env keeps agent sockets and git settings; Craft secrets never pass', () => {
  const standard = buildCodexEnv(host, source);
  for (const key of desktop) expect(standard[key]).toBe(source[key as keyof typeof source]);
  expect(standard).toMatchObject({ TMPDIR: '/tmp', CODEX_HOME: '/p/codex', PATH: expectedPath, HOME: '/home/u' });
  expect(standard.CRAFT_SERVER_TOKEN).toBeUndefined();
});

test('restricted env is an allowlist: no ssh-agent, session bus, runtime dir, display, or GIT_*', () => {
  const restricted = buildCodexEnv(host, source, { restricted: true, tmpDir: '/tmp/craft-codex-abc' });
  for (const key of desktop) expect(restricted[key]).toBeUndefined();
  expect(restricted.CRAFT_SERVER_TOKEN).toBeUndefined();
  expect(restricted).toEqual({
    LANG: 'C.UTF-8', LC_ALL: 'C', SHELL: '/usr/bin/zsh', HTTPS_PROXY: 'http://proxy:3128', XDG_CONFIG_HOME: '/home/u/.config',
    TMPDIR: '/tmp/craft-codex-abc', HOME: '/home/u', CODEX_HOME: '/p/codex', PATH: expectedPath,
  });
  // Without a private dir the inherited TMPDIR is not passed either.
  expect(buildCodexEnv(host, source, { restricted: true }).TMPDIR).toBeUndefined();
  // A private TMPDIR overrides the inherited one in the standard profile too.
  expect(buildCodexEnv(host, source, { tmpDir: '/tmp/craft-codex-def' }).TMPDIR).toBe('/tmp/craft-codex-def');
});

test('#20: thread config hides CODEX_HOME from command envs; the app-server env keeps it', () => {
  // Codex 0.177.1 `shell_environment_policy.exclude`: the app-server needs the profile, its commands do not.
  expect(NATIVE_CODEX_THREAD_CONFIG).toEqual({ shell_environment_policy: { exclude: ['CODEX_HOME'] } });
  expect(Object.isFrozen(NATIVE_CODEX_THREAD_CONFIG.shell_environment_policy.exclude)).toBe(true);
  expect(buildCodexEnv(host, source).CODEX_HOME).toBe('/p/codex');
  expect(buildCodexEnv(host, source, { restricted: true }).CODEX_HOME).toBe('/p/codex');
});

test('#72: OAuth client credentials and release build secrets never reach Codex or its commands', () => {
  const withSecrets = {
    ...source,
    GOOGLE_OAUTH_CLIENT_SECRET: 'g', SLACK_OAUTH_CLIENT_ID: 's', MICROSOFT_OAUTH_CLIENT_ID: 'm', MICROSOFT_OAUTH_CLIENT_SECRET: 'm2',
    CSC_KEY_PASSWORD: 'c', APPLE_APP_SPECIFIC_PASSWORD: 'a', SENTRY_AUTH_TOKEN: 't',
    // Inside allowlisted families: still stripped.
    GIT_OAUTH_TOKEN: 'git', XDG_OAUTH_CLIENT_SECRET: 'xdg',
  };
  for (const env of [buildCodexEnv(host, withSecrets), buildCodexEnv(host, withSecrets, { restricted: true })]) {
    for (const key of Object.keys(withSecrets).filter(k => /OAUTH|CSC_|APPLE_|SENTRY_/.test(k))) expect(env[key]).toBeUndefined();
    expect(env.HOME).toBe('/home/u');
    expect(env.PATH).toBe(expectedPath);
  }
  expect(buildCodexEnv(host, withSecrets).GIT_DIR).toBe('/repo/.git');
});

test.skipIf(process.platform !== 'win32')('Windows keeps drive letters, spaces and the inherited Path', () => {
  const pathDirs = ['C:\\Program Files\\Muskeg Hub\\codex\\bin', 'C:\\Program Files\\Muskeg Hub\\codex\\codex-path'];
  const env = buildCodexEnv({ ...host, pathDirs }, { Path: 'C:\\Windows\\System32' });
  expect(env.PATH).toBe([...pathDirs, 'C:\\Windows\\System32'].join(';'));
});
