import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { changes, checkLock, checkLockTransition, compare, git, integrity, isPi, json, parseLock, pins, read,
  registry, requireThat, scope, sdk, sections, stable, trackedManifests } from './common.mjs';

// Match the oldest supported SDK runtime and the Bun release used in Validate/Release.
export const nodeFloor = '22.19.0';
export const bunVersion = '1.3.10';

export function candidateVersion(packuments, current) {
  const tags = sdk.map(name => packuments[name]['dist-tags']?.latest);
  const [version] = tags;
  requireThat(tags.every(tag => typeof tag === 'string' && stable.test(tag)),
    'npm latest must be an exact stable version for each SDK package');
  requireThat(tags.every(tag => tag === version), `SDK latest tags disagree (${tags.join(', ')}); retry once npm tags align`);
  // A manual upgrade can pin ahead of latest while npm is rolling out tags.
  return compare(version, current) > 0 ? version : current;
}

export function validateMetadata(name, version, metadata) {
  const tarball = `${registry}/${name}/-/${name.slice(scope.length)}-${version}.tgz`;
  requireThat(metadata?.name === name && metadata.version === version && !metadata.deprecated, `Invalid or deprecated npm manifest for ${name}@${version}`);
  requireThat(metadata.dist?.tarball === tarball && integrity.test(metadata.dist.integrity),
    `Expected official npm tarball and SHA-512 integrity for ${name}@${version}`);
  for (const [engine, supported] of [['node', nodeFloor], ['bun', bunVersion]]) {
    const range = metadata.engines?.[engine];
    requireThat(range === undefined ? engine === 'bun' : typeof range === 'string' && Bun.semver.satisfies(supported, range),
      `${name}@${version} requires ${engine} ${range}; supported floor is ${supported}. Review runtime compatibility.`);
  }
  for (const section of sections.slice(0, 4)) {
    for (const [dep, range] of Object.entries(metadata[section] ?? {})) {
      if (isPi(dep)) requireThat(range === version, `Unaligned SDK dependency ${name} → ${dep}@${range}; expected ${version}`);
    }
  }
  const required = name === sdk[2] ? sdk.slice(0, 2) : name === sdk[1] ? sdk.slice(0, 1) : [];
  for (const dep of required) requireThat(metadata.dependencies?.[dep] === version, `Missing SDK dependency ${name} → ${dep}@${version}`);
  return metadata;
}

async function npm(url) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(60_000) });
  requireThat(response.ok, `Official npm registry request failed (${response.status}): ${url}`);
  return response;
}

export function checkPatch(directory, patch) {
  // An isolated Git root matters: git apply from a subdirectory can silently skip paths.
  return spawnSync('git', ['-C', directory, 'apply', '--check', patch],
    { encoding: 'utf8' });
}

async function patchApplies(metadata, patch) {
  const directory = mkdtempSync(join(tmpdir(), 'pi-patch-'));
  const bytes = Buffer.from(await (await npm(metadata.dist.tarball)).arrayBuffer());
  const actual = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
  requireThat(actual === metadata.dist.integrity, `npm tarball checksum mismatch for ${metadata.name}`);
  // Extract only paths explicitly named by the trusted, checked-in patch. No archive entry can write files.
  for (const [, path] of read(patch).matchAll(/^--- a\/(dist\/[\w./-]+)$/gm)) {
    requireThat(!path.split('/').includes('..'), `Unexpected patch path ${path}`);
    mkdirSync(resolve(directory, path, '..'), { recursive: true });
    writeFileSync(join(directory, path), execFileSync('tar', ['-xzOf', '-', `package/${path}`], { input: bytes }));
  }
  return checkPatch(directory, patch);
}

function report(message) {
  console.log(message);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, message + '\n\n');
}

function run(command, args, cwd) {
  mkdirSync(join(cwd, ".home"), { recursive: true });
  execFileSync(command, args, { cwd, stdio: 'inherit', env: {
    PATH: process.env.PATH, HOME: join(cwd, ".home"), TMPDIR: tmpdir(), CI: 'true',
    BUN_INSTALL_CACHE_DIR: join(cwd, '.bun-cache'),
  } });
}

const installedMarkers = {
  [sdk[0]]: {
    'dist/models.js': ['async checkProviderAuth(provider, credential, signal) {\n'
      + '        // Match resolveProviderAuth: an unsupported stored credential blocks ambient auth.\n'
      + '        if (credential && credential.type !== "api_key" && credential.type !== "oauth")\n'
      + '            return undefined;'],
  },
  [sdk[1]]: {
    "dist/agent-loop.js": ["export const TEXT_TOOL_CALL_RECOVERY_HOOK = 1;", "recoverTextToolCallsInMessage(finalMessage, context, config);"],
    "dist/agent.js": ["recoverTextToolCalls: this.recoverTextToolCalls"],
    "dist/agent.d.ts": ["recoverTextToolCalls?: RecoverTextToolCalls;"],
  },
  [sdk[2]]: {
    "dist/core/tools/bash.js": ['process.kill(-child.pid, "SIGTERM")', 'process.kill(-child.pid, "SIGKILL")'],
  },
};

export function verifyInstalledPatch(directory, markers) {
  for (const [path, expected] of Object.entries(markers)) {
    const source = read(join(directory, path));
    for (const marker of expected) {
      requireThat(source.includes(marker), "Installed patch marker missing in " + path + ": " + marker);
    }
  }
}

function installed(cwd, version, patchMap) {
  function scan(dir, packageScope = "") {
    if (!readdirExists(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const path = join(dir, entry.name);
      if (entry.name.startsWith("@")) {
        scan(path, entry.name + "/");
        continue;
      }
      const name = packageScope + entry.name;
      if (isPi(name)) {
        const manifest = json(join(path, "package.json"));
        requireThat(manifest.name === name && manifest.version === version, `Installed Pi resolution differs at ${path}`);
        const patch = Object.values(patchMap).find(item => item.name === name);
        if (patch) verifyInstalledPatch(path, installedMarkers[name]);
      }
      scan(join(path, "node_modules"));
    }
  }
  for (const workspace of Object.keys(parseLock(read(join(cwd, "bun.lock"))).workspaces)) {
    scan(join(cwd, workspace, "node_modules"));
  }
  for (const name of sdk) requireThat(json(join(cwd, 'node_modules', name, 'package.json')).version === version,
    `Missing or unexpected installed root SDK package ${name}`);
}

function readdirExists(path) {
  try { readdirSync(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

export function writeHandoff(artifact, base, version, lockfile, migration) {
  mkdirSync(artifact, { recursive: true });
  writeFileSync(join(artifact, 'candidate.json'), JSON.stringify({ base, version, lockfile }));
  // Generate the review diff in a fresh index from trusted base files and checked candidate data.
  const handoff = mkdtempSync(join(tmpdir(), "pi-handoff-"));
  run("git", ["init", "-q"], handoff);
  for (const path of ["bun.lock", ...Object.keys(migration.manifests), ...Object.keys(migration.patches)]) {
    const original = execFileSync("git", ["show", base + ":" + path]);
    const hash = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: handoff, input: original, encoding: "utf8" }).trim();
    run("git", ["update-index", "--add", "--cacheinfo", "100644," + hash + "," + path], handoff);
  }
  writeFileSync(join(handoff, "bun.lock"), lockfile);
  for (const [path, manifest] of Object.entries(migration.manifests)) {
    mkdirSync(resolve(handoff, path, ".."), { recursive: true });
    writeFileSync(join(handoff, path), JSON.stringify(manifest, null, 2) + "\n");
  }
  for (const [path, { newPath }] of Object.entries(migration.patches)) {
    mkdirSync(resolve(handoff, newPath, ".."), { recursive: true });
    writeFileSync(join(handoff, newPath), execFileSync("git", ["show", base + ":" + path]));
    run("git", ["add", "-N", "--", newPath], handoff);
  }
  writeFileSync(join(artifact, "pi-sdk.patch"), execFileSync("git", ["diff", "--no-ext-diff", "--binary"], { cwd: handoff }));
}

async function discover(current, manifests) {
  const metadata = {};
  const tagged = Object.fromEntries(await Promise.all(sdk.map(async name => [
    name, await (await npm(`${registry}/${encodeURIComponent(name)}`)).json(),
  ])));
  const latest = tagged[sdk[0]]['dist-tags']?.latest;
  const version = candidateVersion(tagged, current);
  // Validate registry metadata even when the current local pin matches the tag.
  const discovered = new Set(sdk);
  for (const name of discovered) {
    const packument = tagged[name] ?? await (await npm(`${registry}/${encodeURIComponent(name)}`)).json();
    const release = validateMetadata(name, latest, packument.versions?.[latest]);
    metadata[name] = release;
    for (const section of sections.slice(0, 4)) {
      for (const dep of Object.keys(release[section] ?? {})) if (isPi(dep)) discovered.add(dep);
    }
  }

  let target = version;
  if (version === current) report(`Pi SDK ${current} is current (npm latest ${latest}).`);
  else {
    report(`Pi SDK candidate ${current} → ${version} from the official npm registry.`);
    for (const [path, { name }] of Object.entries(changes(manifests, current, version).patches)) {
      let probe;
      try { probe = await patchApplies(metadata[name], resolve(path)); }
      catch (error) {
        // Extracting a removed patch target is a compatibility failure. Network and integrity errors remain fatal.
        if (!error.cmd?.startsWith('tar ')) throw error;
        probe = { status: 1, stderr: error.stderr };
      }
      if (probe.status !== 0) {
        report(`Blocked on ${path}. Review the upstream changes in ${name}@${version}, rebase the patch manually, then rerun the checks. No candidate artifact was generated.`);
        console.log(probe.stderr);
        target = current;
      }
    }
  }
  if (target === current && version !== current) process.exitCode = 1;
  return { target, metadata };
}

async function main() {
  const mode = process.argv[2] ?? 'dry-run';
  requireThat(['dry-run', 'pull-request'].includes(mode), 'Expected dry-run or pull-request');
  const artifact = process.argv[3] && resolve(process.argv[3]);
  const base = git('rev-parse', 'HEAD').trim();
  const manifests = Object.fromEntries(trackedManifests().map(path => [path, json(path)]));
  const current = pins(manifests);
  const baselineLock = parseLock(read('bun.lock'));
  checkLock(baselineLock, manifests, current);
  const { target, metadata } = mode === 'pull-request'
    ? { target: current, metadata: {} }
    : await discover(current, manifests);
  if (mode === 'dry-run' && target === current) return;
  const scratch = mkdtempSync(join(tmpdir(), 'pi-upgrade-'));
  console.log(`Scratch checkout: ${scratch}`);
  const archive = join(scratch, 'source.tar');
  execFileSync('git', ['archive', '--output', archive, base]);
  run('tar', ['-xf', archive], scratch);
  const migration = changes(manifests, current, target);
  const expected = { ...manifests, ...migration.manifests };
  for (const [path, manifest] of Object.entries(migration.manifests)) {
    writeFileSync(join(scratch, path), JSON.stringify(manifest, null, 2) + '\n');
  }
  for (const [path, { newPath }] of Object.entries(migration.patches)) {
    if (path !== newPath) renameSync(join(scratch, path), join(scratch, newPath));
  }
  const lockPath = join(scratch, 'bun.lock');
  if (target !== current) run('bun', ['install', '--lockfile-only', '--ignore-scripts', '--registry', registry], scratch);
  const lockfile = read(lockPath);
  const lock = parseLock(lockfile);
  checkLockTransition(baselineLock, lock);
  checkLock(lock, expected, target, metadata);
  run('bun', ['install', '--frozen-lockfile', '--ignore-scripts', '--registry', registry], scratch);
  requireThat(read(lockPath) === lockfile, 'Frozen install changed the lock');
  installed(scratch, target, migration.patches);
  run('bun', ['run', 'deps:check'], scratch);
  run("bun", ["run", "typecheck"], scratch);
  run("bun", ["run", "--cwd", "packages/pi-agent-server", "typecheck"], scratch);
  run('bun', ['run', 'server:build:subprocess'], scratch);
  for (const file of [
    'packages/pi-agent-server/build.test.ts',
    'packages/pi-agent-server/src/bundle-smoke.test.ts',
    'packages/pi-agent-server/src/steering-sdk.test.ts',
    'packages/pi-agent-server/src/text-tool-call-recovery.test.ts',
    'packages/pi-agent-server/src/git-lock-cancellation.test.ts',
    'packages/shared/src/agent/__tests__/pi-retry-sdk-integration.test.ts',
    'packages/shared/src/config/__tests__/llm-connections.test.ts',
  ]) run('bun', ['test', './' + file], scratch);
  report(`Pi SDK ${target} passed frozen install, installed patch checks, focused tests, typecheck and the Pi subprocess portability build.`);
  if (artifact && target !== current) {
    writeHandoff(artifact, base, target, lockfile, migration);
    report('Download the pi-sdk-candidate artifact from this run. See docs/pi-sdk-updater.md for review and publication.');
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'candidate=true\n');
  }
}

if (import.meta.main) main().catch(error => {
  report(`Pi updater failed: ${error.message}`);
  process.exitCode = 1;
});
