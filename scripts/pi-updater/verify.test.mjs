import { execFileSync } from 'node:child_process';
import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changes, checkLock, checkLockTransition, git, json, pins, read, registry, sdk, trackedManifests } from './common.mjs';
import { candidateVersion, checkPatch, validateMetadata, verifyInstalledPatch, writeHandoff } from './verify.mjs';

const tagged = (...versions) => Object.fromEntries(sdk.map((name, index) => [
  name, { 'dist-tags': { latest: versions[index] ?? versions[0] } },
]));
const digest = 'sha512-' + 'A'.repeat(86) + '==';
const manifest = {
  name: sdk[1], version: '1.11.0', engines: { node: '>=22.19.0' },
  dist: { tarball: `${registry}/${sdk[1]}/-/pi-agent-core-1.11.0.tgz`, integrity: digest },
  dependencies: { [sdk[0]]: '1.11.0' },
};

test('aligned current or older npm latest is a no-op', () => {
  expect(candidateVersion(tagged('1.9.0'), '1.9.0')).toBe('1.9.0');
  expect(candidateVersion(tagged('1.8.0'), '1.9.0')).toBe('1.9.0');
  expect(candidateVersion(tagged('1.11.0'), '1.9.0')).toBe('1.11.0');
});

test('mismatched and prerelease tags fail closed', () => {
  expect(() => candidateVersion(tagged('1.11.0', '1.10.0'), '1.9.0')).toThrow('tags disagree');
  expect(() => candidateVersion(tagged('2.0.0-rc.1'), '1.9.0')).toThrow('exact stable');
});

test('invalid npm integrity, unsupported engine floors, and unaligned internal dependencies are refused', () => {
  const validate = value => validateMetadata(sdk[1], '1.11.0', value);
  expect(validate(manifest)).toBe(manifest);
  expect(() => validate({ ...manifest, engines: { node: '>=24' } })).toThrow('supported floor');
  expect(() => validate({ ...manifest, engines: { node: '>=22', bun: '>=1.4' } })).toThrow('supported floor');
  expect(() => validate({ ...manifest, dist: { ...manifest.dist, integrity: 'sha512-invalid' } })).toThrow('SHA-512');
  expect(() => validate({ ...manifest, dependencies: { [sdk[0]]: '^1.11.0' } })).toThrow('Unaligned SDK dependency');
});

test('a patch is accepted only when applicable and its installed additions are present', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-patch-test-'));
  mkdirSync(join(root, 'dist'));
  const source = join(root, 'dist', 'agent.js');
  const patch = join(root, 'test.patch');
  writeFileSync(patch, [
    'diff --git a/dist/agent.js b/dist/agent.js',
    '--- a/dist/agent.js',
    '+++ b/dist/agent.js',
    '@@ -1 +1 @@',
    '-upstream',
    '+local marker',
    '',
  ].join('\n'));
  writeFileSync(source, 'upstream\n');
  expect(checkPatch(root, patch).status).toBe(0);
  expect(() => verifyInstalledPatch(root, { 'dist/agent.js': ['local marker'] })).toThrow('marker missing');
  writeFileSync(source, 'changed upstream\n');
  expect(checkPatch(root, patch).status).not.toBe(0);
  writeFileSync(source, 'local marker');
  expect(() => verifyInstalledPatch(root, { 'dist/agent.js': ['local marker'] })).not.toThrow();
});

test('publication data cannot change workspace scripts or introduce external lock resolutions', () => {
  const before = { workspaces: { '': { dependencies: { [sdk[0]]: '1.9.0' } } }, packages: {} };
  const after = structuredClone(before);
  after.workspaces[''].dependencies[sdk[0]] = '1.11.0';
  after.packages[sdk[0]] = [sdk[0] + '@1.11.0', '', {}, digest];
  expect(() => checkLockTransition(before, after)).not.toThrow();
  after.packages.external = ['external@https://example.com/package.tgz', '', {}, digest];
  expect(() => checkLockTransition(before, after)).toThrow('integrity-pinned npm package');
  delete after.packages.external;
  after.workspaces[''].scripts = { postinstall: 'example' };
  expect(() => checkLockTransition(before, after)).toThrow('workspace pin changes');
});

test('patch migrations support the two-patch baseline and require the Pi AI patch from 1.11.0', () => {
  const [ai, core, coding] = sdk;
  const path = (name, version) => `patches/${name.replace('/', '%2F')}@${version}.patch`;
  const fixture = (version, names) => ({
    'package.json': {
      patchedDependencies: {
        'unrelated@1.0.0': 'patches/unrelated.patch',
        ...Object.fromEntries(names.map(name => [`${name}@${version}`, path(name, version)])),
      },
    },
  });
  for (const [from, to, names] of [['1.9.0', '1.9.1', [core, coding]], ['1.11.0', '1.12.0', sdk]]) {
    const manifests = fixture(from, names);
    const migration = changes(manifests, from, to);
    expect(migration.manifests).toEqual(fixture(to, names));
    expect(migration.patches).toEqual(Object.fromEntries(names.map(name => [
      path(name, from), { name, newPath: path(name, to) },
    ])));
    expect(changes(manifests, from, from).manifests).toEqual({});
  }
  const missing = fixture('1.11.0', [core, coding]);
  expect(() => changes(missing, '1.11.0', '1.12.0')).toThrow(`missing required Pi patch for ${ai}`);
  const lock = {
    workspaces: {},
    packages: Object.fromEntries(sdk.map(name => [name, [`${name}@1.11.0`, '', {}, digest]])),
    patchedDependencies: missing['package.json'].patchedDependencies,
  };
  expect(() => checkLock(lock, missing, '1.11.0')).toThrow(`missing required Pi patch for ${ai}`);
  const stale = fixture('1.11.0', sdk);
  stale['package.json'].patchedDependencies[`${ai}@1.9.0`] = path(ai, '1.9.0');
  expect(() => changes(stale, '1.11.0', '1.12.0')).toThrow('unexpected Pi patch registration');
});

test('manual handoff applies to the exact base and preserves every registered Pi patch byte for byte', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-handoff-test-'));
  const artifact = join(root, 'artifact');
  const base = git('rev-parse', 'HEAD').trim();
  const manifests = Object.fromEntries(trackedManifests().map(path => [path, json(path)]));
  const current = pins(manifests);
  const [major, minor, patch] = current.split('.').map(Number);
  const future = `${major}.${minor}.${patch + 1}`;
  const migration = changes(manifests, current, future);
  const registrations = manifests['package.json'].patchedDependencies;
  const paths = sdk.map(name => registrations[`${name}@${current}`]).filter(Boolean);
  expect(Object.keys(migration.patches).sort()).toEqual(paths.sort());
  const archive = join(root, 'source.tar');
  execFileSync('git', ['archive', '--output', archive, base, '--', 'bun.lock', ...Object.keys(migration.manifests), ...paths]);
  execFileSync('tar', ['-xf', archive, '-C', root]);
  writeHandoff(artifact, base, future, read('bun.lock'), migration);
  execFileSync('git', ['apply', join(artifact, 'pi-sdk.patch')], { cwd: root });
  for (const path of paths) {
    const newPath = path.replace(`@${current}.patch`, `@${future}.patch`);
    expect(readFileSync(join(root, newPath))).toEqual(execFileSync('git', ['show', base + ':' + path]));
    expect(() => readFileSync(join(root, path))).toThrow();
  }
  expect(json(join(root, 'package.json'))).toEqual(migration.manifests['package.json']);
});
