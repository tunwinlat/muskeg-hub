// Verification-build input only. This module is never imported by production code.
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

const keys = ['broker', 'connectionSlug', 'controllerHome', 'sessionId', 'stage', 'version', 'workspaceId']
const fail = () => { throw new Error('Synthetic Codex fixture claim refused') }

function owned(stat, type, mode) {
  if (!type(stat) || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== mode) fail()
}

function canonicalDirectory(path, mode) {
  if (typeof path !== 'string' || !isAbsolute(path) || realpathSync(path) !== path) fail()
  owned(lstatSync(path), s => s.isDirectory(), mode)
}

// One factory is created by the verification build per app process. A lease is
// bound to the exact record contents and inode and must be checked on every send.
export function createFixtureClaim(root) {
  canonicalDirectory(root, 0o700)
  let claimed = false
  function readRecord() {
    canonicalDirectory(root, 0o700)
    const path = join(root, 'session.json')
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const stat = fstatSync(fd)
      owned(stat, s => s.isFile(), 0o600)
      const named = lstatSync(path)
      if (stat.dev !== named.dev || stat.ino !== named.ino || stat.size > 16384) fail()
      const bytes = readFileSync(fd, 'utf8')
      const data = JSON.parse(bytes)
      if (!data || typeof data !== 'object' || Array.isArray(data) ||
          JSON.stringify(Object.keys(data).sort()) !== JSON.stringify(keys) || data.version !== 1) fail()
      for (const key of keys.filter(k => k !== 'version' && k !== 'broker')) if (typeof data[key] !== 'string' || !data[key]) fail()
      const broker = data.broker
      if (!broker || typeof broker !== 'object' || Array.isArray(broker) ||
          JSON.stringify(Object.keys(broker).sort()) !== JSON.stringify(['bearer', 'generation', 'url']) ||
          typeof broker.bearer !== 'string' || !broker.bearer || typeof broker.generation !== 'string' || !broker.generation ||
          typeof broker.url !== 'string' || !/^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/fixture-lease$/.test(broker.url)) fail()
      const port = Number(new URL(broker.url).port)
      if (port < 1 || port > 65535) fail()
      const home = join(root, 'controller')
      if (data.controllerHome !== home) fail()
      canonicalDirectory(home, 0o700)
      if (!isAbsolute(data.stage) || realpathSync(data.stage) !== data.stage || !lstatSync(data.stage).isDirectory()) fail()
      return { data, bytes, dev: stat.dev, ino: stat.ino }
    } finally { closeSync(fd) }
  }
  async function checkWorker(data) {
    const response = await fetch(data.broker.url, { headers: { Authorization: `Bearer ${data.broker.bearer}` },
      redirect: 'error', signal: AbortSignal.timeout(2000) })
    if (response.status !== 200) fail()
    if (!response.body) fail()
    const reader = response.body.getReader()
    const chunks = []
    let size = 0
    try {
      for (;;) {
        const part = await reader.read()
        if (part.done) break
        size += part.value.byteLength
        if (size > 4096) fail()
        chunks.push(part.value)
      }
    } finally { await reader.cancel().catch(() => {}) }
    const body = Buffer.concat(chunks).toString('utf8')
    const result = JSON.parse(body)
    if (!result || typeof result !== 'object' || Array.isArray(result) ||
        JSON.stringify(Object.keys(result).sort()) !== JSON.stringify(['connectionSlug', 'generation', 'sessionId', 'stage', 'workspaceId'])) fail()
    for (const key of ['sessionId', 'workspaceId', 'connectionSlug', 'stage']) if (result[key] !== data[key]) fail()
    if (result.generation !== data.broker.generation) fail()
  }
  return async tuple => {
    if (claimed) fail()
    claimed = true
    const record = readRecord()
    for (const key of ['sessionId', 'workspaceId', 'connectionSlug', 'stage']) {
      if (tuple?.[key] !== record.data[key]) fail()
    }
    await checkWorker(record.data)
    function assertCurrent(tuple) {
      const current = readRecord()
      if (current.dev !== record.dev || current.ino !== record.ino || current.bytes !== record.bytes) fail()
      for (const key of ['sessionId', 'workspaceId', 'connectionSlug', 'stage']) {
        if (tuple?.[key] !== record.data[key]) fail()
      }
    }
    return Object.freeze({
      controllerHome: record.data.controllerHome,
      stage: record.data.stage,
      assertCurrent,
      async check(tuple) {
        assertCurrent(tuple)
        await checkWorker(record.data)
      },
    })
  }
}
