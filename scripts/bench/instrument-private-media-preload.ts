/** Add IPC boundary timing to an isolated Electron build artifact. Rebuild preload to remove. */
import { lstatSync, realpathSync } from "node:fs"
import { resolve } from "node:path"
import { validateFixture } from "./private-media-isolation"

validateFixture(Bun.argv[2])
const checkout = realpathSync(process.cwd())
const git = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"])
if (git.exitCode !== 0 || git.stdout.toString().trim() !== checkout ||
    !lstatSync(".git").isFile() || lstatSync(".git").isSymbolicLink()) {
  throw new Error("Use a dedicated linked benchmark worktree")
}
for (const file of ["bootstrap-preload.cjs", "main.cjs"]) {
  const output = resolve("apps/electron/dist", file)
  const info = lstatSync(output)
  if (realpathSync(output) !== output || !info.isFile() || info.nlink !== 1) {
    throw new Error("Expected an independent benchmark build artifact")
  }
}
const path = 'apps/electron/dist/bootstrap-preload.cjs'
const source = await Bun.file(path).text()
let preload = source
const anchor = 'return unwrapReply(await this.ipc.invoke(RENDERER_RPC.INVOKE, this.hostId, channel, args));'
if (source.includes("electron-preload-ipc") !== source.includes("--private-media-bench-fixture")) {
  throw new Error("Rebuild the isolated Electron output before instrumenting it")
}
if (!source.includes('electron-preload-ipc')) {
  if (source.split(anchor).length !== 2) throw new Error('Preload probe anchor changed')
  preload = source.replace(anchor, `
    if (!process.argv.includes("--private-media-bench-fixture")) {
      return unwrapReply(await this.ipc.invoke(RENDERER_RPC.INVOKE, this.hostId, channel, args));
    }
    const at = performance.timeOrigin + performance.now();
    const reply = await this.ipc.invoke(RENDERER_RPC.INVOKE, this.hostId, channel, args);
    if (/^(sessions:getMessages|file:read)/.test(channel)) {
      console.log("BENCH " + JSON.stringify({ stage: "electron-preload-ipc", channel, at,
        readyAt: performance.timeOrigin + performance.now(), ok: reply.ok }));
    }
    return unwrapReply(reply);`)
}
const main = 'apps/electron/dist/main.cjs'
const mainSource = await Bun.file(main).text()
const hook = "if (process.env.BENCH_ISOLATED_ELECTRON === '1') require('../../../scripts/bench/trace-private-media-electron.cjs');"
if (!mainSource.includes(hook)) {
  const strict = '"use strict";'
  if (!mainSource.startsWith(strict)) throw new Error('Main probe anchor changed')
  const args = "additionalArguments: windowVibrancy ? [`--craft-window-vibrancy=${windowVibrancy}`] : []"
  if (mainSource.split(args).length !== 2 || mainSource.includes("trace-private-media-electron.cjs")) {
    throw new Error("Rebuild the isolated Electron output before instrumenting it")
  }
  const patched = mainSource.replace(args, `additionalArguments: [
    ...(windowVibrancy ? [\`--craft-window-vibrancy=\${windowVibrancy}\`] : []),
    ...(process.env.BENCH_ISOLATED_ELECTRON === "1" ? ["--private-media-bench-fixture"] : []),
  ]`)
  await Bun.write(main, strict + "\n" + hook + patched.slice(strict.length))
}
if (preload !== source) await Bun.write(path, preload)
