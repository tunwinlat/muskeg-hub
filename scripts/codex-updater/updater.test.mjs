import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseLock, read } from '../pi-updater/common.mjs';
import { agreedVersion, checkLock, manifestPath, manifestVersion, name, platforms, repo, updateManifest, verifyTarballs } from './common.mjs';
import { mayPublish, publicationState, touchesCodex } from './publish.mjs';
import { hostedPRContext, requireHostedVM, useQualifiedVM } from './vm-selection.mjs';

test('qualified VM is limited to the reviewed canonical PR and exact transition', () => {
  const context = { repository: 'tunwinlat/muskeg-hub', number: 261 };
  assert.equal(useQualifiedVM('pull-request', '0.177.1', '0.180.0', context), true);
  for (const [mode, previous, version] of [
    ['dry-run', '0.177.1', '0.180.0'],
    ['pull-request', '0.180.0', '0.180.0'],
    ['pull-request', '0.181.0', '0.180.0'],
    ['pull-request', '0.177.0', '0.180.0'],
    ['pull-request', '0.177.1', '0.181.0'],
  ]) assert.equal(useQualifiedVM(mode, previous, version, context), false);
  assert.equal(useQualifiedVM('pull-request', '0.177.1', '0.180.0', { ...context, number: 262 }), false);
  assert.equal(useQualifiedVM('pull-request', '0.177.1', '0.180.0', { ...context, repository: 'other/fork' }), false);
  const verify = read('scripts/codex-updater/verify.mjs');
  assert.ok(verify.indexOf('await verifyTarballs(records)') < verify.indexOf('run-qualified-vm.sh'));
  assert.ok(verify.indexOf('requireHostedVM(mode, previous, version)') < verify.indexOf('if (process.env.CODEX_UPDATER_VM_HARNESS)'));
  assert.match(verify, /useQualifiedVM\(mode, previous, version, hostedPRContext\(\)\)/);
  const hosted = { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'pull_request', GITHUB_REPOSITORY: 'tunwinlat/muskeg-hub', GITHUB_EVENT_PATH: '/fixture' };
  const event261 = () => '{"number":261}';
  assert.deepEqual(hostedPRContext(hosted, event261), context);
  assert.throws(() => hostedPRContext(hosted, () => '{"number":true}'), /Invalid hosted/);
  assert.throws(() => requireHostedVM('pull-request', '0.177.1', '0.180.0', hosted, event261), /harness is required/);
  assert.doesNotThrow(() => requireHostedVM('pull-request', '0.177.1', '0.180.0', { ...hosted, CODEX_UPDATER_VM_HARNESS: '/fixture' }, event261));
  assert.doesNotThrow(() => requireHostedVM('pull-request', '0.177.1', '0.180.0', {}));
  assert.doesNotThrow(() => requireHostedVM('pull-request', '0.177.1', '0.181.0', hosted, event261));
  assert.doesNotThrow(() => requireHostedVM('pull-request', '0.177.1', '0.180.0', hosted, () => '{"number":262}'));
});

test('all seven tarball digests must match before qualification', async () => {
  const previousFetch = globalThis.fetch;
  const data = Buffer.from('synthetic tarball');
  const integrity = 'sha512-' + createHash('sha512').update(data).digest('base64');
  const records = Array.from({ length: 7 }, (_, index) => ({ url: `https://example.invalid/${index}`, entry: [null, null, null, integrity] }));
  let calls = 0;
  try {
    globalThis.fetch = async () => { calls++; return new Response(data); };
    await verifyTarballs(records);
    assert.equal(calls, 7);
    const altered = structuredClone(records);
    altered[6].entry[3] = 'sha512-' + 'A'.repeat(86) + '==';
    await assert.rejects(verifyTarballs(altered), /Tarball integrity mismatch/);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('qualified VM wrapper rejects untrusted or incomplete contexts before launch', () => {
  const base = { PATH: '/usr/bin:/bin', GITHUB_WORKSPACE: process.cwd(), RUNNER_TEMP: tmpdir(), GITHUB_SHA: 'a'.repeat(40) };
  for (const env of [base, { ...base, GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'schedule' },
    { ...base, GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'pull_request', GITHUB_SHA: 'not-a-sha' },
    { ...base, GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'pull_request' }]) {
    const result = spawnSync('/usr/bin/bash', ['scripts/codex-updater/run-qualified-vm.sh', '/nonexistent-qa-harness'], { env, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
  }
  const directory = mkdtempSync(join(tmpdir(), 'codex-pr-event-'));
  try {
    const eventPath = join(directory, 'event.json');
    const env = { ...base, GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_REPOSITORY: 'tunwinlat/muskeg-hub', GITHUB_EVENT_PATH: eventPath };
    writeFileSync(eventPath, '{"number":262}');
    const other = spawnSync('/usr/bin/bash', ['scripts/codex-updater/run-qualified-vm.sh', '/nonexistent-qa-harness'], { env, encoding: 'utf8' });
    assert.notEqual(other.status, 0);
    assert.equal(other.stderr, '');
    writeFileSync(eventPath, '{"number":261}');
    const selected = spawnSync('/usr/bin/bash', ['scripts/codex-updater/run-qualified-vm.sh', '/nonexistent-qa-harness'], { env, encoding: 'utf8' });
    assert.notEqual(selected.status, 0);
    assert.match(selected.stderr, /realpath/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('reviewed source admission permits only the nine named paths', () => {
  const wrapper = read('scripts/codex-updater/run-qualified-vm.sh');
  const body = wrapper.split('  case "$path" in\n')[1].split('  esac\n')[0];
  const script = 'path="$1"\ncase "$path" in\n' + body + 'esac\n';
  const allowed = [
    '.github/workflows/codex-updater.yml', '.github/workflows/thin-client-proxy.yml', 'docs/codex-updater.md',
    'scripts/codex-updater/updater.test.mjs', 'scripts/codex-updater/verify.mjs',
    'scripts/codex-updater/run-qualified-vm.sh', 'scripts/codex-updater/vm-receipt-test.py',
    'scripts/codex-updater/vm-receipt.py', 'scripts/codex-updater/vm-selection.mjs',
  ];
  for (const path of allowed) {
    assert.equal(spawnSync('/usr/bin/bash', ['-c', script, 'fixture', path]).status, 0, path);
  }
  for (const path of ['scripts/codex-updater/compatibility.sh',
    'packages/shared/src/agent/backend/codex/credential-sandbox.test.ts',
    'scripts/codex-updater/vm-receipt.py.extra', '.github/workflows/other.yml', 'bun.lock']) {
    assert.notEqual(spawnSync('/usr/bin/bash', ['-c', script, 'fixture', path]).status, 0, path);
  }
  assert.match(wrapper, /merge-tree --write-tree/);
  assert.match(wrapper, /de51b7ecfdc61f673fc784bdb6b28279fc3366a2 aaf5e2f50a771487543f72a2d4d22d70d4f6bf4b/);
});

test('workflow verification opts scheduled runs in without changing PR or manual runs', () => {
  const workflow = read('.github/workflows/codex-updater.yml');
  const verify = workflow.split('\n  verify:\n')[1].split('\n  publish:\n')[0];
  assert.match(verify, /\n    if: github\.event_name != 'schedule' \|\| vars\.CODEX_UPDATER_SCHEDULE == 'true'\n/);
  for (const [event, setting, expected] of [
    ['schedule', '', false], ['schedule', 'false', false], ['schedule', 'true', true],
    ['pull_request', '', true], ['workflow_dispatch', '', true],
  ]) assert.equal(event !== 'schedule' || setting === 'true', expected);
  const publish = workflow.split('\n  publish:\n')[1];
  assert.match(publish, /vars\.CODEX_UPDATER_PUBLISH == 'true'/);
  assert.match(publish, /needs: verify/);
  assert.match(publish, /needs\.verify\.outputs\.candidate == 'true'/);
});

test('release discovery requires the same exact stable version from both sources', () => {
  const npm = { name, version: '0.180.0' };
  const release = { tag_name: 'rust-v0.180.0', draft: false, prerelease: false };
  assert.equal(agreedVersion(npm, release), '0.180.0');
  for (const invalid of [
    { ...release, tag_name: 'rust-v0.181.0' },
    { ...release, draft: true },
    { ...release, prerelease: true },
  ]) assert.throws(() => agreedVersion(npm, invalid), /disagree/);
  assert.throws(() => agreedVersion({ ...npm, version: '0.180.0-alpha.1' }, release), /disagree/);
});

test('manifest update changes only the exact Codex pin', () => {
  const before = read(manifestPath);
  const version = manifestVersion(before);
  const after = updateManifest(before, '0.999.0');
  assert.equal(manifestVersion(after), '0.999.0');
  assert.equal(updateManifest(after, version), before);
  assert.throws(() => manifestVersion(after.replace('0.999.0', '^0.999.0')), /exact stable/);
});

test('lock admits exactly one workspace pin and seven npm resolutions', () => {
  const before = read('bun.lock');
  const previous = manifestVersion(read(manifestPath));
  const version = '0.999.0';
  const selected = [name, ...platforms.map(platform => name + '-' + platform)];
  const updated = before.split('\n').map(line => {
    if (line === `        "${name}": "${previous}",`) return `        "${name}": "${version}",`;
    if (!selected.some(key => line.startsWith(`    "${key}":`))) return line;
    return line.replaceAll(`@${previous}`, `@${version}`).replace(/sha512-[A-Za-z0-9+/]+=+/, 'sha512-' + 'A'.repeat(86) + '==');
  }).join('\n');
  const records = selected.map(key => ({ entry: parseLock(updated).packages[key] }));
  checkLock(before, updated, previous, version, records);
  for (const tampered of [
    updated.replace('"lockfileVersion": 1', '"lockfileVersion": 0'),
    updated.replace('"os": "win32"', '"os": "linux"'),
    updated.replace('    "@openai/codex": [', '    "@openai/codex": null,\n    "@openai/codex": ['),
    updated.replace(/    "@openai\/codex-linux-arm64": \[.*\n/, ''),
    updated.replace('"@openai/codex@0.999.0-darwin-x64", ""', '"@openai/codex@0.999.0-darwin-x64", "https://example.com/file"'),
    updated.replace('sha512-' + 'A'.repeat(86), 'sha512-B' + 'A'.repeat(85)),
    updated + '\n',
  ]) assert.throws(() => checkLock(before, tampered, previous, version, records), /Bun lock changed/);
  const inconsistent = structuredClone(records);
  inconsistent[1].entry[2].os = 'linux';
  assert.throws(() => checkLock(before, updated, previous, version, inconsistent), /differs from npm/);
});

test('only explicitly opted-in canonical main publication is allowed', () => {
  const env = { GITHUB_REPOSITORY: repo, GITHUB_REF: 'refs/heads/main',
    GITHUB_EVENT_NAME: 'schedule', CODEX_UPDATER_PUBLISH: 'true' };
  // The canonical repository is itself a GitHub fork.
  const event = { repository: { full_name: repo, default_branch: 'main', fork: true } };
  assert.equal(mayPublish(env, event), true);
  for (const invalid of [
    { GITHUB_REPOSITORY: 'example/muskeg-hub' },
    { GITHUB_REF: 'refs/pull/1/merge' },
    { GITHUB_EVENT_NAME: 'pull_request' },
    { GITHUB_EVENT_NAME: 'workflow_dispatch' },
    { CODEX_UPDATER_PUBLISH: 'false' },
  ]) assert.equal(mayPublish({ ...env, ...invalid }, event), false);
  assert.equal(mayPublish({ ...env, GITHUB_EVENT_NAME: 'workflow_dispatch' }, { ...event, inputs: { publish: 'true' } }), true);
  assert.equal(mayPublish(env, { repository: { ...event.repository, default_branch: 'other' } }), false);
});

test('open manual Codex changes and opaque dependency changes block duplicate drafts', () => {
  assert.equal(touchesCodex({ filename: manifestPath, patch: '+    "@openai/codex": "0.180.0",' }), true);
  assert.equal(touchesCodex({ filename: 'bun.lock', patch: '-    "@openai/codex-linux-x64": []' }), true);
  assert.equal(touchesCodex({ filename: 'bun.lock' }), true);
  assert.equal(touchesCodex({ filename: 'bun.lock', changes: 20, patch: '+    "other-package": []' }), true);
  assert.equal(touchesCodex({ filename: 'bun.lock', patch: '+    "other-package": []' }), false);
  assert.equal(touchesCodex({ filename: 'README.md', patch: '+@openai/codex' }), false);
});

test('closed PR history blocks ref creation even after the branch is deleted', () => {
  const branch = 'automation/codex-0.180.0';
  const pull = { number: 42, state: 'closed', head: { ref: branch, label: `tunwinlat:${branch}`, repo: null },
    base: { ref: 'main', repo: { full_name: repo } } };
  assert.deepEqual(publicationState([pull], null, null, { branch }), { status: 'handled', number: 42 });
  assert.deepEqual(publicationState([
    { ...pull, head: { ...pull.head, repo: { full_name: 'elsewhere/fork' } } },
    { ...pull, base: { ...pull.base, ref: 'other' } },
  ], null, null, { branch }), { status: 'new' });
});

test('publication retries only an orphan ref with the exact validated tree and parent', () => {
  const branch = 'automation/codex-0.180.0';
  const ref = { ref: `refs/heads/${branch}` };
  const expected = { branch, tree: 'tree', base: 'base' };
  const commit = { tree: { sha: 'tree' }, parents: [{ sha: 'base' }] };
  assert.deepEqual(publicationState([], ref, commit, expected), { status: 'retry' });
  assert.throws(() => publicationState([], ref, { ...commit, parents: [{ sha: 'other' }] }, expected), /different content or base/);
  assert.throws(() => publicationState([], ref, { ...commit, tree: { sha: 'other' } }, expected), /different content or base/);
});
