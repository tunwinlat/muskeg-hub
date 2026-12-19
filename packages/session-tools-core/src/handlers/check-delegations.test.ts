import { describe, it, expect } from 'bun:test';
import { handleCheckDelegations } from './teams.ts';
import type { SessionToolContext, TeamDelegationReport } from '../context.ts';

const NOW = Date.now();

function failed(extra: Record<string, unknown> = {}, title = 'Build the API'): TeamDelegationReport {
  return {
    sessionId: 's1', status: 'failed', title, teamName: 'Backend', profileName: 'Dev', role: 'Engineer',
    kind: 'member', working: false, startedAt: NOW - 60_000, updatedAt: NOW - 30_000, ...extra,
  } as TeamDelegationReport;
}

async function output(reports: TeamDelegationReport[]): Promise<string> {
  const ctx = { teams: { checkDelegations: async () => reports } } as unknown as SessionToolContext;
  const result = await handleCheckDelegations(ctx);
  expect(result.isError).toBeFalsy();
  return result.content.map(c => ('text' in c ? c.text : '')).join('\n');
}

describe('handleCheckDelegations: dismissed failures', () => {
  it('an undismissed failure reads FAILED with no dismissed wording', async () => {
    const text = await output([failed()]);
    expect(text).toContain('1 failed.');
    expect(text).toContain('— FAILED, started');
    expect(text).not.toContain('dismissed');
  });

  it('a dismissed failure is still FAILED, marked "dismissed by user", and the footer says it did not deliver', async () => {
    const text = await output([failed({ dismissed: true })]);
    expect(text).toContain('— FAILED (dismissed by user), started');
    expect(text).toContain('1 failed (1 dismissed by the user).');
    expect(text).toContain('the work still did not deliver');
  });

  it('counts dismissed failures separately from other failures', async () => {
    const text = await output([failed({ dismissed: true }, 'a'), failed({}, 'b')]);
    expect(text).toContain('2 failed (1 dismissed by the user).');
    expect(text.match(/FAILED \(dismissed by user\)/g)).toHaveLength(1);
  });

  it('dismissed on a non-failed delegation is ignored', async () => {
    const text = await output([failed({ status: 'delivered', dismissed: true })]);
    expect(text).toContain('1 finished, 0 failed.');
    expect(text).not.toContain('dismissed');
  });

  it('a private delegation never reveals the dismissal', async () => {
    const text = await output([{ sessionId: 's2', status: 'failed', private: true, dismissed: true } as unknown as TeamDelegationReport]);
    expect(text).toContain('Private delegation — FAILED — session s2');
    expect(text).not.toContain('dismissed');
  });
});
