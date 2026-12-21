import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import type { StoredSession } from '../types.ts'
import {
  clearPendingPlanExecution,
  getPendingPlanExecution,
  getSessionFilePath,
  loadSession,
  markCompactionComplete,
  markPendingPlanExecutionDispatched,
  saveSession,
  setPendingPlanExecution,
} from '../storage.ts'

function makeTmpDir(): string {
  const dir = join(tmpdir(), `pending-plan-test-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

function makeStoredSession(workspaceRootPath: string): StoredSession {
  return {
    id: 'session-1',
    workspaceRootPath,
    createdAt: 1000,
    lastUsedAt: 1000,
    messages: [],
    tokenUsage: {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      contextTokens: 0,
      costUsd: 0,
    },
  } as StoredSession
}

describe('pending plan execution persistence', () => {
  let workspaceRoot: string

  beforeEach(async () => {
    workspaceRoot = makeTmpDir()
    await saveSession(makeStoredSession(workspaceRoot))
  })

  afterEach(() => {
    if (existsSync(workspaceRoot)) {
      rmSync(workspaceRoot, { recursive: true, force: true })
    }
  })

  it('defaults executionDispatched to false and persists transitions', async () => {
    await setPendingPlanExecution(workspaceRoot, 'session-1', '/tmp/plan.md', 'draft snapshot')

    expect(getPendingPlanExecution(workspaceRoot, 'session-1')).toEqual({
      planPath: '/tmp/plan.md',
      draftInputSnapshot: 'draft snapshot',
      awaitingCompaction: true,
      executionDispatched: false,
    })

    expect(await markPendingPlanExecutionDispatched(workspaceRoot, 'session-1')).toBe(false)
    await markCompactionComplete(workspaceRoot, 'session-1')
    expect(await markPendingPlanExecutionDispatched(workspaceRoot, 'session-1')).toBe(true)
    expect(await markPendingPlanExecutionDispatched(workspaceRoot, 'session-1')).toBe(false)

    expect(getPendingPlanExecution(workspaceRoot, 'session-1')).toEqual({
      planPath: '/tmp/plan.md',
      draftInputSnapshot: 'draft snapshot',
      awaitingCompaction: false,
      executionDispatched: true,
    })
  })

  it('clears a pending plan, and leaves the file alone when nothing is pending', async () => {
    const path = getSessionFilePath(workspaceRoot, 'session-1')
    const untouched = statSync(path).mtimeMs
    await new Promise(resolve => setTimeout(resolve, 15))
    // Runs on every user message: no rewrite (concurrent sends used to race on the .tmp file).
    await Promise.all([
      clearPendingPlanExecution(workspaceRoot, 'session-1'),
      clearPendingPlanExecution(workspaceRoot, 'session-1'),
    ])
    expect(statSync(path).mtimeMs).toBe(untouched)

    await setPendingPlanExecution(workspaceRoot, 'session-1', '/tmp/plan.md')
    await clearPendingPlanExecution(workspaceRoot, 'session-1')
    expect(getPendingPlanExecution(workspaceRoot, 'session-1')).toBeNull()
  })

  it('matches the full loader for portable paths, damaged rows and legacy headers', () => {
    const path = getSessionFilePath(workspaceRoot, 'session-1')
    const pending = { planPath: '{{SESSION_PATH}}/plan.md', awaitingCompaction: true }
    const header = { id: 'session-1', workspaceRootPath: '~', pendingPlanExecution: pending }
    const cases = [
      JSON.stringify(header) + '\n{broken\n',
      '\n' + JSON.stringify(header) + '\n',
      JSON.stringify({ ...header, workingDirectory: 42 }) + '\n',
      '{broken\n',
      JSON.stringify({ ...header, padding: 'x'.repeat(1024 * 1024) }) + '\n',
      JSON.stringify({ ...header, pendingPlanExecution: undefined }) + '\n',
    ]
    for (const content of cases) {
      writeFileSync(path, content)
      const stored = loadSession(workspaceRoot, 'session-1')?.pendingPlanExecution
      expect(getPendingPlanExecution(workspaceRoot, 'session-1')).toEqual(stored
        ? { ...stored, executionDispatched: stored.executionDispatched === true }
        : null)
    }
    expect(getPendingPlanExecution(workspaceRoot, 'missing')).toBeNull()
  })

  it('rejects a valid prefix padded beyond the header cap with an invalid continuation', () => {
    const path = getSessionFilePath(workspaceRoot, 'session-1')
    const header = JSON.stringify({ id: 'session-1', workspaceRootPath: workspaceRoot,
      pendingPlanExecution: { planPath: '/plan.md', awaitingCompaction: true } })
    writeFileSync(path, header + ' '.repeat(1024 * 1024) + 'invalid\n')
    expect(loadSession(workspaceRoot, 'session-1')).toBeNull()
    expect(getPendingPlanExecution(workspaceRoot, 'session-1')).toBeNull()
  })

  it('does not promote a recovery sidecar during a lookup', () => {
    const path = getSessionFilePath(workspaceRoot, 'missing-main')
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path + '.tmp', JSON.stringify({ id: 'missing-main', workspaceRootPath: workspaceRoot,
      pendingPlanExecution: { planPath: '/plan.md', awaitingCompaction: true } }) + '\n')
    expect(getPendingPlanExecution(workspaceRoot, 'missing-main')).toBeNull()
    expect(existsSync(path)).toBe(false)
    expect(existsSync(path + '.tmp')).toBe(true)
  })
})
