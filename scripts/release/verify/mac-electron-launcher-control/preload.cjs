const { contextBridge } = require('electron')
contextBridge.exposeInMainWorld('fixtureSandbox', process.sandboxed === true)
