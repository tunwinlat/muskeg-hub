// Candidate-only CDP: the runner supplies a live process witness and exact packaged renderer URL.
// Currently Linux only; other platforms must remain blocked until an equivalent witness exists.
import { readFile, readdir, readlink, realpath } from 'node:fs/promises'
import { parseCdpReply } from './cdp-reply.mjs'

const LIMIT = 1024 * 1024
const TIMEOUT = 5000
const validPort = port => Number.isInteger(port) && port >= 1024 && port <= 65535

async function procStat(pid) {
  const raw = await readFile(`/proc/${pid}/stat`, 'utf8')
  const fields = raw.slice(raw.lastIndexOf(')') + 2).split(' ')
  return { group: Number(fields[2]), start: fields[19] }
}

export async function linuxWitness({ port, appPid, appExe }) {
  if (process.platform !== 'linux' || !validPort(port) || !Number.isSafeInteger(appPid) || appPid <= 1 || !appExe) throw new Error('unsupported or invalid process witness')
  const [app, exe, tcp, tcp6] = await Promise.all([procStat(appPid), realpath(appExe), readFile('/proc/net/tcp', 'utf8'), readFile('/proc/net/tcp6', 'utf8')])
  const rows = tcp.trim().split('\n').slice(1).map(line => line.trim().split(/\s+/)).filter(row => row[3] === '0A' && parseInt(row[1].split(':')[1], 16) === port)
  // Refuse any other local address on the same port as well as multiple listeners.
  if (tcp6.trim().split('\n').slice(1).some(line => { const row = line.trim().split(/\s+/); return row[3] === '0A' && parseInt(row[1].split(':')[1], 16) === port }) || rows.length !== 1 || rows[0][1].split(':')[0] !== '0100007F') throw new Error('listener is not uniquely loopback')
  const inode = `socket:[${rows[0][9]}]`
  const pids = (await readdir('/proc')).filter(name => /^\d+$/.test(name))
  if (pids.length > 16384) throw new Error('process discovery limit exceeded')
  const deadline = Date.now() + 5000
  const owners = []
  for (const pid of pids) {
    if (Date.now() > deadline) throw new Error('process discovery timeout')
    try {
      const fds = await readdir(`/proc/${pid}/fd`)
      if (fds.length > 16384) throw new Error('descriptor discovery limit exceeded')
      for (const fd of fds) {
        if (Date.now() > deadline) throw new Error('process discovery timeout')
        if (await readlink(`/proc/${pid}/fd/${fd}`).catch(() => '') === inode) { owners.push(Number(pid)); break }
      }
    } catch (error) { if (/discovery (limit exceeded|timeout)/.test(error.message)) throw error /* Processes may disappear, or belong to another user. */ }
  }
  if (owners.length !== 1) throw new Error('listener owner unavailable or ambiguous')
  const owner = owners[0]
  const [ownerStat, ownerExe] = await Promise.all([procStat(owner), realpath(`/proc/${owner}/exe`)])
  if (ownerStat.group !== appPid || app.group !== appPid || ownerExe !== exe) throw new Error('listener does not belong to witnessed packaged process')
  return `${appPid}:${app.start}:${owner}:${ownerStat.start}:${inode}:${ownerExe}`
}

export async function jsonEndpoint(port, suffix) {
  const response = await fetch(`http://127.0.0.1:${port}${suffix}`, { redirect: 'error', signal: AbortSignal.timeout(TIMEOUT) })
  if (!response.ok || response.redirected) throw new Error('CDP discovery failed')
  const length = Number(response.headers.get('content-length') || 0)
  if (length > LIMIT) throw new Error('CDP response too large')
  const reader = response.body.getReader(); let size = 0; const chunks = []
  try {
    while (true) { const { value, done } = await reader.read(); if (done) break; size += value.length; if (size > LIMIT) throw new Error('CDP response too large'); chunks.push(value) }
  } finally { reader.releaseLock() }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}
export function socketUrl(value, port, kind) {
  const u = new URL(value)
  if (u.protocol !== 'ws:' || u.hostname !== '127.0.0.1' || u.port !== String(port) || u.username || u.password || u.search || u.hash || !new RegExp(`^/devtools/${kind}/[A-Za-z0-9-]+$`).test(u.pathname)) throw new Error('invalid CDP socket URL')
  return u.href
}
// Node's built-in WebSocket assembles each frame/message before delivering it.
// LIMIT bounds our parsing, not transport allocation. Run only against the
// witnessed trusted offline package inside a runner-enforced memory limit.
async function request(url, method, params = {}, timeout = TIMEOUT) {
  const ws = new WebSocket(url)
  return await new Promise((resolve, reject) => {
    let settled = false
    const finish = (error, value) => { if (settled) return; settled = true; clearTimeout(timer); try { ws.close() } catch {} ; error ? reject(error) : resolve(value) }
    const timer = setTimeout(() => finish(new Error('CDP timeout')), timeout)
    ws.addEventListener('open', () => ws.send(JSON.stringify({ id: 1, method, params })), { once: true })
    ws.addEventListener('error', () => finish(new Error('CDP socket error')), { once: true })
    ws.addEventListener('close', () => finish(new Error('CDP socket closed')), { once: true })
    ws.addEventListener('message', event => {
      if (typeof event.data !== 'string' || Buffer.byteLength(event.data) > LIMIT) return finish(new Error('invalid CDP frame'))
      const reply = parseCdpReply(event.data)
      if (!reply || reply.id !== 1) return
      if (reply.error) return finish(new Error('CDP request rejected'))
      finish(null, reply.result)
    })
  })
}

export function matchingRendererTargets(targets, rendererUrl) {
  if (!Array.isArray(targets)) throw new Error('invalid targets')
  return targets.filter(t => {
    if (t.type !== 'page' || typeof t.url !== 'string' || t.url.length > 4096) return false
    try { const u = new URL(t.url); return !u.hash && u.href.slice(0, u.href.length - u.search.length) === rendererUrl } catch { return false }
  })
}

export function uniqueRendererTarget(targets, rendererUrl) {
  if (!Array.isArray(targets) || targets.filter(target => target?.type === 'page').length !== 1) throw new Error('unexpected page count')
  const pages = matchingRendererTargets(targets, rendererUrl)
  if (pages.length !== 1 || typeof pages[0].id !== 'string') throw new Error('packaged renderer target unavailable or ambiguous')
  return pages[0]
}

export async function connectCandidate({ port, appPid, appExe, rendererUrl }) {
  if (!validPort(port) || typeof rendererUrl !== 'string') throw new Error('missing candidate identity')
  const parsed = new URL(rendererUrl)
  if (parsed.protocol !== 'file:' || parsed.search || parsed.hash || parsed.href !== rendererUrl || !parsed.pathname.endsWith('/renderer/index.html')) throw new Error('invalid packaged renderer URL')
  const witness = await linuxWitness({ port, appPid, appExe })
  async function validate() {
    if (await linuxWitness({ port, appPid, appExe }) !== witness) throw new Error('process witness changed')
    const [version, targets] = await Promise.all([jsonEndpoint(port, '/json/version'), jsonEndpoint(port, '/json/list')])
    const target = uniqueRendererTarget(targets, rendererUrl)
    const browser = socketUrl(version.webSocketDebuggerUrl, port, 'browser')
    const page = socketUrl(target.webSocketDebuggerUrl, port, 'page')
    if (new URL(page).pathname !== `/devtools/page/${target.id}`) throw new Error('page identity mismatch')
    const [identity, catalog] = await Promise.all([request(browser, 'Browser.getVersion'), request(browser, 'Target.getTargets')])
    if (!identity.product || !Array.isArray(catalog.targetInfos) || catalog.targetInfos.filter(t => t.type === 'page').length !== 1 || catalog.targetInfos.filter(t => t.targetId === target.id && t.type === 'page' && t.url === target.url).length !== 1) throw new Error('browser identity mismatch')
    if (await linuxWitness({ port, appPid, appExe }) !== witness) throw new Error('process witness changed')
    return { browser, page, id: target.id, product: identity.product, url: target.url }
  }
  const initial = await validate()
  const send = async (method, params = {}) => {
    const current = await validate()
    if (JSON.stringify(current) !== JSON.stringify(initial)) throw new Error('CDP browser or target changed')
    const result = await request(current.page, method, params, method === 'Runtime.evaluate' ? 20000 : TIMEOUT)
    const after = await validate()
    if (JSON.stringify(after) !== JSON.stringify(initial)) throw new Error('CDP browser or target changed')
    return result
  }
  return { send, async evaluate(expression) {
    const guarded = `(() => { if (location.href !== ${JSON.stringify(initial.url)}) throw new Error('renderer navigation'); return (${expression}); })()`
    const result = await send('Runtime.evaluate', { expression: guarded, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails || !result.result || !Object.hasOwn(result.result, 'value')) throw new Error('renderer evaluation failed')
    return result.result.value
  } }
}
