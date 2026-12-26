import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as backend from '@craft-agent/shared/agent/backend'
import * as workspaces from '@craft-agent/shared/workspaces'
import * as projects from '@craft-agent/shared/projects'
import { createManagedSession, SessionManager } from './SessionManager'

afterEach(() => mock.restore())

test('native working directory updates refuse paths outside settings and refuse active turns', () => {
  const root = mkdtempSync(join(tmpdir(), 'native-cwd-manager-'))
  const allowed = join(root, 'allowed')
  const outside = join(root, 'outside')
  mkdirSync(allowed)
  mkdirSync(outside)
  const workspace = { id: 'test', slug: 'test', name: 'Test', rootPath: root, createdAt: 0 }
  const managed = createManagedSession({ id: 'test', workingDirectory: allowed }, workspace, { messagesLoaded: true })
  const manager = new SessionManager()
  ;(manager as any).sessions.set(managed.id, managed)
  spyOn(backend, 'resolveBackendContext').mockReturnValue({ provider: 'muse' } as ReturnType<typeof backend.resolveBackendContext>)
  spyOn(workspaces, 'loadWorkspaceConfig').mockReturnValue({ defaults: { workingDirectory: allowed } } as ReturnType<typeof workspaces.loadWorkspaceConfig>)
  expect(() => manager.updateWorkingDirectory(managed.id, outside)).toThrow('configured workspace or project')
  expect(managed.workingDirectory).toBe(allowed)
  managed.isProcessing = true
  expect(() => manager.updateWorkingDirectory(managed.id, allowed)).toThrow('during a turn')
})

test('the linked project settings authorize its directory and a missing project fails closed', () => {
  const root = mkdtempSync(join(tmpdir(), 'native-cwd-project-'))
  const projectDir = join(root, 'project')
  mkdirSync(projectDir)
  const workspace = { id: 'test', slug: 'test', name: 'Test', rootPath: root, createdAt: 0 }
  const managed = createManagedSession({ id: 'test', projectId: 'project', workingDirectory: projectDir }, workspace, { messagesLoaded: true })
  const manager = new SessionManager() as any
  spyOn(workspaces, 'loadWorkspaceConfig').mockReturnValue({ defaults: {} } as ReturnType<typeof workspaces.loadWorkspaceConfig>)
  const project = spyOn(projects, 'loadProjectById').mockReturnValue({ config: { workingDirectory: projectDir } } as ReturnType<typeof projects.loadProjectById>)
  expect(manager.resolveNativeWorkingDirectory(managed, projectDir)).toBe(projectDir)
  project.mockReturnValue(null)
  expect(() => manager.resolveNativeWorkingDirectory(managed, projectDir)).toThrow('project is unavailable')
})
