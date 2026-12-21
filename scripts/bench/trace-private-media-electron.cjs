// Main-process instrumentation loaded by the synthetic fixture launcher.
const electron = require('electron')
if (process.type === 'browser' && electron.ipcMain) {
  const parse = JSON.parse
  const stringify = JSON.stringify
  const { performance } = require('node:perf_hooks')
  const now = () => performance.timeOrigin + performance.now()
  const tracked = channel => /^(sessions:getMessages|file:read)/.test(channel ?? '')
  const log = sample => console.log('BENCH ' + stringify(sample))
  JSON.parse = function (raw, ...rest) {
    const at = now()
    const envelope = parse.call(this, raw, ...rest)
    if (envelope?.type === 'response' && tracked(envelope.channel)) {
      log({ stage: 'electron-main-json-parse', at, parseMs: now() - at, id: envelope.id, channel: envelope.channel })
    }
    return envelope
  }
  JSON.stringify = function (value, ...rest) {
    const result = stringify.call(this, value, ...rest)
    if (value?.type === 'request' && tracked(value.channel)) {
      log({ stage: 'electron-main-socket-request', at: now(), id: value.id, channel: value.channel })
    }
    return result
  }
  const handle = electron.ipcMain.handle
  electron.ipcMain.handle = function (name, listener) {
    return handle.call(this, name, async function (event, ...args) {
      const at = now()
      const result = await listener.call(this, event, ...args)
      if (tracked(args[1])) log({ stage: 'electron-main-ipc-handler', at, readyAt: now(), channel: args[1] })
      return result
    })
  }
}
