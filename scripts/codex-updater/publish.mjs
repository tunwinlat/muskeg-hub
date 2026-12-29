import { execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { compare, git, json, read, requireThat, stable } from '../pi-updater/common.mjs';
import { checkLock, checkPinScope, latest, manifestPath, manifestVersion, metadata, repo, updateManifest } from './common.mjs';

const baseBranch = 'main';
const sha = /^[a-f0-9]{40}$/;
const api = (path, data) => JSON.parse(execFileSync('gh', [
  'api', `repos/${repo}/${path}`, ...(data ? ['--method', 'POST', '--input', '-'] : []),
], { input: data && JSON.stringify(data), encoding: 'utf8', maxBuffer: 16 << 20 }));

export function mayPublish(env, event) {
  return env.GITHUB_REPOSITORY === repo && env.GITHUB_REF === `refs/heads/${baseBranch}`
    && event.repository?.full_name === repo && event.repository.default_branch === baseBranch
    && env.CODEX_UPDATER_PUBLISH === 'true'
    && (env.GITHUB_EVENT_NAME === 'schedule' || env.GITHUB_EVENT_NAME === 'workflow_dispatch'
      && [true, 'true'].includes(event.inputs?.publish));
}

export function touchesCodex(file) {
  const dependencyFile = [file.filename, file.previous_filename].some(path =>
    path === 'bun.lock' || /(^|\/)package\.json$/.test(path ?? ''));
  return dependencyFile && (!file.patch || /^[+-].*@openai\/codex/m.test(file.patch)
    || (file.patch.match(/^[+-]/gm)?.length ?? 0) < file.changes);
}

export function publicationState(pulls, ref, commit, { base, tree, branch }) {
  const prior = pulls.find(pull => pull.head?.ref === branch
    && (pull.head.repo?.full_name === repo || (!pull.head.repo && pull.head.label === `tunwinlat:${branch}`))
    && pull.base?.ref === baseBranch && pull.base.repo?.full_name === repo);
  if (prior) return { status: 'handled', number: prior.number };
  if (!ref) return { status: 'new' };
  requireThat(commit?.tree.sha === tree && commit.parents.length === 1 && commit.parents[0].sha === base,
    `Existing ${branch} has different content or base; review it manually`);
  return { status: 'retry' };
}

function pullHistory(branch) {
  const pulls = [];
  for (let page = 1; ; page++) {
    const batch = api(`pulls?head=tunwinlat:${encodeURIComponent(branch)}&base=main&state=all&per_page=100&page=${page}`);
    pulls.push(...batch);
    if (batch.length < 100) return pulls;
  }
}

function overlappingPull() {
  for (let page = 1; ; page++) {
    const pulls = api(`pulls?base=main&state=open&per_page=100&page=${page}`);
    for (const pull of pulls) {
      if (pull.head.repo?.full_name === repo && /^automation\/codex-/.test(pull.head.ref)) return pull.number;
      requireThat(Number.isSafeInteger(pull.number) && pull.number > 0, 'Invalid PR number');
      for (let filesPage = 1; ; filesPage++) {
        const files = api(`pulls/${pull.number}/files?per_page=100&page=${filesPage}`);
        if (files.some(touchesCodex) || filesPage === 30) return pull.number;
        if (files.length < 100) break;
      }
    }
    if (pulls.length < 100) return;
  }
}

function sameBase(base, version) {
  const head = api('git/ref/heads/main').object.sha;
  if (head === base) return true;
  requireThat(sha.test(head), 'Invalid default branch SHA');
  const current = manifestVersion(Buffer.from(api(`contents/${manifestPath}?ref=${head}`).content, 'base64').toString());
  requireThat(compare(current, version) >= 0, 'Default branch advanced; rerun against its current head');
  console.log(`No upgrade needed: main already pins Codex ${current}`);
  return false;
}

async function publish(path) {
  requireThat(mayPublish(process.env, json(process.env.GITHUB_EVENT_PATH)), 'Publication requires canonical main and explicit opt-in');
  const file = lstatSync(path);
  requireThat(file.isFile() && file.size <= 4 * 1024 * 1024, 'Invalid candidate artifact size or type');
  const { base, version, lockfile } = json(path);
  requireThat(typeof base === 'string' && sha.test(base) && base === process.env.GITHUB_SHA
    && base === git('rev-parse', 'HEAD').trim(), 'Candidate belongs to a different base');
  requireThat(typeof version === 'string' && stable.test(version) && typeof lockfile === 'string', 'Invalid candidate data');
  const previous = manifestVersion(read(manifestPath));
  requireThat(compare(version, previous) > 0, 'Candidate must upgrade the pin');
  if (!sameBase(base, version)) return;
  requireThat(await latest() === version, 'Candidate is no longer the agreed stable release');
  checkPinScope(base, read);
  checkLock(read('bun.lock'), lockfile, previous, version, await metadata(version));
  const open = overlappingPull();
  if (open) {
    console.log(`PR #${open} already touches Codex or needs manual review; keeping the candidate artifact`);
    return;
  }

  const branch = `automation/codex-${version}`;
  const prior = publicationState(pullHistory(branch), null, null, { branch });
  if (prior.status === 'handled') {
    console.log(`Draft already handled in PR #${prior.number}`);
    return;
  }
  const title = `chore: upgrade Codex to ${version}`;
  const blob = (path, bytes) => ({
    path, mode: '100644', type: 'blob',
    sha: api('git/blobs', { encoding: 'base64', content: Buffer.from(bytes).toString('base64') }).sha,
  });
  // Only these two known paths can be written. Candidate content is never executed.
  const tree = api('git/trees', {
    base_tree: api(`git/commits/${base}`).tree.sha,
    tree: [blob(manifestPath, updateManifest(read(manifestPath), version)), blob('bun.lock', lockfile)],
  }).sha;
  const refs = api(`git/matching-refs/heads/${branch}`);
  const existing = refs.find(ref => ref.ref === `refs/heads/${branch}`);
  const existingCommit = existing && api(`git/commits/${existing.object.sha}`);
  const state = publicationState(pullHistory(branch), existing, existingCommit, { base, tree, branch });
  if (state.status === 'handled') {
    console.log(`Draft already handled in PR #${state.number}`);
    return;
  }
  if (!sameBase(base, version)) return;
  let head = existing?.object.sha;
  if (state.status === 'new') {
    head = api('git/commits', {
      message: title + '\n\nCo-Authored-By: Muskeg Hub <noreply@pocotech.ca>', tree, parents: [base],
    }).sha;
    if (!sameBase(base, version)) return;
    api('git/refs', { ref: `refs/heads/${branch}`, sha: head });
  }
  requireThat(api(`git/ref/heads/${branch}`).object.sha === head, 'Automation branch changed before draft creation');
  if (!sameBase(base, version)) return;
  try {
    const pull = api('pulls', {
      title, head: branch, base: baseBranch, draft: true,
      body: `Updates the exact Codex pin from ${previous} to ${version} and refreshes its Bun lock resolutions.\n\n`
        + `Validation run: https://github.com/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}\n\n`
        + 'Approve pull-request workflow runs from the PR page if GitHub requests approval.',
    });
    console.log(pull.html_url);
  } catch {
    throw new Error(`Draft creation failed. Review Actions PR policy and repository rules. A rerun can reuse the exact ${branch} branch.`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  publish(process.argv[2]).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
