import { isDeepStrictEqual } from 'node:util';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { compare, git, parseLock, read, requireThat } from '../pi-updater/common.mjs';
import { checkLock, checkPinScope, checkStableRelease, latest, manifestPath, manifestVersion, metadata, updateManifest, verifyTarballs } from './common.mjs';
import { hostedPRContext, requireHostedVM, useQualifiedVM } from './vm-selection.mjs';

const run = (program, args) => execFileSync(program, args, { stdio: 'inherit' });
const [mode, destination, pullBase] = process.argv.slice(2);
requireThat(['dry-run', 'pull-request'].includes(mode), 'Expected dry-run or pull-request');
const base = git('rev-parse', mode === 'pull-request' ? pullBase : 'HEAD').trim();
const baseline = path => git('show', `${base}:${path}`);
checkPinScope(base, baseline);
const previous = manifestVersion(baseline(manifestPath));
const committed = manifestVersion(read(manifestPath));
const version = mode === 'pull-request' ? committed : await latest();
requireHostedVM(mode, previous, version);
if (mode === 'dry-run') {
  requireThat(git('status', '--porcelain', '--untracked-files=no') === '', 'Use a clean disposable checkout');
}
if (compare(version, previous) <= 0) {
  requireThat(mode !== 'pull-request' || version === previous, 'Codex pin downgrade requires manual review');
  if (mode === 'pull-request') {
    checkPinScope('HEAD', read);
    const records = await metadata(version);
    // Unrelated lock changes can coexist if the Codex entries themselves remain identical.
    const select = text => {
      const lock = parseLock(text);
      const relevant = entries => Object.fromEntries(Object.entries(entries).filter(([key, entry]) =>
        key.includes('@openai/codex') || (Array.isArray(entry) && entry[0]?.startsWith('@openai/codex@'))));
      return {
        packages: relevant(lock.packages),
        workspaces: Object.fromEntries(Object.entries(lock.workspaces).flatMap(([path, workspace]) =>
          Object.entries(workspace).filter(([, values]) => values && typeof values === 'object')
            .map(([section, values]) => [path + ':' + section, relevant(values)])
            .filter(([, values]) => Object.keys(values).length))),
        patches: relevant(lock.patchedDependencies ?? {}),
      };
    };
    requireThat(isDeepStrictEqual(select(read('bun.lock')), select(baseline('bun.lock'))),
      'Unexpected Codex lock change without a pin bump');
    checkLock(baseline('bun.lock'), baseline('bun.lock'), version, version, records);
  }
  console.log(`No Codex upgrade (${previous}; checked ${version})`);
  process.exit(0);
}
if (mode === 'pull-request') await checkStableRelease(version);
const records = await metadata(version);
const manifest = updateManifest(baseline(manifestPath), version);
if (mode === 'dry-run') {
  writeFileSync(manifestPath, manifest);
  run('bun', ['install', '--lockfile-only', '--ignore-scripts', '--registry', 'https://registry.npmjs.org']);
} else {
  checkPinScope('HEAD', read);
  requireThat(read(manifestPath) === manifest, 'Shared manifest changed outside the Codex pin');
}
const lockfile = read('bun.lock');
checkLock(baseline('bun.lock'), lockfile, previous, version, records);
await verifyTarballs(records);
if (process.env.CODEX_UPDATER_VM_HARNESS) {
  requireThat(useQualifiedVM(mode, previous, version, hostedPRContext()), 'The qualified VM is not approved for this verification');
  run('bash', ['scripts/codex-updater/run-qualified-vm.sh', process.env.CODEX_UPDATER_VM_HARNESS]);
} else {
  run('bun', ['install', '--frozen-lockfile', '--ignore-scripts', '--registry', 'https://registry.npmjs.org']);
  run('bash', ['scripts/codex-updater/compatibility.sh', version]);
}
console.log(`Verified Codex ${previous} → ${version} on ${base}`);
if (mode === 'dry-run') {
  const directory = resolve(destination);
  mkdirSync(directory, { recursive: true });
  writeFileSync(resolve(directory, 'candidate.json'), JSON.stringify({ base, version, lockfile }));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'candidate=true\n');
}
