import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { runInNewContext } from 'vm'
import { parse } from 'yaml'

const workflow = parse(readFileSync(join(import.meta.dir, '../../../.github/workflows/release.yml'), 'utf8'))
const jobs = workflow.jobs
const windowsLinux = {
  include_macos: 'false',
  asset_inventory: 'scripts/release/assets-windows-linux.txt',
}
const allPlatforms = {
  include_macos: 'true',
  asset_inventory: 'scripts/release/assets.txt',
}

// Evaluate the workflow's boolean expressions with canonical Actions event, output, and result values.
// Only the hyphenated needs keys require conversion to JavaScript member access.
function shouldRun(expression: string, context: Record<string, unknown>): boolean {
  const javascript = expression.replace(/\bneeds\.([\w-]+)\./g, "needs['$1'].")
  return runInNewContext(javascript, {
    cancelled: () => false,
    startsWith: (value: string, prefix: string) => value.startsWith(prefix),
    ...context,
  }) as boolean
}

const tagPush = { event_name: 'push', ref_type: 'tag', ref: 'refs/tags/v1.0.5' }
const dispatch = { event_name: 'workflow_dispatch', ref_type: 'branch', ref: 'refs/heads/release/1.0.6' }
const branchPush = { ...dispatch, event_name: 'push' }
const succeeded = { result: 'success' }
const skipped = { result: 'skipped' }
const failed = { result: 'failure' }
const cancelled = { result: 'cancelled' }

function assemblyNeeds(
  outputs: Partial<typeof allPlatforms>,
  prerequisite = skipped,
  macDryRun = skipped,
  macSign = skipped,
) {
  return {
    gate: { ...succeeded, outputs },
    build: succeeded,
    'mac-signing-prerequisite': prerequisite,
    'mac-dry-run': macDryRun,
    'mac-sign': macSign,
  }
}

describe('release workflow platform selection', () => {
  test('consumes the inventory gate output without a dispatch override', () => {
    expect(workflow.on.workflow_dispatch).toBeNull()
    expect(jobs.gate.outputs.include_macos).toBe('${{ steps.inventory.outputs.include_macos }}')
    expect(jobs.gate.outputs.asset_inventory).toBe('${{ steps.inventory.outputs.asset_inventory }}')
    expect(jobs.gate.outputs.commit).toBe('${{ steps.commit.outputs.sha }}')
    expect(jobs.gate.steps.find((step: { id?: string }) => step.id === 'commit').run)
      .toContain('test "$sha" = "$GITHUB_SHA"')
    expect(jobs.gate.steps.find((step: { id?: string }) => step.id === 'inventory').run)
      .toContain('bun scripts/release/release-inventory.ts plan "$TAG"')
    for (const job of [jobs.assemble, jobs.publish, jobs['post-release']]) {
      expect(job.env.INCLUDE_MACOS).toBe('${{ needs.gate.outputs.include_macos }}')
      expect(job.env.ASSET_INVENTORY).toBe('${{ needs.gate.outputs.asset_inventory }}')
    }
  })

  test('gates both native Mac builds and the protected signing jobs on explicit eligibility', () => {
    expect(jobs['mac-sign'].needs).toEqual(['gate', 'mac-signing-prerequisite'])
    expect(jobs['mac-sign'].environment).toBe('macos-signing')
    expect(jobs['mac-dry-run'].environment).toBeUndefined()
    expect(jobs['mac-sign'].strategy.matrix.include).toEqual([
      { arch: 'arm64', os: 'macos-15', unpacked: 'mac-arm64' },
      { arch: 'x64', os: 'macos-26-intel', unpacked: 'mac' },
    ])
    for (const job of ['mac-signing-prerequisite', 'mac-sign', 'mac-dry-run']) {
      const allowedEvent = job === 'mac-dry-run' ? dispatch : tagPush
      const otherEvent = job === 'mac-dry-run' ? tagPush : dispatch
      expect(shouldRun(jobs[job].if, { github: allowedEvent, needs: assemblyNeeds(allPlatforms) })).toBe(true)
      expect(shouldRun(jobs[job].if, { github: otherEvent, needs: assemblyNeeds(allPlatforms) })).toBe(false)
      expect(shouldRun(jobs[job].if, { github: branchPush, needs: assemblyNeeds(allPlatforms) })).toBe(false)
      expect(shouldRun(jobs[job].if, { github: allowedEvent, needs: assemblyNeeds(windowsLinux) })).toBe(false)
      expect(shouldRun(jobs[job].if, { github: allowedEvent, needs: assemblyNeeds({}) })).toBe(false)
    }
  })

  test('assembles only when the selected event and platform dependencies completed as expected', () => {
    expect(jobs.assemble.needs).toEqual(['gate', 'build', 'mac-signing-prerequisite', 'mac-dry-run', 'mac-sign'])
    const canAssemble = (github: typeof tagPush, needs: ReturnType<typeof assemblyNeeds>) =>
      shouldRun(jobs.assemble.if, { github, needs })

    const twoPlatforms = assemblyNeeds(windowsLinux)
    expect(canAssemble(dispatch, twoPlatforms)).toBe(true)
    expect(canAssemble(tagPush, twoPlatforms)).toBe(true)
    expect(canAssemble(branchPush, twoPlatforms)).toBe(false)
    expect(canAssemble(tagPush, assemblyNeeds({}))).toBe(false)
    expect(canAssemble(tagPush, assemblyNeeds({ ...windowsLinux, asset_inventory: allPlatforms.asset_inventory }))).toBe(false)
    expect(canAssemble(tagPush, assemblyNeeds(windowsLinux, skipped, skipped, failed))).toBe(false)
    expect(canAssemble(tagPush, { ...twoPlatforms, gate: { ...twoPlatforms.gate, ...failed } })).toBe(false)
    expect(canAssemble(tagPush, { ...twoPlatforms, build: failed })).toBe(false)
    expect(shouldRun(jobs.assemble.if, { github: tagPush, needs: twoPlatforms, cancelled: () => true })).toBe(false)

    expect(canAssemble(dispatch, assemblyNeeds(allPlatforms, skipped, succeeded))).toBe(true)
    expect(canAssemble(dispatch, assemblyNeeds(allPlatforms, skipped, failed))).toBe(false)
    expect(canAssemble(dispatch, assemblyNeeds(allPlatforms, skipped, skipped))).toBe(false)
    expect(canAssemble(tagPush, assemblyNeeds(allPlatforms, succeeded, skipped, succeeded))).toBe(true)
    expect(canAssemble(tagPush, assemblyNeeds(allPlatforms, failed, skipped, skipped))).toBe(false)
    expect(canAssemble(tagPush, assemblyNeeds(allPlatforms, skipped, skipped, succeeded))).toBe(false)
    expect(canAssemble(tagPush, assemblyNeeds(allPlatforms, succeeded, skipped, failed))).toBe(false)
    expect(canAssemble(tagPush, assemblyNeeds(allPlatforms, succeeded, skipped, cancelled))).toBe(false)
  })

  test('requires a successful tag assembly before publication and a successful publish before public verification', () => {
    expect(jobs.publish.environment.name).toBe('release')
    expect(jobs.publish.needs).toEqual(['gate', 'assemble'])
    expect(jobs['post-release'].needs).toEqual(['gate', 'assemble', 'publish'])
    const needs = { gate: succeeded, assemble: succeeded, publish: succeeded }
    for (const job of [jobs.publish, jobs['post-release']]) {
      expect(shouldRun(job.if, { github: tagPush, needs })).toBe(true)
      expect(shouldRun(job.if, { github: dispatch, needs })).toBe(false)
      expect(shouldRun(job.if, { github: branchPush, needs })).toBe(false)
      expect(shouldRun(job.if, { github: tagPush, needs: { ...needs, assemble: skipped } })).toBe(false)
    }
    expect(shouldRun(jobs['post-release'].if, { github: tagPush, needs: { ...needs, publish: failed } })).toBe(false)
  })

  test('checks exact inventory before attestation and when re-downloading release assets', () => {
    const publishSteps = jobs.publish.steps as Array<{ name: string; run?: string; with?: Record<string, string> }>
    const check = publishSteps.findIndex(step => step.name === 'Re-verify the assets')
    const attest = publishSteps.findIndex(step => step.name === 'Attest build provenance')
    expect(publishSteps[check]?.run).toContain('bun scripts/release/release-inventory.ts check "$TAG" assets')
    expect(publishSteps[attest]?.with?.['subject-path']).toBe('assets/*')
    expect(check).toBeLessThan(attest)
    expect(publishSteps.find(step => step.name === 'Re-download and verify the draft')?.run)
      .toContain('bun scripts/release/release-inventory.ts check "$TAG" verify')

    const publicCheck = jobs['post-release'].steps.find(
      (step: { name: string }) => step.name === 'Download and verify the published assets',
    ).run as string
    expect(publicCheck).toContain('bun scripts/release/release-inventory.ts check "$TAG" verify')
    expect(publicCheck).toContain('gh attestation verify "verify/$f"')
    expect(publicCheck).toContain('--source-ref "refs/tags/$TAG"')
    expect(publicCheck).toContain('--deny-self-hosted-runners')
    expect(publicCheck).toEndWith('done < "$ASSET_INVENTORY"\n')
  })

  test('keeps the installed Pi rehearsal on v1.0.6 dispatch only and out of publication', () => {
    const rehearsal = jobs['windows-standalone-dry-run']
    const githubTag = { ...tagPush, ref: 'refs/tags/v1.0.6' }
    const needs = { gate: { ...succeeded, outputs: { tag: 'v1.0.6' } }, build: succeeded }
    expect(rehearsal.needs).toEqual(['gate', 'build'])
    expect(rehearsal.environment).toBeUndefined()
    expect(rehearsal.permissions).toEqual({ contents: 'read' })
    expect(shouldRun(rehearsal.if, { github: dispatch, needs })).toBe(true)
    expect(shouldRun(rehearsal.if, { github: githubTag, needs })).toBe(false)
    expect(shouldRun(rehearsal.if, {
      github: dispatch, needs: { ...needs, gate: { ...succeeded, outputs: { tag: 'v1.0.7' } } },
    })).toBe(false)
    expect(jobs.assemble.needs).not.toContain('windows-standalone-dry-run')
    expect(jobs.publish.needs).not.toContain('windows-standalone-dry-run')
    expect(rehearsal.steps.find((step: { name: string }) =>
      step.name === 'Download the Windows build from this run').with.name).toBe('build-windows-x64')
    expect(rehearsal.steps.find((step: { name: string }) =>
      step.name === 'Upload the synthetic Pi summary').with.path).toEndWith('/result.json')
  })

  test('publishes v1.0.6 only through the existing tag, inventory and provenance checks', () => {
    expect(workflow.on.push).toEqual({ tags: ['v*.*.*'] })
    const github = { ...tagPush, ref: 'refs/tags/v1.0.6' }
    const needs = { gate: succeeded, assemble: succeeded }
    expect(shouldRun(jobs.publish.if, { github, needs })).toBe(true)
    expect(jobs.publish.environment.name).toBe('release')
    expect(JSON.stringify(jobs.publish)).not.toMatch(/WINDOWS_ACCEPTANCE|windows-acceptance\.ts/)
    const steps = jobs.publish.steps
    const index = (name: string) => steps.findIndex((step: { name: string }) => step.name === name)
    const inventory = index('Re-verify the assets')
    const tag = index('Tag points at this commit')
    const attest = index('Attest build provenance')
    expect(inventory).toBeGreaterThanOrEqual(0)
    expect(tag).toBeGreaterThan(inventory)
    expect(attest).toBeGreaterThan(tag)
    for (const write of ['Create the draft release', 'Upload the assets to the draft', 'Publish']) {
      expect(index(write)).toBeGreaterThan(attest)
    }
    const tagCheck = steps[tag].run
    expect(jobs.publish.env.GATE_COMMIT).toBe('${{ needs.gate.outputs.commit }}')
    expect(tagCheck).toContain('gh api "repos/$GH_REPO/git/ref/tags/$TAG"')
    expect(tagCheck).toContain('while [ "$obj_type" = "tag" ]')
    expect(tagCheck).toContain('"$tag_sha" != "$GATE_COMMIT"')
    expect(tagCheck).toContain('"$tag_sha" != "$GITHUB_SHA"')
    expect(tagCheck).toContain('"$tag_sha" != "$(git rev-parse HEAD)"')
    expect(steps[inventory].run).toContain('sha256sum --strict -c SHA256SUMS')
  })
})
