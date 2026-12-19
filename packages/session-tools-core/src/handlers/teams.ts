import type { SessionToolContext, TeamDelegationReport, TeamDelegationStarted } from '../context.ts';
import type { ToolResult } from '../types.ts';
import { errorResponse, successResponse } from '../response.ts';

/**
 * Agent Teams tools. The work happens in the host's `ctx.teams` (team files, sessions, delegation
 * tracking); these handlers validate arguments and format results for the model.
 */

function unavailable(): ToolResult {
  return errorResponse('Agent Teams are not available in this session.');
}

async function run(ctx: SessionToolContext, task: (teams: NonNullable<SessionToolContext['teams']>) => Promise<string>): Promise<ToolResult> {
  if (!ctx.teams) return unavailable();
  try {
    return successResponse(await task(ctx.teams));
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : String(error));
  }
}

const required = (value: unknown, name: string): string => {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} is required.`);
  return value.trim();
};

function describeStarted(started: TeamDelegationStarted, what: string): string {
  return [
    `${what}: ${started.profileName} (${started.role}, ${started.teamName}) is working on it in session "${started.sessionName}" (id ${started.sessionId})${started.model ? ` on ${started.model}` : ''}, permission mode ${started.permissionMode}.`,
    ...(started.permissionNote ? [started.permissionNote] : []),
    'This returned immediately. The result will arrive as a message in this conversation when that session finishes (it wakes you), and failures are reported the same way.',
    'Meanwhile: continue with other work, delegate more in parallel, or end your turn and wait. Use check_delegations to see progress, send_agent_message to steer it, read_session to read its conversation.',
  ].join('\n');
}

const STATUS_LABEL: Record<TeamDelegationReport['status'], string> = {
  running: 'running',
  delivered: 'delivered',
  failed: 'FAILED',
  stopped: 'stopped',
};

function ago(ms: number): string {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  return `${Math.round(s / 3600)}h ago`;
}

export async function handleListTeams(ctx: SessionToolContext): Promise<ToolResult> {
  return run(ctx, teams => teams.listTeams());
}

export async function handleTeamSetupInfo(ctx: SessionToolContext): Promise<ToolResult> {
  return run(ctx, teams => teams.setupInfo());
}

export async function handleTeamValidate(ctx: SessionToolContext, args: { team: string }): Promise<ToolResult> {
  return run(ctx, async teams => {
    const result = await teams.validate(required(args?.team, 'team'));
    const lines = [result.valid ? `Team "${args.team}" is valid.` : `Team "${args.team}" has errors — fix them and validate again.`];
    if (result.errors.length) lines.push('', 'Errors:', ...result.errors.map(e => `- ${e}`));
    if (result.warnings.length) lines.push('', 'Warnings:', ...result.warnings.map(w => `- ${w}`));
    return lines.join('\n');
  });
}

export async function handleAssignTeam(ctx: SessionToolContext, args: { team: string; task: string; title?: string; permissionMode?: string }): Promise<ToolResult> {
  return run(ctx, async teams => describeStarted(await teams.assignTeam({
    team: required(args?.team, 'team'),
    task: required(args?.task, 'task'),
    title: args.title,
    permissionMode: args.permissionMode,
  }), 'Assigned'));
}

export async function handleDelegateToMember(ctx: SessionToolContext, args: { member: string; task: string; title?: string; permissionMode?: string }): Promise<ToolResult> {
  return run(ctx, async teams => describeStarted(await teams.delegateToMember({
    member: required(args?.member, 'member'),
    task: required(args?.task, 'task'),
    title: args.title,
    permissionMode: args.permissionMode,
  }), 'Delegated'));
}

export async function handleHandoverToTeam(ctx: SessionToolContext, args: { team: string; task: string; summary: string; title?: string; permissionMode?: string }): Promise<ToolResult> {
  return run(ctx, async teams => describeStarted(await teams.handoverToTeam({
    team: required(args?.team, 'team'),
    task: required(args?.task, 'task'),
    summary: required(args?.summary, 'summary'),
    title: args.title,
    permissionMode: args.permissionMode,
  }), 'Handed over'));
}

export async function handleCheckDelegations(ctx: SessionToolContext): Promise<ToolResult> {
  return run(ctx, async teams => {
    const reports = await teams.checkDelegations();
    if (reports.length === 0) return 'You have not delegated anything from this session.';
    const lines = reports.map(r => {
      if (r.private) return `- Private delegation — ${STATUS_LABEL[r.status]} — session ${r.sessionId}`;
      const state = r.status === 'running'
        ? (r.working ? 'running (working now)' : 'running (idle — waiting for a reply?)')
        : r.status === 'failed' && r.dismissed ? `${STATUS_LABEL.failed} (dismissed by user)` : STATUS_LABEL[r.status];
      return `- ${r.title} — ${r.profileName} (${r.role}, ${r.teamName}) — ${state}, started ${ago(r.startedAt)}, updated ${ago(r.updatedAt)} — session ${r.sessionId}${r.summary ? `\n  ${r.summary.replace(/\n/g, '\n  ')}` : ''}`;
    });
    const failed = reports.filter(r => r.status === 'failed').length;
    // A failure the user dismissed is still a failure (it delivered nothing); the user only marked it as seen
    const dismissed = reports.filter(r => r.status === 'failed' && !r.private && r.dismissed).length;
    const running = reports.filter(r => r.status === 'running').length;
    return [
      `${running} running, ${reports.length - running - failed} finished, ${failed} failed${dismissed ? ` (${dismissed} dismissed by the user)` : ''}.`,
      ...lines,
      ...(failed ? ['', `Failed work will not deliver anything: retry it, give it to someone else, or do it yourself.${dismissed ? ' "Dismissed by user" means the user acknowledged the failure in the UI; the work still did not deliver.' : ''}`] : []),
    ].join('\n');
  });
}

export async function handleReadSession(ctx: SessionToolContext, args: { sessionId: string; limit?: number; maxCharsPerMessage?: number }): Promise<ToolResult> {
  return run(ctx, teams => teams.readSession({ sessionId: required(args?.sessionId, 'sessionId'), limit: args?.limit, maxCharsPerMessage: args?.maxCharsPerMessage }));
}
