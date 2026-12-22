import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { changes, checkLock, checkLockTransition, compare, git, json, parseLock, pins, read, registry,
  requireThat, stable, trackedManifests } from './common.mjs';

// This job runs only code from the trusted default branch. Candidate files are data.
const repo = 'tunwinlat/muskeg-hub';
const baseBranch = 'main';
const api = (path, data) => JSON.parse(execFileSync('gh', [
  'api', `repos/${repo}/${path}`, ...(data ? ['--method', 'POST', '--input', '-'] : []),
], { input: data && JSON.stringify(data), encoding: 'utf8', maxBuffer: 8 << 20 }));

async function publish() {
  requireThat(process.env.GITHUB_REPOSITORY === repo && process.env.GITHUB_REF === `refs/heads/${baseBranch}`
    && ['schedule', 'workflow_dispatch'].includes(process.env.GITHUB_EVENT_NAME),
  'Pi publication requires a schedule or dispatch on the canonical default branch');
  const event = json(process.env.GITHUB_EVENT_PATH);
  requireThat(process.env.PI_SDK_UPDATER_PUBLISH === 'true' && !event.repository.fork && event.repository.default_branch === baseBranch
    && (process.env.GITHUB_EVENT_NAME === 'schedule' || event.inputs?.publish === 'true' || event.inputs?.publish === true),
  'Run lacks explicit publication authority');

  const path = process.argv[2];
  const file = lstatSync(path);
  requireThat(file.isFile() && file.size <= 4 * 1024 * 1024, 'Invalid candidate artifact size or type');
  const { base, version, lockfile } = json(path);
  requireThat(base === process.env.GITHUB_SHA && base === git('rev-parse', 'HEAD').trim(), 'Candidate belongs to a different base');
  requireThat(typeof version === 'string' && stable.test(version) && typeof lockfile === 'string', 'Invalid candidate version or lockfile');
  const manifests = Object.fromEntries(trackedManifests().map(file => [file, json(file)]));
  const previous = pins(manifests);
  requireThat(compare(version, previous) > 0, 'Candidate must upgrade the SDK');
  const migration = changes(manifests, previous, version);
  const baseline = parseLock(read('bun.lock'));
  const candidate = parseLock(lockfile);
  checkLockTransition(baseline, candidate);
  checkLock(candidate, { ...manifests, ...migration.manifests }, version);
  for (let page = 1; ; page++) {
    const pulls = api(`pulls?state=open&per_page=100&page=${page}`);
    for (const pull of pulls) {
      let possibleUpgrade = /(?:^|[^a-z])pi[- /_]+(?:sdk|upgrade|update|agent|ai)|automation\/pi-sdk/i.test(`${pull.title} ${pull.head.ref}`);
      for (let filesPage = 1; !possibleUpgrade; filesPage++) {
        const files = api(`pulls/${pull.number}/files?per_page=100&page=${filesPage}`);
        possibleUpgrade = files.some(file => {
          const paths = [file.filename, file.previous_filename].filter(Boolean);
          return paths.some(path => /^patches\/@earendil-works%2Fpi-/.test(path)
            || (path === 'bun.lock' || /(^|\/)package\.json$/.test(path))
            && (!file.patch || /^[+-].*@earendil-works\/pi-/m.test(file.patch)));
        });
        if (files.length < 100) break;
        if (filesPage === 30) possibleUpgrade = true; // REST truncates very large PR file lists.
      }
      if (possibleUpgrade) {
        console.log(`Open PR #${pull.number} may already upgrade Pi. Keeping the candidate artifact for review.`);
        return;
      }
    }
    if (pulls.length < 100) break;
  }

  const head = () => api(`git/ref/heads/${baseBranch}`).object.sha;
  requireThat(head() === base, 'Default branch advanced; rerun the updater against its current head');
  // Recheck the immutable tarball integrity of every new registry identity. No downloads are executed.
  const known = new Set(Object.values(baseline.packages).map(entry => JSON.stringify(entry)));
  for (const entry of Object.values(candidate.packages)) {
    const [id, , info, integrity] = entry;
    if (known.has(JSON.stringify(entry))) continue;
    const split = id.lastIndexOf("@");
    const name = id.slice(0, split);
    const version = id.slice(split + 1);
    const response = await fetch(registry + "/" + encodeURIComponent(name) + "/" + encodeURIComponent(version),
      { redirect: "error", signal: AbortSignal.timeout(20_000) });
    requireThat(response.ok, "Registry metadata unavailable for " + id);
    const metadata = await response.json();
    requireThat(metadata.name === name && metadata.version === version && metadata.dist?.integrity === integrity,
      "Registry identity or integrity mismatch for " + id);
    const registryFields = {
      dependencies: metadata.dependencies,
      optionalDependencies: metadata.optionalDependencies,
      peerDependencies: metadata.peerDependencies,
      optionalPeers: Object.keys(metadata.peerDependenciesMeta ?? {}).filter(key => metadata.peerDependenciesMeta[key].optional),
      os: metadata.os,
      cpu: metadata.cpu,
      libc: metadata.libc,
      bin: metadata.bin,
      bundled: metadata.bundleDependencies ?? metadata.bundledDependencies,
    };
    for (const [key, value] of Object.entries(info)) {
      const reference = registryFields[key];
      const matches = Array.isArray(value) && Array.isArray(reference)
        ? value.every(item => reference.includes(item))
        : value && typeof value === "object" && reference && typeof reference === "object"
          ? Object.entries(value).every(([name, spec]) => isDeepStrictEqual(reference[name], spec))
          : isDeepStrictEqual(value, reference);
      requireThat(Object.hasOwn(registryFields, key) && matches, "Registry lock data differs for " + id + ": " + key);
    }
    known.add(JSON.stringify(entry));
  }
  requireThat(head() === base, 'Default branch advanced during candidate verification; rerun the updater');
  const baseTree = api(`git/commits/${base}`).tree.sha;
  const blob = (path, bytes) => ({
    path, mode: '100644', type: 'blob',
    sha: api('git/blobs', { encoding: 'base64', content: Buffer.from(bytes).toString('base64') }).sha,
  });
  const tree = Object.entries(migration.manifests).map(([path, manifest]) => blob(path, JSON.stringify(manifest, null, 2) + '\n'));
  tree.push(blob('bun.lock', lockfile));
  for (const [oldPath, { newPath }] of Object.entries(migration.patches)) {
    tree.push({ path: oldPath, mode: '100644', type: 'blob', sha: null }, blob(newPath, readFileSync(oldPath)));
  }
  const title = `chore: upgrade Pi SDK to ${version}`;
  const builtTree = api('git/trees', { base_tree: baseTree, tree }).sha;
  const commit = api('git/commits', {
    message: title + '\n\nCo-Authored-By: Muskeg Hub <noreply@pocotech.ca>', tree: builtTree, parents: [base],
  }).sha;
  requireThat(head() === base, 'Default branch advanced during publication; rerun the updater');
  const branch = `automation/pi-sdk-${version}`;
  // create-ref fails on any existing branch, including a branch left by a previous PR rejection.
  api('git/refs', { ref: `refs/heads/${branch}`, sha: commit });
  try {
    const pull = api('pulls', {
      title, head: branch, base: baseBranch, draft: true,
      body: `Aligns the Pi SDK from ${previous} to ${version}, retains the versioned patch bytes, and refreshes the Bun lock.\n\n`
        + `Candidate checks: https://github.com/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}\n\n`
        + 'Approve the pull-request workflow runs from the PR page if GitHub requests it. Review the dependency changes before marking ready.',
    });
    console.log(pull.html_url);
  } catch (error) {
    throw new Error(`PR creation failed. Check Actions PR-creation policy and rules. Review the existing ${branch} branch and open the draft manually if appropriate.`, { cause: error });
  }
}

publish().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
