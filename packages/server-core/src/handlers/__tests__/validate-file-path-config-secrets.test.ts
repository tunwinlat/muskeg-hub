/**
 * The renderer (and any Web UI client) can reach file:read, readFileBinary, readFileDataUrl and
 * readFilePreviewDataUrl, which validate with `validateFilePath`. The app's own config dir holds
 * the server token and every saved remote-server token, so those files must be refused however
 * the path is spelled (#124). Workspaces, docs and ordinary files stay readable.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import type { HandlerFn, RpcServer } from '../../transport/types'
import type { HandlerDeps } from '../handler-deps'
import { registerFilesHandlers } from '../rpc/files'
import { validateFilePath } from '../utils'

const FAKE_TOKEN = 'fake-server-token-0123456789'
const FAKE_WA_KEY = 'fake-wa-noise-key-0123456789'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-secrets-')))
const home = join(root, 'home')
const configDir = join(home, '.craft-agent')
// A registered workspace whose root is outside the config dir and still holds the legacy messaging dir
const legacyWorkspaceRoot = join(home, 'legacy-workspace')
const SYNTHETIC_CONFIG = JSON.stringify({
  serverConfig: { token: FAKE_TOKEN },
  remoteServers: [{ token: 'fake-remote-token' }],
  workspaces: [{ id: 'ws1', name: 'ws1', rootPath: join(configDir, 'workspaces', 'ws1') }, { id: 'legacy', name: 'legacy', rootPath: legacyWorkspaceRoot }],
})
const outsideConfigDir = join(root, 'outside', 'state') // config dir that is not under home (but is under tmp)
const links = join(home, 'links')

const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CRAFT_CONFIG_DIR: process.env.CRAFT_CONFIG_DIR }

function seed(dir: string) {
  mkdirSync(join(dir, 'workspaces', 'ws1', 'sessions'), { recursive: true })
  mkdirSync(join(dir, 'docs'), { recursive: true })
  mkdirSync(join(dir, 'logs'), { recursive: true })
  writeFileSync(join(dir, 'config.json'), SYNTHETIC_CONFIG)
  writeFileSync(join(dir, 'config.json.bak-2026-12-17'), SYNTHETIC_CONFIG)
  writeFileSync(join(dir, 'config-defaults.json'), '{}')
  writeFileSync(join(dir, 'credentials.enc'), 'MUSKEG1-binary')
  writeFileSync(join(dir, 'credentials.enc.legacy-craft-v2.bak'), 'CRAFT01-binary')
  writeFileSync(join(dir, 'credentials.enc.corrupt-123'), 'x')
  writeFileSync(join(dir, 'preferences.json'), '{}')
  writeFileSync(join(dir, '.server.lock'), '{}')
  writeFileSync(join(dir, 'logs', 'server.log'), 'log')
  writeFileSync(join(dir, 'workspaces', 'ws1', 'notes.md'), 'workspace note')
  // WhatsApp linked-device keys sit under the otherwise readable workspaces/ entry
  mkdirSync(join(dir, 'workspaces', 'ws1', 'messaging', 'whatsapp-auth'), { recursive: true })
  writeFileSync(join(dir, 'workspaces', 'ws1', 'messaging', 'whatsapp-auth', 'creds.json'), FAKE_WA_KEY)
  writeFileSync(join(dir, 'workspaces', 'ws1', 'messaging', 'whatsapp-auth', 'app-state-sync-key-AAAA.json'), FAKE_WA_KEY)
  writeFileSync(join(dir, 'workspaces', 'ws1', 'messaging', 'bindings.json'), '[]')
  writeFileSync(join(dir, 'docs', 'sources.md'), 'docs')
  // UI config the app serves from the config dir (readable), and entries that are not on the allowlist
  for (const sub of ['permissions', 'themes', 'tool-icons', 'release-notes']) mkdirSync(join(dir, sub), { recursive: true })
  writeFileSync(join(dir, 'permissions', 'default.json'), '{}')
  writeFileSync(join(dir, 'themes', 'dark.json'), '{}')
  writeFileSync(join(dir, 'tool-icons', 'tool-icons.json'), '{}')
  writeFileSync(join(dir, 'release-notes', 'x.md'), 'notes')
  writeFileSync(join(dir, 'theme.json'), '{}')
}

beforeAll(() => {
  mkdirSync(links, { recursive: true })
  seed(configDir)
  seed(outsideConfigDir)
  writeFileSync(join(home, 'readme.txt'), 'normal file')
  mkdirSync(join(legacyWorkspaceRoot, 'messaging', 'whatsapp-auth'), { recursive: true })
  writeFileSync(join(legacyWorkspaceRoot, 'messaging', 'whatsapp-auth', 'creds.json'), FAKE_WA_KEY)
  writeFileSync(join(legacyWorkspaceRoot, 'notes.md'), 'legacy workspace note')
  writeFileSync(join(root, 'attachment.txt'), 'attachment outside home')
  symlinkSync(join(configDir, 'config.json'), join(links, 'to-config'))
  symlinkSync(configDir, join(links, 'to-dir'))
  symlinkSync(join(configDir, 'credentials.enc'), join(links, 'to-creds'))
  symlinkSync(join(configDir, 'config.json.bak-2026-12-17'), join(links, 'to-bak'))
  symlinkSync(join(outsideConfigDir, 'config.json'), join(links, 'to-outside-config'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.CRAFT_CONFIG_DIR = configDir
})

afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  rmSync(root, { recursive: true, force: true })
})

const DENIED = 'cannot read sensitive files'

describe('validateFilePath refuses the app config secrets', () => {
  it('refuses config.json by its direct path', async () => {
    await expect(validateFilePath(join(configDir, 'config.json'))).rejects.toThrow(DENIED)
  })

  it('refuses the ~/ form', async () => {
    // `~` expands against os.homedir(), which Bun caches at startup (setting process.env.HOME in a
    // test does not move it), so this runs against the default config dir of whatever home the
    // process started with (~/.craft-agent). The names asserted are refused by name, whether or
    // not the file exists, so the result is the same on a dev box and on a CI runner with an empty
    // home. That includes a dated backup and a migration copy that are absent. Nothing is read.
    // The default-dir cases with a seeded home run in a child process in
    // validate-file-path-default-config-dir.test.ts.
    delete process.env.CRAFT_CONFIG_DIR
    try {
      await expect(validateFilePath('~/.craft-agent/config.json')).rejects.toThrow(DENIED)
      await expect(validateFilePath('~/.craft-agent/config.json.bak-2026-12-17')).rejects.toThrow(DENIED)
      await expect(validateFilePath('~/.craft-agent/credentials.enc')).rejects.toThrow(DENIED)
      await expect(validateFilePath('~/.craft-agent/credentials.enc.legacy-craft-v2.bak')).rejects.toThrow(DENIED)
      await expect(validateFilePath('~/.craft-agent/logs/server.log')).rejects.toThrow(DENIED)
    } finally {
      process.env.CRAFT_CONFIG_DIR = configDir
    }
  })

  it('refuses .. traversal that lands on config.json', async () => {
    await expect(validateFilePath(join(home, 'readme-dir', '..', '.craft-agent', 'config.json'))).rejects.toThrow(DENIED)
    await expect(validateFilePath(`${configDir}/workspaces/ws1/../../config.json`)).rejects.toThrow(DENIED)
  })

  it('refuses a symlink elsewhere under home that points at config.json', async () => {
    await expect(validateFilePath(join(links, 'to-config'))).rejects.toThrow(DENIED)
  })

  it('refuses a path through a symlink to the config dir', async () => {
    await expect(validateFilePath(join(links, 'to-dir', 'config.json'))).rejects.toThrow(DENIED)
    await expect(validateFilePath(join(links, 'to-dir', 'credentials.enc'))).rejects.toThrow(DENIED)
  })

  it('refuses dated config backups, directly and through a symlink', async () => {
    await expect(validateFilePath(join(configDir, 'config.json.bak-2026-12-17'))).rejects.toThrow(DENIED)
    await expect(validateFilePath(join(links, 'to-bak'))).rejects.toThrow(DENIED)
  })

  it('refuses credentials.enc and its siblings', async () => {
    for (const name of ['credentials.enc', 'credentials.enc.legacy-craft-v2.bak', 'credentials.enc.corrupt-123', 'credentials.enc.model-cache-123']) {
      await expect(validateFilePath(join(configDir, name))).rejects.toThrow(DENIED)
    }
    await expect(validateFilePath(join(links, 'to-creds'))).rejects.toThrow(DENIED)
  })

  it('refuses the other private config-dir entries (preferences, defaults, logs, server lock)', async () => {
    for (const name of ['config-defaults.json', 'preferences.json', '.server.lock', join('logs', 'server.log')]) {
      await expect(validateFilePath(join(configDir, name))).rejects.toThrow(DENIED)
    }
  })

  it('refuses the secrets even when the caller lists the config dir as an allowed directory', async () => {
    await expect(validateFilePath(join(configDir, 'config.json'), [configDir])).rejects.toThrow(DENIED)
  })

  it('refuses when the config dir lies outside the home folder', async () => {
    process.env.CRAFT_CONFIG_DIR = outsideConfigDir
    try {
      await expect(validateFilePath(join(outsideConfigDir, 'config.json'))).rejects.toThrow(DENIED)
      await expect(validateFilePath(join(outsideConfigDir, 'config.json.bak-2026-12-17'))).rejects.toThrow(DENIED)
      await expect(validateFilePath(join(outsideConfigDir, 'credentials.enc'))).rejects.toThrow(DENIED)
      await expect(validateFilePath(join(outsideConfigDir, 'config.json'), [outsideConfigDir])).rejects.toThrow(DENIED)
      await expect(validateFilePath(join(links, 'to-outside-config'))).rejects.toThrow(DENIED)
      // the seeded folder under the fake home is not the process's real default config dir
      // (homedir() is cached), so with CRAFT_CONFIG_DIR elsewhere it is an ordinary folder
      await expect(validateFilePath(join(configDir, 'config.json'))).resolves.toBe(join(configDir, 'config.json'))
    } finally {
      process.env.CRAFT_CONFIG_DIR = configDir
    }
  })

  it('still allows ordinary files under home and workspace / docs files under the config dir', async () => {
    expect(await validateFilePath(join(home, 'readme.txt'))).toBe(join(home, 'readme.txt'))
    expect(await validateFilePath(join(configDir, 'workspaces', 'ws1', 'notes.md'))).toBe(join(configDir, 'workspaces', 'ws1', 'notes.md'))
    expect(await validateFilePath(join(configDir, 'docs', 'sources.md'))).toBe(join(configDir, 'docs', 'sources.md'))
  })

  it('keeps the permissions, themes and tool-icons files under the config dir readable', async () => {
    for (const rel of [join('permissions', 'default.json'), join('themes', 'dark.json'), join('tool-icons', 'tool-icons.json')]) {
      expect(await validateFilePath(join(configDir, rel))).toBe(join(configDir, rel))
    }
  })

  it('default-denies a top-level config-dir entry that is not on the allowlist', async () => {
    for (const rel of [join('release-notes', 'x.md'), 'theme.json']) {
      await expect(validateFilePath(join(configDir, rel))).rejects.toThrow(DENIED)
    }
  })
})

describe('validateFilePath refuses the WhatsApp auth state', () => {
  it('refuses workspaces/<id>/messaging/whatsapp-auth, a file and the folder', async () => {
    const dir = join(configDir, 'workspaces', 'ws1', 'messaging', 'whatsapp-auth')
    await expect(validateFilePath(join(dir, 'creds.json'))).rejects.toThrow(DENIED)
    await expect(validateFilePath(join(dir, 'app-state-sync-key-AAAA.json'))).rejects.toThrow(DENIED)
    await expect(validateFilePath(dir)).rejects.toThrow(DENIED)
    // also as an allowed directory and for a key file that does not exist yet
    await expect(validateFilePath(join(dir, 'creds.json'), [join(configDir, 'workspaces', 'ws1')])).rejects.toThrow(DENIED)
    await expect(validateFilePath(join(dir, 'pre-key-1.json'))).rejects.toThrow(DENIED)
  })

  it('refuses it through a symlink and a .. path', async () => {
    symlinkSync(join(configDir, 'workspaces', 'ws1', 'messaging', 'whatsapp-auth', 'creds.json'), join(links, 'to-wa-creds'))
    await expect(validateFilePath(join(links, 'to-wa-creds'))).rejects.toThrow(DENIED)
    await expect(validateFilePath(`${configDir}/workspaces/ws1/sessions/../messaging/whatsapp-auth/creds.json`)).rejects.toThrow(DENIED)
  })

  it('refuses the legacy <workspace root>/messaging/whatsapp-auth of a registered workspace outside the config dir', async () => {
    await expect(validateFilePath(join(legacyWorkspaceRoot, 'messaging', 'whatsapp-auth', 'creds.json'))).rejects.toThrow(DENIED)
    await expect(validateFilePath(join(legacyWorkspaceRoot, 'messaging', 'whatsapp-auth', 'creds.json'), [legacyWorkspaceRoot])).rejects.toThrow(DENIED)
  })

  it('still allows the rest of the workspace and its messaging dir', async () => {
    const bindings = join(configDir, 'workspaces', 'ws1', 'messaging', 'bindings.json')
    expect(await validateFilePath(bindings)).toBe(bindings)
    expect(await validateFilePath(join(legacyWorkspaceRoot, 'notes.md'))).toBe(join(legacyWorkspaceRoot, 'notes.md'))
  })
})

describe('file read RPCs refuse the app config secrets', () => {
  const handlers = new Map<string, HandlerFn>()
  const server: RpcServer = {
    handle(channel, handler) { handlers.set(channel, handler) },
    push() {},
    async invokeClient() { return undefined },
    hasClientCapability() { return false },
    findClientsWithCapability() { return [] },
  }
  const thumbnailInputs: unknown[] = []
  const deps = {
    platform: {
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      imageProcessor: {
        async process(input: unknown) {
          thumbnailInputs.push(input)
          return Buffer.from('synthetic-thumbnail')
        },
      },
    },
    sessionManager: {
      async waitForSessionsLoaded() {},
      async waitForInit() {},
      getSessions: () => [],
    },
  } as unknown as HandlerDeps
  registerFilesHandlers(server, deps)

  const ctx = { clientId: 'renderer', workspaceId: undefined, webContentsId: undefined } as never
  const call = (channel: string, ...args: unknown[]) => handlers.get(channel)!(ctx, ...args)

  const READ_CHANNELS = [
    RPC_CHANNELS.file.READ,
    RPC_CHANNELS.file.READ_BINARY,
    RPC_CHANNELS.file.READ_DATA_URL,
    RPC_CHANNELS.file.READ_PREVIEW_DATA_URL,
    RPC_CHANNELS.file.READ_IMAGE_PREVIEW,
  ]
  // These two swallow errors and return null, so the check is that the secret never comes back.
  const NULL_ON_ERROR_CHANNELS = [
    RPC_CHANNELS.file.READ_ATTACHMENT,
    RPC_CHANNELS.file.READ_USER_ATTACHMENT,
  ]
  const WA_TARGETS = [
    join(configDir, 'workspaces', 'ws1', 'messaging', 'whatsapp-auth', 'creds.json'),
    join(legacyWorkspaceRoot, 'messaging', 'whatsapp-auth', 'creds.json'),
  ]

  for (const channel of READ_CHANNELS) {
    it(`${channel} never returns the token`, async () => {
      const targets = [
        join(configDir, 'config.json'),
        join(links, 'to-config'),
        join(links, 'to-dir', 'config.json'),
        join(configDir, 'config.json.bak-2026-12-17'),
        join(configDir, 'credentials.enc'),
      ]
      for (const target of targets) {
        let result: unknown
        let error: unknown
        try { result = await call(channel, target) } catch (e) { error = e }
        expect(error).toBeInstanceOf(Error)
        expect((error as Error).message).toContain(DENIED)
        expect(String(result ?? '')).not.toContain(FAKE_TOKEN)
        expect((error as Error).message).not.toContain(FAKE_TOKEN)
      }
    })
  }

  for (const channel of READ_CHANNELS) {
    it(`${channel} never returns the WhatsApp keys`, async () => {
      for (const target of WA_TARGETS) {
        let result: unknown
        let error: unknown
        try { result = await call(channel, target) } catch (e) { error = e }
        expect(error).toBeInstanceOf(Error)
        expect((error as Error).message).toContain(DENIED)
        expect(String(result ?? '')).not.toContain(FAKE_WA_KEY)
      }
    })
  }

  for (const channel of NULL_ON_ERROR_CHANNELS) {
    it(`${channel} returns neither the token nor the WhatsApp keys`, async () => {
      const targets = [
        join(configDir, 'config.json'),
        join(links, 'to-config'),
        join(links, 'to-dir', 'config.json'),
        join(configDir, 'credentials.enc'),
        ...WA_TARGETS,
      ]
      for (const target of targets) {
        const result = await call(channel, target)
        expect(result ?? null).toBeNull()
        const json = JSON.stringify(result ?? null)
        expect(json).not.toContain(FAKE_TOKEN)
        expect(json).not.toContain(FAKE_WA_KEY)
        expect(json).not.toContain(Buffer.from(FAKE_TOKEN).toString('base64'))
      }
    })
  }

  it('file:readUserAttachment still reads an ordinary attachment outside the home folder', async () => {
    const result = await call(RPC_CHANNELS.file.READ_USER_ATTACHMENT, join(root, 'attachment.txt')) as { name?: string; text?: string } | null
    expect(result).not.toBeNull()
    expect(JSON.stringify(result)).toContain('attachment outside home')
  })

  it('file:read and file:readUserAttachment apply the opened identity policy across directories', async () => {
    const attachmentRoot = join(root, 'attachments')
    mkdirSync(attachmentRoot)
    const hardlink = join(attachmentRoot, 'fixture-copy.json')
    linkSync(join(configDir, 'config.json'), hardlink)
    await expect(call(RPC_CHANNELS.file.READ, hardlink)).rejects.toThrow('hard link to a protected file')
    expect(await call(RPC_CHANNELS.file.READ_USER_ATTACHMENT, hardlink)).toBeNull()
  })

  it('file:readUserAttachment hands a buffer of approved image bytes to the thumbnail processor', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4//8/AAX+Av5Y8msOAAAAAElFTkSuQmCC', 'base64')
    const path = join(root, 'attachment.png')
    writeFileSync(path, png)
    const attachment = await call(RPC_CHANNELS.file.READ_USER_ATTACHMENT, path) as { thumbnailBase64?: string }
    expect(attachment.thumbnailBase64).toBe(Buffer.from('synthetic-thumbnail').toString('base64'))
    expect(thumbnailInputs).toEqual([png])
  })

  it('file:readAttachment still reads an ordinary attachment', async () => {
    const result = await call(RPC_CHANNELS.file.READ_ATTACHMENT, join(home, 'readme.txt'))
    expect(result).not.toBeNull()
    expect(JSON.stringify(result)).toContain('normal file')
  })

  it('file:read still returns a normal file and a workspace file', async () => {
    expect(await call(RPC_CHANNELS.file.READ, join(home, 'readme.txt'))).toBe('normal file')
    expect(await call(RPC_CHANNELS.file.READ, join(configDir, 'workspaces', 'ws1', 'notes.md'))).toBe('workspace note')
  })
})
