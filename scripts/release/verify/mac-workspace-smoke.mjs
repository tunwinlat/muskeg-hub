#!/usr/bin/env node
// Packaged local workspace RPC round trip. Imported by the unit test with an in-memory API.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export async function workspaceSmoke(a, workspaceId, phase) {
  const teamSlug = 'release-smoke-team'
  const projectName = 'Release Smoke Project'
  const description = 'Synthetic packaged smoke data'
  function requireThat(value, message) { if (!value) throw new Error(message) }
  // Team mutations are scoped to the current transport workspace.
  await a.switchWorkspace(workspaceId)
  if (phase === 'create') {
    const project = await a.createProject(workspaceId, { name: projectName, description })
    requireThat(project?.slug && project?.id, 'project creation failed')
    const team = await a.saveTeam(workspaceId, teamSlug, { name: 'Release Smoke Team', description })
    requireThat(team?.success, `team creation failed: ${team?.error}`)
  }
  const projects = await a.getProjects(workspaceId)
  requireThat(Array.isArray(projects), 'project listing invalid')
  const project = projects.find(p => p.config?.name === projectName)
  requireThat(project?.config?.description === description, 'project missing or changed')
  const single = await a.getProject(workspaceId, project.config.id)
  requireThat(single?.config?.slug === project.config.slug, 'project lookup failed')
  const teams = await a.listTeams(workspaceId)
  requireThat(Array.isArray(teams), 'team listing invalid')
  const team = teams.find(t => t.slug === teamSlug)
  requireThat(team?.name === 'Release Smoke Team' && team?.description === description, 'team missing or changed')
  return { projectId: project.config.id, projectSlug: project.config.slug, teamSlug }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , port, phase, seedFile] = process.argv
  if (!/^(create|verify)$/.test(phase ?? '') || !seedFile) throw new Error('usage: mac-workspace-smoke.mjs PORT create|verify SEED')
  const { workspace } = JSON.parse(readFileSync(seedFile, 'utf8'))
  if (typeof workspace?.id !== 'string' || !workspace.id) throw new Error('seed workspace missing')
  const expression = `(${workspaceSmoke.toString()})(a, ${JSON.stringify(workspace.id)}, ${JSON.stringify(phase)})`
  const cdp = fileURLToPath(new URL('./cdp.mjs', import.meta.url))
  execFileSync(process.execPath, [cdp, port, 'eval', expression], { stdio: 'inherit' })
}
