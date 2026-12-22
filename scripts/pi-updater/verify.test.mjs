import { execFileSync } from 'node:child_process';
import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkLockTransition, registry, sdk } from './common.mjs';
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

test("manual handoff applies to the exact base and preserves the patch bytes", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-handoff-test-"));
  const artifact = join(root, "artifact");
  execFileSync("git", ["archive", "--output", join(root, "source.tar"), "HEAD"]);
  execFileSync("tar", ["-xf", join(root, "source.tar"), "-C", root]);
  const base = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const oldPath = Object.values(manifest.patchedDependencies).find(path => path.includes("pi-agent-core@"));
  const newPath = oldPath.replace(/@[\d.]+\.patch$/, "@2.0.0.patch");
  const lockfile = readFileSync(join(root, "bun.lock"), "utf8");
  writeHandoff(artifact, base, "2.0.0", lockfile, {
    manifests: { "package.json": { ...manifest, description: "Synthetic Pi handoff" } },
    patches: { [oldPath]: { newPath } },
  });
  execFileSync("git", ["apply", join(artifact, "pi-sdk.patch")], { cwd: root });
  expect(readFileSync(join(root, newPath))).toEqual(execFileSync("git", ["show", base + ":" + oldPath]));
  expect(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).description).toBe("Synthetic Pi handoff");
});
