import { expect, it } from 'bun:test'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'

it('persists manual coordination across standalone server restarts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'coordination-restart-'))
  const config = join(root, 'config')
  mkdirSync(config, { recursive: true })
  const sentinel = join(root, 'provider-fetches')
  const preloadMarker = join(root, 'preload-marker')
  const preload = join(root, 'block-fetch.ts')
  writeFileSync(preload, `import { appendFileSync } from 'node:fs'\nappendFileSync(${JSON.stringify(preloadMarker)}, '1\\n')\nglobalThis.fetch = async (input) => {\n  const url = String(input instanceof Request ? input.url : input)\n  if (url.includes('/v1/responses') || url.includes('/v1/messages')) appendFileSync(${JSON.stringify(sentinel)}, '1\\n')\n  throw new Error('Synthetic fixture blocks outbound fetch')\n}\n`)
  process.env.CRAFT_CONFIG_DIR = config
  const { saveConfig, loadStoredConfig, addWorkspace } = await import('@craft-agent/shared/config')
  const { RPC_CHANNELS } = await import('@craft-agent/shared/protocol')
  const connections = ['first', 'second'].map(slug => ({ slug, name: slug, providerType: 'anthropic' as const, authType: 'api_key' as const, defaultModel: 'claude-opus-5-5', createdAt: 1 }))
  saveConfig({ workspaces: [], activeWorkspaceId: null, activeSessionId: null, llmConnections: connections, defaultLlmConnection: 'first' })
  const workspace = addWorkspace({ name: 'Synthetic', rootPath: join(root, 'workspace') })
  const token = crypto.randomUUID() + crypto.randomUUID()
  let proc: ReturnType<typeof Bun.spawn> | undefined
  let ws: WebSocket | undefined
  async function start() {
    proc = Bun.spawn([process.execPath, '--no-env-file', `--preload=${preload}`, join(import.meta.dir, '..', 'index.ts')], {
      env: { PATH: process.env.PATH ?? '', HOME: root, USERPROFILE: root, TMPDIR: root, CRAFT_CONFIG_DIR: config, CRAFT_SERVER_TOKEN: token, CRAFT_RPC_PORT: '0', CRAFT_RPC_HOST: '127.0.0.1', CRAFT_HEALTH_PORT: '0' },
      stdout: 'pipe', stderr: 'inherit',
    })
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader()
    let output = ''
    const url = await Promise.race([ (async () => {
      for (;;) {
        const part = await reader.read()
        if (part.done) throw new Error('Server exited before startup: ' + output)
        output += new TextDecoder().decode(part.value)
        const match = output.match(/CRAFT_SERVER_URL=([^\s]+)/)
        if (match) { void (async () => { while (!(await reader.read()).done) {} })(); return match[1]! }
      }
    })(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Server startup timeout')), 30000)) ])
    ws = new WebSocket(url)
    await new Promise<void>((resolve, reject) => {
      ws!.on('open', () => ws!.send(JSON.stringify({ id: crypto.randomUUID(), type: 'handshake', protocolVersion: '1.0', token, workspaceId: workspace.id })))
      ws!.on('message', data => { const m = JSON.parse(data.toString()); if (m.type === 'handshake_ack') resolve(); if (m.type === 'error') reject(new Error(JSON.stringify(m.error))) })
      ws!.on('error', reject)
    })
  }
  async function stop() {
    ws?.close()
    proc!.kill('SIGTERM')
    expect(await proc!.exited).toBe(0)
    proc = undefined
  }
  function call(channel: string, ...args: unknown[]): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID()
      const timer = setTimeout(() => { ws!.off('message', onMessage); reject(new Error('RPC timeout: ' + channel)) }, 15000)
      const onMessage = (data: WebSocket.RawData) => {
        const msg = JSON.parse(data.toString())
        if (msg.id !== id || msg.type !== 'response') return
        clearTimeout(timer); ws!.off('message', onMessage)
        if (msg.error) reject(new Error(channel + ': ' + msg.error.message)); else resolve(msg.result)
      }
      ws!.on('message', onMessage)
      ws!.send(JSON.stringify({ id, type: 'request', channel, args }))
    })
  }
  try {
    await start()
    const p = RPC_CHANNELS.projects
    const a = await call(p.CREATE, workspace.id, { name: 'Alpha' })
    const b = await call(p.CREATE, workspace.id, { name: 'Beta' })
    const c = await call(p.CREATE, workspace.id, { name: 'Gamma' })
    const d = await call(p.CREATE, workspace.id, { name: 'Delta' })
    for (const project of [a, b, c, d]) await call(p.SET_MODE, workspace.id, project.slug, 'orchestration')
    for (const peer of [b, c, d]) await call(p.SET_LINK, workspace.id, a.id, peer.id, true)
    for (const [fromProjectId, toProjectId] of [[a.id, b.id], [b.id, a.id], [a.id, c.id], [c.id, a.id], [a.id, d.id], [d.id, a.id]]) {
      await call(p.COORDINATION_SETPOLICY, workspace.id, { fromProjectId, toProjectId, automation: true, contract: true })
    }
    const approved = await call(p.COORDINATION_GET, workspace.id, a.id)
    const briefs = [b, c, d].map((peer, index) => ({ projectId: peer.id, text: ['Beta private brief', 'Gamma private brief', 'Delta private brief'][index], approval: approved.runApprovals.find((x: any) => x.projectId === peer.id).approval }))
    const run = await call(p.COORDINATION_START, workspace.id, { requestId: 'start', hubProjectId: a.id, briefs })
    expect(run.status).toBe('needs_review'); expect(run.attempts).toBe(0)
    const beta = (await call(p.COORDINATION_GET, workspace.id, b.id)).runs[0]
    const gamma = (await call(p.COORDINATION_GET, workspace.id, c.id)).runs[0]
    expect(JSON.stringify(beta)).not.toContain('Gamma private brief')
    expect(JSON.stringify(gamma)).not.toContain('Beta private brief')
    const delta = (await call(p.COORDINATION_GET, workspace.id, d.id)).runs[0]
    expect(JSON.stringify(beta)).not.toContain('Delta private brief')
    expect(JSON.stringify(gamma)).not.toContain('Delta private brief')
    expect(JSON.stringify(delta)).not.toContain('Beta private brief')
    expect(JSON.stringify(delta)).not.toContain('Gamma private brief')
    await call(p.SET_LINK, workspace.id, b.id, c.id, true)
    for (const [fromProjectId, toProjectId] of [[b.id, c.id], [c.id, b.id]]) {
      await call(p.COORDINATION_SETPOLICY, workspace.id, { fromProjectId, toProjectId, automation: true, contract: true })
    }
    const triangleBeta = (await call(p.COORDINATION_GET, workspace.id, b.id)).runs.find((x: any) => x.id === run.id)
    const triangleGamma = (await call(p.COORDINATION_GET, workspace.id, c.id)).runs.find((x: any) => x.id === run.id)
    expect(JSON.stringify(triangleBeta)).not.toContain('Gamma private brief')
    expect(JSON.stringify(triangleGamma)).not.toContain('Beta private brief')
    await expect(call(p.COORDINATION_SUBMITREPLY, workspace.id, b.id, run.id, { requestId: 'cross-b', approval: triangleGamma.manualReplyApproval, text: 'Cross peer' })).rejects.toThrow('COORDINATION_CONFLICT')
    await expect(call(p.COORDINATION_SUBMITREPLY, workspace.id, c.id, run.id, { requestId: 'cross-c', approval: triangleBeta.manualReplyApproval, text: 'Cross peer' })).rejects.toThrow('COORDINATION_CONFLICT')
    const replyD = { requestId: 'reply-d', approval: delta.manualReplyApproval, text: 'Delta private reply' }
    const replyB = { requestId: 'reply-b', approval: beta.manualReplyApproval, text: 'Beta private reply' }
    const replyC = { requestId: 'reply-c', approval: gamma.manualReplyApproval, text: 'Gamma private reply' }
    await call(p.COORDINATION_SUBMITREPLY, workspace.id, b.id, run.id, replyB)
    await stop()
    await start()
    await call(p.COORDINATION_SUBMITREPLY, workspace.id, b.id, run.id, replyB)
    expect(JSON.stringify(await call(p.COORDINATION_GET, workspace.id, c.id))).not.toContain('Beta private reply')
    await expect(call(p.COORDINATION_COMPLETE, workspace.id, b.id, run.id)).rejects.toThrow()
    await call(p.COORDINATION_SUBMITREPLY, workspace.id, c.id, run.id, replyC)
    await expect(call(p.COORDINATION_COMPLETE, workspace.id, a.id, run.id)).rejects.toThrow('COORDINATION_CONFLICT')
    expect(JSON.stringify(await call(p.COORDINATION_GET, workspace.id, b.id))).not.toContain('Gamma private reply')
    expect(JSON.stringify(await call(p.COORDINATION_GET, workspace.id, c.id))).not.toContain('Beta private reply')
    expect(JSON.stringify(await call(p.COORDINATION_GET, workspace.id, d.id))).not.toContain('Gamma private reply')
    expect(JSON.stringify(await call(p.COORDINATION_GET, workspace.id, d.id))).not.toContain('Beta private reply')
    await call(p.COORDINATION_SUBMITREPLY, workspace.id, d.id, run.id, replyD)
    await call(p.COORDINATION_COMPLETE, workspace.id, a.id, run.id)
    await stop()
    await start()
    await call(p.COORDINATION_SUBMITREPLY, workspace.id, b.id, run.id, replyB)
    await call(p.COORDINATION_COMPLETE, workspace.id, a.id, run.id)
    const final = (await call(p.COORDINATION_GET, workspace.id, a.id)).runs[0]
    expect(final.status).toBe('completed'); expect(final.attempts).toBe(0)
    expect(final.results).toHaveLength(3)
    expect(final.activity.filter((x: any) => x.kind === 'manual_reply')).toHaveLength(3)
    await call(p.SET_LINK, workspace.id, a.id, b.id, false)
    await expect(call(p.COORDINATION_SUBMITREPLY, workspace.id, b.id, run.id, replyB)).rejects.toThrow()
    await expect(call(p.COORDINATION_COMPLETE, workspace.id, a.id, run.id)).rejects.toThrow('COORDINATION_CONFLICT')
    expect((await call(p.COORDINATION_GET, workspace.id, a.id)).runs.find((x: any) => x.id === run.id).status).toBe('completed')
    await call(p.SET_LINK, workspace.id, a.id, b.id, true)
    await expect(call(p.COORDINATION_SUBMITREPLY, workspace.id, b.id, run.id, replyB)).rejects.toThrow()
    for (const [fromProjectId, toProjectId] of [[a.id, b.id], [b.id, a.id]]) {
      await call(p.COORDINATION_SETPOLICY, workspace.id, { fromProjectId, toProjectId, automation: true, contract: true })
    }
    const nextApprovals = await call(p.COORDINATION_GET, workspace.id, a.id)
    const next = await call(p.COORDINATION_START, workspace.id, {
      requestId: 'start-stopped', hubProjectId: a.id,
      briefs: [b, c, d].map(peer => ({ projectId: peer.id, text: 'Stop test', approval: nextApprovals.runApprovals.find((x: any) => x.projectId === peer.id).approval })),
    })
    await call(p.COORDINATION_STOP, workspace.id, a.id, next.id)
    await stop()
    await start()
    const stopped = (await call(p.COORDINATION_GET, workspace.id, a.id)).runs.find((x: any) => x.id === next.id)
    expect(stopped.status).toBe('stopped')
    expect(stopped.attempts).toBe(0)
    await expect(call(p.COORDINATION_COMPLETE, workspace.id, a.id, next.id)).rejects.toThrow()
    const newApprovals = await call(p.COORDINATION_GET, workspace.id, a.id)
    const swapRun = await call(p.COORDINATION_START, workspace.id, {
      requestId: 'start-swap', hubProjectId: a.id,
      briefs: [b, c, d].map(peer => ({ projectId: peer.id, text: 'Connection swap test', approval: newApprovals.runApprovals.find((x: any) => x.projectId === peer.id).approval })),
    })
    const swapBeta = (await call(p.COORDINATION_GET, workspace.id, b.id)).runs.find((x: any) => x.id === swapRun.id)
    await stop()
    saveConfig({ ...loadStoredConfig()!, defaultLlmConnection: 'second' })
    await start()
    await expect(call(p.COORDINATION_SUBMITREPLY, workspace.id, b.id, swapRun.id, { requestId: 'swap-reply', approval: swapBeta.manualReplyApproval, text: 'Refused' })).rejects.toThrow('COORDINATION_UNAVAILABLE')
    expect(existsSync(sentinel) ? readFileSync(sentinel, 'utf8') : '').toBe('')
    expect(readFileSync(preloadMarker, 'utf8').trim().split('\n')).toHaveLength(5)
  } finally {
    ws?.close()
    if (proc) { proc.kill('SIGTERM'); await proc.exited }
    rmSync(root, { recursive: true, force: true })
  }
}, 120000)
