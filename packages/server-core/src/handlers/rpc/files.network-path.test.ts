import { describe, expect, it, spyOn, mock } from 'bun:test'
import * as fs from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import type { HandlerFn, RequestContext, RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { registerFilesHandlers } from './files'

const networkPaths = [
  String.raw`\\host\share\file`, '//host/share/file', String.raw`/\host\share`,
  String.raw`\/host/share`, String.raw`\\host@SSL@443\share\file`,
  String.raw`\\?\UNC\host\share`, String.raw`\\.\pipe\x`, String.raw`\\?\C:\file`,
]

describe('file read RPC network paths', () => {
  it('rejects each network spelling before resolving a path', async () => {
    const handlers = new Map<string, HandlerFn>()
    const server = { handle: (channel: string, handler: HandlerFn) => handlers.set(channel, handler) } as unknown as RpcServer
    const logger = { debug() {}, info() {}, warn() {}, error() {} }
    const fallback = mock(() => { throw new Error('unexpected workspace fallback') })
    const privateLookup = mock(() => { throw new Error('unexpected private lookup') })
    const deps = { windowManager: { getWorkspaceForWindow: fallback }, sessionManager: { waitForSessionsLoaded: privateLookup, waitForInit: privateLookup, getSessions: privateLookup }, platform: { logger } } as unknown as HandlerDeps
    registerFilesHandlers(server, deps)
    const workspaceLookup = mock(() => null)
    const ctx = { clientId: 'test', get workspaceId() { return workspaceLookup() } } as unknown as RequestContext
    const realpath = spyOn(fs.realpathSync, 'native').mockImplementation(() => { throw new Error('unexpected filesystem access') })
    const lstat = spyOn(fs, 'lstatSync').mockImplementation(() => { throw new Error('unexpected filesystem access') })
    const open = spyOn(fsPromises, 'open').mockImplementation(async () => { throw new Error('unexpected filesystem access') })
    try {
      for (const channel of [RPC_CHANNELS.file.READ, RPC_CHANNELS.file.READ_DATA_URL, RPC_CHANNELS.file.READ_PREVIEW_DATA_URL, RPC_CHANNELS.file.READ_IMAGE_PREVIEW, RPC_CHANNELS.file.READ_BINARY]) {
        const handler = handlers.get(channel)
        expect(handler).toBeDefined()
        for (const path of networkPaths) await expect(handler!(ctx, path)).rejects.toThrow('Access denied')
      }
      for (const channel of [RPC_CHANNELS.file.READ_ATTACHMENT, RPC_CHANNELS.file.READ_USER_ATTACHMENT]) {
        const handler = handlers.get(channel)
        expect(handler).toBeDefined()
        for (const path of networkPaths) expect(await handler!(ctx, path)).toBeNull()
      }
      expect(workspaceLookup).not.toHaveBeenCalled()
      expect(fallback).not.toHaveBeenCalled()
      expect(privateLookup).not.toHaveBeenCalled()
      expect(realpath).not.toHaveBeenCalled()
      expect(lstat).not.toHaveBeenCalled()
      expect(open).not.toHaveBeenCalled()
    } finally {
      realpath.mockRestore()
      lstat.mockRestore()
      open.mockRestore()
    }
  })
})
