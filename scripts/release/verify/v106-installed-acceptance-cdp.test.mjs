import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { candidateCallParams, candidateLocalAttachment, candidateSessionEvidence, connectCandidate, jsonEndpoint, linuxWitness, isSameCandidateTarget, matchingRendererTargets, socketUrl, uniqueRendererTarget } from './v106-installed-acceptance-cdp.mjs'

test('CDP socket URLs require exact numeric loopback, port and target kind', () => {
  assert.equal(socketUrl('ws://127.0.0.1:9222/devtools/page/ABC-1', 9222, 'page'), 'ws://127.0.0.1:9222/devtools/page/ABC-1')
  for (const url of ['ws://localhost:9222/devtools/page/ABC', 'ws://127.0.0.1:9223/devtools/page/ABC', 'ws://127.0.0.1:9222/devtools/browser/ABC', 'ws://127.0.0.1:9222/devtools/page/ABC?x=1', 'ws://user@127.0.0.1:9222/devtools/page/ABC']) assert.throws(() => socketUrl(url, 9222, 'page'))
})

test('discovery rejects redirects and bounded oversized bodies', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/redirect') res.writeHead(302, { location: '/ok' }).end()
    else if (req.url === '/large') res.end('x'.repeat(1024 * 1024 + 1))
    else res.end('{"ok":true}')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const port = server.address().port
    assert.deepEqual(await jsonEndpoint(port, '/ok'), { ok: true })
    await assert.rejects(jsonEndpoint(port, '/redirect'))
    await assert.rejects(jsonEndpoint(port, '/large'))
  } finally { await new Promise(resolve => server.close(resolve)) }
})

test('missing process identity and malformed packaged URL fail closed', async () => {
  await assert.rejects(linuxWitness({ port: 9222, appPid: 0, appExe: '/missing' }))
  for (const rendererUrl of ['http://127.0.0.1/index.html', 'file:///app/renderer/index.html?other', 'file:///app/other/index.html']) {
    await assert.rejects(connectCandidate({ port: 9222, appPid: 1, appExe: '/missing', rendererUrl }))
  }
})


test('Linux listener witness binds the actual session leader and executable', { skip: process.platform !== 'linux' }, async () => {
  const child = spawn('setsid', [process.execPath, '-e', "require('node:http').createServer((q,s)=>s.end('{}')).listen(0,'127.0.0.1',function(){console.log(this.address().port)})"], { stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    const [chunk] = await once(child.stdout, 'data')
    const port = Number(String(chunk).trim())
    assert.ok(port >= 1024)
    assert.match(await linuxWitness({ port, appPid: child.pid, appExe: process.execPath }), /^\d+:/)
    await assert.rejects(linuxWitness({ port, appPid: process.pid, appExe: process.execPath }))
    await assert.rejects(linuxWitness({ port, appPid: child.pid, appExe: '/bin/sh' }))
  } finally {
    child.kill('SIGTERM')
    if (child.exitCode === null && child.signalCode === null) await once(child, 'exit')
  }
})


test('renderer matching pins exact packaged file identity while allowing query', () => {
  const url = 'file:///opt/app/renderer/index.html'
  const targets = [
    { type: 'page', url: `${url}?workspaceId=one` },
    { type: 'page', url: 'file://other/opt/app/renderer/index.html' },
    { type: 'page', url: `${url}#fragment` },
    { type: 'page', url: 'file:///other/renderer/index.html' },
    { type: 'worker', url },
  ]
  assert.deepEqual(matchingRendererTargets(targets, url), [targets[0]])
})


test('candidate target selection rejects zero, extra, or alternate pages', () => {
  const rendererUrl = 'file:///opt/app/renderer/index.html'
  const page = { id: 'main', type: 'page', url: `${rendererUrl}?workspaceId=ws` }
  const worker = { id: 'worker', type: 'worker', url: rendererUrl }
  assert.equal(uniqueRendererTarget([page, worker], rendererUrl), page)
  assert.throws(() => uniqueRendererTarget([worker], rendererUrl), /page count/)
  assert.throws(() => uniqueRendererTarget([page, { id: 'other', type: 'page', url: 'about:blank' }], rendererUrl), /page count/)
  assert.throws(() => uniqueRendererTarget([page, { ...page, id: 'second' }], rendererUrl), /page count/)
  assert.throws(() => uniqueRendererTarget([{ ...page, url: 'file:///other/renderer/index.html' }], rendererUrl), /renderer target/)
})


test('SPA query updates retain the pinned file, page and local workspace', () => {
  const before = { browser: 'browser', page: 'page', id: 'id', product: 'product', url: 'file:///app/renderer/index.html?workspaceId=ws&ws=slug&route=allSessions' }
  const after = { ...before, url: 'file:///app/renderer/index.html?workspaceId=ws&ws=slug&route=settings%2Fprivacy' }
  assert.equal(isSameCandidateTarget(before, after, 'ws'), true)
  assert.equal(isSameCandidateTarget(before, { ...after, url: after.url + '&panels=settings%2Fprivacy%3A1.0000&fi=0' }, 'ws'), true)
  for (const key of ['browser', 'page', 'id', 'product']) assert.equal(isSameCandidateTarget(before, { ...after, [key]: 'other' }, 'ws'), false, key)
  for (const url of [
    'file:///app/renderer/index.html?workspaceId=other&ws=slug&route=settings%2Fprivacy',
    'file:///app/renderer/index.html?workspaceId=ws&ws=other&route=settings%2Fprivacy',
    'file:///app/renderer/index.html?workspaceId=ws&ws=slug&route=settings%2Fprivacy&route=settings%2Fprivacy',
    'file:///app/renderer/index.html?workspaceId=ws&ws=slug&route=settings%2Fprivacy&added=1',
    'file:///app/renderer/index.html?workspaceId=ws&ws=slug&route=settings%2Fprivacy#fragment',
    'file:///other/renderer/index.html?workspaceId=ws&ws=slug&route=settings%2Fprivacy',
    'https://example.test/renderer/index.html?workspaceId=ws&ws=slug&route=settings%2Fprivacy',
  ]) assert.equal(isSameCandidateTarget(before, { ...after, url }, 'ws'), false, url)
  assert.equal(isSameCandidateTarget(before, after, 'other'), false)
  assert.equal(isSameCandidateTarget({ ...before, url: before.url + '&unknown=1' }, { ...after, url: after.url + '&unknown=1' }, 'ws'), false)
  assert.equal(isSameCandidateTarget({ ...before, url: before.url + '&focused=false' }, { ...after, url: after.url + '&focused=false' }, 'ws'), false)
})


test('candidate typed calls pass fixture IDs and navigation URL by value', () => {
  const fixture = `quoted '\" \\ café </script>`
  const url = 'file:///app/renderer/index.html?workspaceId=quoted'
  for (const fn of [candidateLocalAttachment, candidateSessionEvidence]) {
    const params = candidateCallParams('object', url, fn, [fixture])
    assert.deepEqual(params.arguments, [{ value: url }, { value: fixture }])
    assert.equal(params.objectId, 'object')
    assert.equal(params.awaitPromise, true)
    assert.equal(params.returnByValue, true)
    assert.ok(!params.functionDeclaration.includes(fixture))
    assert.ok(!params.functionDeclaration.includes(url))
    assert.match(params.functionDeclaration, /location.href !== url/)
  }
})
