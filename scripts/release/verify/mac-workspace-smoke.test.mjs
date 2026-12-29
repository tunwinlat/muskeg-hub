import { test } from 'node:test'
import assert from 'node:assert/strict'
import { workspaceSmoke } from './mac-workspace-smoke.mjs'

function fixture() {
  const projects = [], teams = []
  let activeWorkspace = null
  return {
    projects, teams,
    async switchWorkspace(workspaceId) { activeWorkspace = workspaceId },
    async createProject(_ws, input) {
      const project = { ...input, id: 'p1', slug: 'release-smoke-project' }
      projects.push({ config: project }); return project
    },
    async getProjects() { return projects },
    async getProject(_ws, id) { return projects.find(p => p.config.id === id) },
    async saveTeam(ws, slug, input) { if (activeWorkspace !== ws) return { success: false, error: 'Workspace not found' }; teams.push({ slug, ...input }); return { success: true } },
    async listTeams(ws) { return activeWorkspace === ws ? teams : [] },
  }
}

test('create then verify existing workspace data', async () => {
  const api = fixture()
  const created = await workspaceSmoke(api, 'ws', 'create')
  assert.deepEqual(await workspaceSmoke(api, 'ws', 'verify'), created)
  assert.equal(api.projects.length, 1)
  assert.equal(api.teams.length, 1)
})

test('reject missing or altered team and failed mutation', async () => {
  const api = fixture()
  await workspaceSmoke(api, 'ws', 'create')
  api.teams[0].description = 'changed'
  await assert.rejects(workspaceSmoke(api, 'ws', 'verify'), /team missing or changed/)
  const failing = fixture()
  failing.saveTeam = async () => ({ success: false, error: 'denied' })
  await assert.rejects(workspaceSmoke(failing, 'ws', 'create'), /team creation failed: denied/)
})

test('reject missing project on restart', async () => {
  await assert.rejects(workspaceSmoke(fixture(), 'ws', 'verify'), /project missing or changed/)
})
