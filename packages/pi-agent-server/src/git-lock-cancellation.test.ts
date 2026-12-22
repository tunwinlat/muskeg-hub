import { test, expect } from "bun:test";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createLocalBashOperations } from "@earendil-works/pi-coding-agent";
import { formatVolatileGitDeveloperContext } from "../../shared/src/prompts/developer-context";
import { runGit } from "../../server-core/src/services/git";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });

test("read-only git status preserves an existing index lock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "git-lock-"));
  git(dir, "init", "-q");
  writeFileSync(join(dir, "file"), "one");
  git(dir, "add", "file");
  utimesSync(join(dir, "file"), 946684800, 946684800);
  const index = join(dir, ".git/index");
  const originalIndex = readFileSync(index);
  expect(await runGit(dir, ["status", "--porcelain"])).toContain("file");
  expect(readFileSync(index)).toEqual(originalIndex);
  expect(formatVolatileGitDeveloperContext(dir)).not.toBeNull();
  expect(readFileSync(index)).toEqual(originalIndex);
  git(dir, "status", "--porcelain");
  expect(readFileSync(index)).not.toEqual(originalIndex);
  const lock = join(dir, ".git/index.lock");
  writeFileSync(lock, "sentinel");
  expect(await runGit(dir, ["status", "--porcelain"])).toContain("file");
  expect(readFileSync(lock, "utf8")).toBe("sentinel");
});

test.skipIf(process.platform === "win32")("abort and timeout allow a real Git lock owner to clean up and spare unrelated processes", async () => {
  for (const mode of ["abort", "timeout"]) {
    const dir = mkdtempSync(join(tmpdir(), "git-cancel-"));
    git(dir, "init", "-q");
    writeFileSync(join(dir, "file"), "one");
    git(dir, "add", "file");
    const unrelated = spawn("sleep", ["30"]);
    const controller = new AbortController();
    let output = "";
    let sawGitLock = false;
    // git holds index.lock while its clean filter executes. The shell stays group leader.
    git(dir, "config", "filter.wait.clean", "echo ready >&2; sleep 30; cat");
    writeFileSync(join(dir, ".gitattributes"), "file filter=wait\n");
    writeFileSync(join(dir, "file"), "changed");
    const run = createLocalBashOperations().exec("git add file; wait", dir, {
      onData: (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes("ready")) {
          // Output can still arrive after Git has cleaned up the lock.
          sawGitLock ||= existsSync(join(dir, ".git/index.lock"));
          if (mode === "abort") controller.abort();
        }
      },
      signal: controller.signal, timeout: mode === "timeout" ? 1 : 10,
    });
    try {
      await expect(run).rejects.toThrow(mode === "abort" ? "aborted" : "timeout:");
      expect(output).toContain("ready");
      expect(sawGitLock).toBe(true);
      expect(existsSync(join(dir, ".git/index.lock"))).toBe(false);
      expect(unrelated.exitCode).toBeNull();
      expect(unrelated.signalCode).toBeNull();
    } finally { unrelated.kill(); }
  }
}, 15000);


test.skipIf(process.platform === "win32")("escalates when the owned shell ignores SIGTERM", async () => {
  const controller = new AbortController();
  let output = "";
  const start = Date.now();
  const run = createLocalBashOperations().exec("trap \"\" TERM; echo ready; while :; do sleep 1; done", tmpdir(), {
    onData: (chunk: Buffer) => { output += chunk.toString(); if (output.includes("ready")) controller.abort(); },
    signal: controller.signal,
  });
  await expect(run).rejects.toThrow("aborted");
  expect(Date.now() - start).toBeGreaterThanOrEqual(900);
}, 5000);


test.skipIf(process.platform === "win32")("timeout bounds draining when an exited shell leaves a continuous writer", async () => {
  const start = Date.now();
  let received = 0;
  const run = createLocalBashOperations().exec("(while :; do echo background; sleep 0.02; done) & exit 0", tmpdir(), {
    onData: (chunk: Buffer) => { received += chunk.length; }, timeout: 0.3,
  });
  await expect(run).rejects.toThrow("timeout:");
  expect(received).toBeGreaterThan(0);
  expect(Date.now() - start).toBeLessThan(4000);
}, 6000);


test.skipIf(process.platform !== "linux")("abort bounds draining when a detached writer outlives its shell", async () => {
  const controller = new AbortController();
  const start = Date.now();
  let output = "";
  const run = createLocalBashOperations().exec("setsid sh -c \"while :; do echo background; sleep 0.02; done\" & while :; do sleep 1; done", tmpdir(), {
    onData: (chunk: Buffer) => { output += chunk.toString(); if (output.includes("background")) controller.abort(); },
    signal: controller.signal,
  });
  await expect(run).rejects.toThrow("aborted");
  expect(output).toContain("background");
  expect(Date.now() - start).toBeLessThan(4000);
}, 6000);

// Exercise the installed SDK patch with a substitute PID; no process is signalled.
test("releasing an exited shell twice preserves a newer PID registration", () => {
  const sdkEntry = new URL(import.meta.resolve("@earendil-works/pi-coding-agent"));
  const bashSource = readFileSync(new URL("./core/tools/bash.js", sdkEntry), "utf8");
  const start = bashSource.indexOf("let trackingReleased = false;");
  const end = bashSource.indexOf("child.once(\"exit\"", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const makeRelease = new Function("child", "untrackDetachedChildPid", `${bashSource.slice(start, end)}; return releaseTracking;`);
  const tracked = new Set([12345]);
  const release = makeRelease({ pid: 12345 }, (pid: number) => tracked.delete(pid));
  release(); // exit
  tracked.add(12345); // substitute registration for a later spawn
  release(); // finally, including when execution rejects
  expect(tracked.has(12345)).toBe(true);
});
