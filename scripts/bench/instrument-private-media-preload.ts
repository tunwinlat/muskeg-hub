/** Add IPC boundary timing to an isolated Electron build artifact. Rebuild preload to remove. */
const path = 'apps/electron/dist/bootstrap-preload.cjs'
const source = await Bun.file(path).text()
const anchor = 'return unwrapReply(await this.ipc.invoke(RENDERER_RPC.INVOKE, this.hostId, channel, args));'
if (!source.includes('electron-preload-ipc')) {
  if (source.split(anchor).length !== 2) throw new Error('Preload probe anchor changed')
  await Bun.write(path, source.replace(anchor, `
    const at = performance.timeOrigin + performance.now();
    const reply = await this.ipc.invoke(RENDERER_RPC.INVOKE, this.hostId, channel, args);
    if (/^(sessions:getMessages|file:read)/.test(channel)) {
      console.log("BENCH " + JSON.stringify({ stage: "electron-preload-ipc", channel, at,
        readyAt: performance.timeOrigin + performance.now(), ok: reply.ok }));
    }
    return unwrapReply(reply);`))
}
const main = 'apps/electron/dist/main.cjs'
const mainSource = await Bun.file(main).text()
const hook = "require('../../../scripts/bench/trace-private-media-electron.cjs');"
if (!mainSource.includes(hook)) {
  const strict = '"use strict";'
  if (!mainSource.startsWith(strict)) throw new Error('Main probe anchor changed')
  await Bun.write(main, strict + '\n' + hook + mainSource.slice(strict.length))
}
