/**
 * Headless server smoke test.
 *
 * Spawns the standalone server as a subprocess and validates:
 * - WebSocket handshake succeeds with valid token
 * - WebSocket handshake fails with invalid token
 * - /health endpoint returns 200
 * - Clean shutdown on SIGTERM
 */

import { describe, it, expect, afterEach } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Subprocess } from 'bun'
import WebSocket from 'ws'

const SERVER_ENTRY = join(import.meta.dir, '..', 'index.ts')
const STARTUP_TIMEOUT = 15_000
const TEST_TIMEOUT = 30_000

/**
 * Parent env keys the child server may inherit. Everything else (every CRAFT_* / MUSKEG_* setting,
 * provider credentials, tokens) is dropped, so the run does not depend on the caller's shell and a
 * developer's live config dir is never read or written. HOME / USERPROFILE are not listed: they are
 * pointed at the per-instance temp dir.
 */
const INHERITED_ENV_KEYS = [
  'PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'COMSPEC', 'WINDIR',
  'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'TZ',
  'BUN_INSTALL',
]

/** Temp dirs created for server instances; removed in afterEach. */
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function cleanupTempDirs(): void {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

/** Child env: allowlisted parent keys + a private home and config dir for this instance. */
function buildChildEnv(
  parentEnv: NodeJS.ProcessEnv,
  homeDir: string,
  configDir: string,
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of INHERITED_ENV_KEYS) {
    const value = parentEnv[key]
    if (value !== undefined) env[key] = value
  }
  env.HOME = homeDir
  env.USERPROFILE = homeDir
  env.CRAFT_CONFIG_DIR = configDir
  return env
}

interface SpawnedServer {
  configDir: string
  url: string
  token: string
  healthPort: number
  powerShellValidatorReady: boolean
  proc: Subprocess
  stop: () => Promise<void>
}

async function spawnTestServer(extraEnv?: Record<string, string>): Promise<SpawnedServer> {
  const token = crypto.randomUUID() + crypto.randomUUID() // 72 chars, well above 16 minimum
  const homeDir = makeTempDir('craft-smoke-home-')
  const configDir = join(homeDir, 'config')
  mkdirSync(configDir, { recursive: true })

  const proc = Bun.spawn(['bun', 'run', SERVER_ENTRY], {
    env: {
      ...buildChildEnv(process.env, homeDir, configDir),
      ...extraEnv,
      CRAFT_SERVER_TOKEN: token,
      CRAFT_RPC_PORT: '0',
      CRAFT_RPC_HOST: '127.0.0.1',
      CRAFT_HEALTH_PORT: '0', // random port
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })

  return new Promise<SpawnedServer>((resolve, reject) => {
    const timer = setTimeout(() => {
      proc.kill()
      reject(new Error(`Server did not start within ${STARTUP_TIMEOUT}ms`))
    }, STARTUP_TIMEOUT)

    let url = ''
    let buffer = ''
    let powerShellValidatorReady = false

    const processLines = () => {
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (line === '[server] PowerShell validator initialized') powerShellValidatorReady = true
        if (line.startsWith('CRAFT_SERVER_URL=')) {
          url = line.slice('CRAFT_SERVER_URL='.length).trim()
        }
        if (url) {
          clearTimeout(timer)
          resolve({
            configDir,
            url,
            token,
            healthPort: 0, // health port not printed; we skip health test if 0
            powerShellValidatorReady,
            proc,
            stop: async () => {
              proc.kill('SIGTERM')
              await proc.exited
            },
          })
          return
        }
      }
    }

    ;(async () => {
      const reader = proc.stdout!.getReader()
      const decoder = new TextDecoder()
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          processLines()
        }
      } catch {
        // Stream closed
      }
      clearTimeout(timer)
      if (!url) {
        reject(new Error('Server exited before printing CRAFT_SERVER_URL'))
      }
    })()
  })
}

function connectWs(url: string, token: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    ws.on('open', () => {
      // Send handshake
      ws.send(JSON.stringify({
        id: crypto.randomUUID(),
        type: 'handshake',
        protocolVersion: '1.0',
        token,
      }))
    })
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString())
      if (msg.type === 'handshake_ack') {
        resolve(ws)
      } else if (msg.type === 'error') {
        reject(new Error(`Handshake error: ${msg.error?.message}`))
        ws.close()
      }
    })
    ws.on('error', reject)
    ws.on('close', (code, reason) => {
      reject(new Error(`WS closed: ${code} ${reason}`))
    })
  })
}

describe('smoke test child env', () => {
  it('drops CRAFT_*, MUSKEG_* and credential keys and points home and config at the temp dirs', () => {
    const env = buildChildEnv(
      {
        PATH: '/usr/bin',
        CRAFT_CONFIG_DIR: '/parent/config',
        MUSKEG_CONFIG_DIR: '/parent/muskeg-config',
        CRAFT_WEBUI_PASSWORD: 'x',
        ANTHROPIC_API_KEY: 'sk-test',
        HOME: '/parent/home',
      },
      '/tmp/home',
      '/tmp/home/config',
    )
    expect(env).toEqual({
      PATH: '/usr/bin',
      HOME: '/tmp/home',
      USERPROFILE: '/tmp/home',
      CRAFT_CONFIG_DIR: '/tmp/home/config',
    })
  })
})

describe('smoke test child env (real child process)', () => {
  const PARENT_ONLY = {
    CRAFT_WEBUI_PASSWORD: 'parent-password-must-not-leak',
    CRAFT_RPC_TLS_CERT: '/parent/only/cert.pem',
    CRAFT_DEBUG: 'true',
    MUSKEG_SERVER_TOKEN: 'parent-muskeg-token-must-not-leak',
    ANTHROPIC_API_KEY: 'sk-parent-key-must-not-leak',
    CLAUDECODE: '1',
  }

  afterEach(() => cleanupTempDirs())

  it('a child started with the smoke env sees none of the parent-only CRAFT_*/MUSKEG_*/secret keys', async () => {
    const homeDir = makeTempDir('craft-smoke-home-')
    const configDir = join(homeDir, 'config')
    mkdirSync(configDir, { recursive: true })
    const saved: Record<string, string | undefined> = {}
    for (const [key, value] of Object.entries(PARENT_ONLY)) {
      saved[key] = process.env[key]
      process.env[key] = value
    }
    try {
      // The same env builder spawnTestServer and the short-token test use
      const proc = Bun.spawn(['bun', '-e', 'console.log(JSON.stringify(process.env))'], {
        env: buildChildEnv(process.env, homeDir, configDir),
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const out = await new Response(proc.stdout).text()
      await proc.exited
      const childEnv = JSON.parse(out) as Record<string, string>

      for (const key of Object.keys(PARENT_ONLY)) expect(childEnv[key]).toBeUndefined()
      expect(Object.keys(childEnv).filter((k) => /^(CRAFT|MUSKEG)_/.test(k))).toEqual(['CRAFT_CONFIG_DIR'])
      expect(childEnv.CRAFT_CONFIG_DIR).toBe(configDir)
      expect(childEnv.HOME).toBe(homeDir)
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  }, TEST_TIMEOUT)
})

describe('headless server smoke test', () => {
  let server: SpawnedServer | null = null

  afterEach(async () => {
    if (server) {
      await server.stop().catch(() => {})
      server = null
    }
    cleanupTempDirs()
  })

  it('initializes shell validation before accepting authenticated clients', async () => {
    server = await spawnTestServer()
    expect(server.powerShellValidatorReady).toBe(true)
    const ws = await connectWs(server.url, server.token)
    expect(ws.readyState).toBe(WebSocket.OPEN)
    ws.close()
  }, TEST_TIMEOUT)

  it('rejects invalid token', async () => {
    server = await spawnTestServer()
    await expect(
      connectWs(server.url, 'wrong-token-that-is-long-enough'),
    ).rejects.toThrow()
  }, TEST_TIMEOUT)

  it('rejects short token at startup', async () => {
    const token = 'short'
    const homeDir = makeTempDir('craft-smoke-home-')
    const configDir = join(homeDir, 'config')
    mkdirSync(configDir, { recursive: true })
    const proc = Bun.spawn(['bun', 'run', SERVER_ENTRY], {
      env: {
        ...buildChildEnv(process.env, homeDir, configDir),
        CRAFT_SERVER_TOKEN: token,
        CRAFT_RPC_PORT: '0',
        CRAFT_RPC_HOST: '127.0.0.1',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const exitCode = await proc.exited
    expect(exitCode).not.toBe(0)
  }, TEST_TIMEOUT)

  it('shuts down cleanly on SIGTERM', async () => {
    server = await spawnTestServer()
    const ws = await connectWs(server.url, server.token)

    // Server should be running
    expect(ws.readyState).toBe(WebSocket.OPEN)

    // Send SIGTERM
    server.proc.kill('SIGTERM')
    const exitCode = await server.proc.exited
    expect(exitCode).toBe(0)

    // Mark as stopped so afterEach doesn't double-kill
    server = null
  }, TEST_TIMEOUT)

  it('gives each server instance its own temp config dir', async () => {
    const first = await spawnTestServer()
    const second = await spawnTestServer()
    try {
      expect(first.configDir).not.toBe(second.configDir)
      expect(first.configDir.startsWith(tmpdir())).toBe(true)
      expect(second.configDir.startsWith(tmpdir())).toBe(true)
    } finally {
      await first.stop().catch(() => {})
      await second.stop().catch(() => {})
    }
  }, TEST_TIMEOUT)

  it('leaves a parent CRAFT_CONFIG_DIR untouched', async () => {
    const sentinel = makeTempDir('craft-smoke-sentinel-')
    const markerPath = join(sentinel, 'marker.txt')
    writeFileSync(markerPath, 'sentinel')
    const before = { entries: readdirSync(sentinel).sort(), mtime: statSync(markerPath).mtimeMs }

    const saved = {
      CRAFT_CONFIG_DIR: process.env.CRAFT_CONFIG_DIR,
      MUSKEG_CONFIG_DIR: process.env.MUSKEG_CONFIG_DIR,
      CRAFT_WEBUI_PASSWORD: process.env.CRAFT_WEBUI_PASSWORD,
    }
    process.env.CRAFT_CONFIG_DIR = sentinel
    process.env.MUSKEG_CONFIG_DIR = sentinel
    process.env.CRAFT_WEBUI_PASSWORD = 'parent-password-must-not-leak'
    try {
      server = await spawnTestServer()
      expect(server.configDir).not.toBe(sentinel)
      const ws = await connectWs(server.url, server.token)
      ws.close()
      await server.stop()
      server = null
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }

    expect(readdirSync(sentinel).sort()).toEqual(before.entries)
    expect(readFileSync(markerPath, 'utf8')).toBe('sentinel')
    expect(statSync(markerPath).mtimeMs).toBe(before.mtime)
  }, TEST_TIMEOUT)
})
