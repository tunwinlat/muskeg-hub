import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export async function runWindowsNative(electron, bundle, dir, env) {
  if (process.platform !== 'win32' || process.arch !== 'x64' || process.env.GITHUB_ACTIONS !== 'true' ||
      process.env.RUNNER_ENVIRONMENT !== 'github-hosted') {
    throw new Error('Native proxy probe requires a GitHub-hosted Windows x64 runner')
  }

  const configure = (action, ...args) => execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', fileURLToPath(new URL('./native-windows.ps1', import.meta.url)),
    '-Action', action, '-Snapshot', join(dir, 'proxy-baseline.xml'), ...args,
  ], { stdio: 'inherit', timeout: 30_000 })

  const reservation = createServer()
  reservation.listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const proxyPort = reservation.address().port
  await new Promise((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()))

  let fetches = 0
  const pac = createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/native.pac') {
      res.writeHead(404).end()
      return
    }
    fetches++
    res.setHeader('Content-Type', 'application/x-ns-proxy-autoconfig')
    res.setHeader('Cache-Control', 'no-store')
    res.end(`function FindProxyForURL(url, host) { return host === 'server.test' ? 'PROXY 127.0.0.1:${proxyPort}' : 'DIRECT'; }`)
  })
  pac.listen(0, '127.0.0.1')
  await once(pac, 'listening')
  const pacUrl = `http://127.0.0.1:${pac.address().port}/native.pac`

  const launch = async phase => {
    const profile = join(dir, phase)
    mkdirSync(profile)
    const child = spawn(electron, [
      '--disable-background-networking', '--disable-component-update',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      bundle, dir, profile, String(proxyPort), phase,
    ], { env, stdio: 'inherit' })
    const timer = setTimeout(() => {
      // Terminate Electron's subprocesses before restoring the Windows settings.
      spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { timeout: 5_000 })
      child.kill()
    }, 50_000)
    try {
      const [code] = await once(child, 'exit')
      if (code !== 0) throw new Error(`Electron ${phase} exited with status ${code}`)
    } finally {
      clearTimeout(timer)
    }
  }

  try {
    configure('Save')
    try {
      configure('Direct')
      await launch('baseline')
      if (fetches !== 0) throw new Error('Direct baseline unexpectedly fetched fixture PAC')
      console.log('Direct baseline: 0 PAC requests')
      configure('Pac', '-PacUrl', pacUrl)
      await launch('native')
      if (fetches < 1) throw new Error('Electron did not fetch the Windows PAC')
      console.log(`Native PAC requests: ${fetches}`)
    } finally {
      configure('Restore')
      configure('Verify')
    }
  } finally {
    pac.closeAllConnections()
    pac.close()
  }
}
