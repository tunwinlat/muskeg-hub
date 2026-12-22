import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changes, git, isPi, json, parseLock, pins, read, sections, trackedManifests } from './common.mjs';

function run({ scenario, enabled = true, ref = 'refs/heads/main', staleArtifact = false, missingPatch = false }) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-publish-test-'));
  const base = git('rev-parse', 'HEAD').trim();
  const manifests = Object.fromEntries(trackedManifests().map(path => [path, json(path)]));
  const from = pins(manifests);
  const [major, minor, patch] = from.split('.').map(Number);
  const version = `${major}.${minor}.${patch + 1}`;
  const lock = parseLock(read('bun.lock'));
  lock.patchedDependencies = changes(manifests, from, version).manifests['package.json'].patchedDependencies;
  if (missingPatch) {
    const patchKey = Object.keys(lock.patchedDependencies).find(key => isPi(key));
    delete lock.patchedDependencies[patchKey];
  }
  for (const workspace of Object.values(lock.workspaces)) {
    for (const section of sections) {
      for (const name of Object.keys(workspace[section] ?? {})) {
        if (isPi(name)) workspace[section][name] = version;
      }
    }
  }
  for (const entry of Object.values(lock.packages)) {
    if (!isPi(entry[0])) continue;
    entry[0] = entry[0].replace(new RegExp('@' + from.replaceAll('.', '\\.') + '$'), '@' + version);
    for (const section of sections) {
      for (const name of Object.keys(entry[2]?.[section] ?? {})) {
        if (isPi(name)) entry[2][section][name] = version;
      }
    }
  }
  const candidate = join(dir, 'candidate.json');
  const event = join(dir, 'event.json');
  const log = join(dir, 'requests');
  const offline = join(dir, 'offline.mjs');
  writeFileSync(candidate, JSON.stringify({ base: staleArtifact ? 'old-sha' : base, version, lockfile: JSON.stringify(lock) }));
  writeFileSync(event, JSON.stringify({ repository: { default_branch: 'main', fork: false }, inputs: { publish: true } }));
  writeFileSync(offline, 'globalThis.fetch = () => { throw new Error("Unexpected network read"); };\n');
  writeFileSync(join(dir, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs');
const [api, path, ...options] = process.argv.slice(2);
fs.appendFileSync(process.env.REQUESTS, JSON.stringify({ path, options }) + '\\n');
if (api !== 'api' || options.length) process.exit(80);
let response;
if (path.includes('pulls?state=open')) {
  response = process.env.SCENARIO === 'stale' ? [] : [{
    number: 12, title: process.env.SCENARIO === 'manual' ? 'Refresh provider runtime' : 'Pi SDK upgrade',
    head: { ref: 'feature/provider-refresh' },
  }];
} else if (path.includes('/pulls/12/files?')) {
  response = [{ filename: 'packages/shared/package.json', patch: '+    "@earendil-works/pi-ai": "1.11.0"' }];
} else if (path.endsWith('/git/ref/heads/main')) {
  response = { object: { sha: 'new-main-head' } };
} else {
  process.exit(81);
}
console.log(JSON.stringify(response));
`, { mode: 0o700 });
  const result = spawnSync('node', ['--import', offline, 'scripts/pi-updater/publish.mjs', candidate], {
    encoding: 'utf8',
    env: {
      PATH: dir + ':' + process.env.PATH,
      REQUESTS: log,
      SCENARIO: scenario,
      GITHUB_REPOSITORY: 'tunwinlat/muskeg-hub',
      GITHUB_REF: ref,
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_EVENT_PATH: event,
      GITHUB_SHA: base,
      PI_SDK_UPDATER_PUBLISH: String(enabled),
    },
  });
  const requests = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [];
  expect(requests.every(request => request.options.length === 0)).toBe(true);
  return { result, requests };
}

test('suppresses an existing Pi SDK PR and a manual upgrade with an unrelated title', () => {
  const titled = run({ scenario: 'titled' });
  expect(titled.result.status).toBe(0);
  expect(titled.result.stdout).toContain('Open PR #12');
  expect(titled.requests).toHaveLength(1);
  const manual = run({ scenario: 'manual' });
  expect(manual.result.status).toBe(0);
  expect(manual.result.stdout).toContain('Open PR #12');
  expect(manual.requests[1].path).toContain('/pulls/12/files?');
});

test('refuses writes for a stale default branch or candidate snapshot', () => {
  const moved = run({ scenario: 'stale' });
  expect(moved.result.status).toBe(1);
  expect(moved.result.stderr).toContain('Default branch advanced');
  expect(moved.requests.at(-1).path).toEndWith('/git/ref/heads/main');
  const artifact = run({ staleArtifact: true });
  expect(artifact.result.status).toBe(1);
  expect(artifact.result.stderr).toContain('a different base');
  expect(artifact.requests).toHaveLength(0);
});

test('refuses off-default publication and a disabled repository before touching GitHub', () => {
  for (const input of [{ enabled: false }, { ref: 'refs/heads/feature' }]) {
    const { result, requests } = run(input);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/publication authority|canonical default branch/);
    expect(requests).toHaveLength(0);
  }
});

test('refuses a candidate lock that drops a registered Pi patch before touching GitHub', () => {
  const { result, requests } = run({ missingPatch: true });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Lock patch entries differ');
  expect(requests).toHaveLength(0);
});
