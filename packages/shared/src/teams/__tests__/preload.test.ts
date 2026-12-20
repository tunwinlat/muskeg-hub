import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { addProfile, hasTeams, saveTeam } from '../index.ts';
import { preloadedTeamTools } from '../../agent/session-scoped-tools.ts';
import { setSessionRoleResolver } from '../../agent/session-role.ts';

let root: string;

/** A team in an arbitrary field: preloading must not depend on what a team does. */
function makeTeam(slug: string, name: string, description: string) {
  saveTeam(root, slug, { name, description, lead: 'lead', charter: `# ${name}` });
  addProfile(root, slug, { id: 'lead', name: `${name} Lead`, role: 'Lead', instructions: 'Lead the team.' });
  addProfile(root, slug, { id: 'specialist', name: 'Specialist', role: 'Specialist', instructions: 'Do the work.' });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'teams-preload-test-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('hasTeams', () => {
  it('is false without a teams folder, an empty one, or folders without TEAM.md', () => {
    expect(hasTeams(root)).toBe(false);
    mkdirSync(join(root, 'teams', 'draft'), { recursive: true });
    mkdirSync(join(root, 'teams', 'Not A Slug'), { recursive: true });
    expect(hasTeams(root)).toBe(false);
  });

  it('is true once any team exists', () => {
    makeTeam('legal-review', 'Legal Review', 'Contracts and compliance');
    expect(hasTeams(root)).toBe(true);
  });
});

describe('preloadedTeamTools', () => {
  it('loads nothing when the workspace has no teams', () => {
    expect(preloadedTeamTools(root, {})).toEqual([]);
    expect(preloadedTeamTools(root, null)).toEqual([]);
  });

  it('loads assign_team for a chief session, whatever the teams cover', () => {
    makeTeam('finance', 'Finance', 'Budgets, forecasts and reporting');
    makeTeam('field-research', 'Field Research', 'Interviews and surveys');
    expect(preloadedTeamTools(root, {})).toEqual(['assign_team', 'check_delegations']);
  });

  it('loads delegate_to_member for a team lead and nothing for a member', () => {
    makeTeam('finance', 'Finance', 'Budgets, forecasts and reporting');
    expect(preloadedTeamTools(root, { team: { teamSlug: 'finance', profileId: 'lead' } })).toEqual(['delegate_to_member', 'check_delegations']);
    expect(preloadedTeamTools(root, { team: { teamSlug: 'finance', profileId: 'specialist' } })).toEqual([]);
    expect(preloadedTeamTools(root, { team: { teamSlug: 'gone', profileId: 'lead' } })).toEqual([]);
  });

  it('loads nothing for hidden or automation-triggered sessions (they get no team context)', () => {
    makeTeam('finance', 'Finance', 'Budgets, forecasts and reporting');
    expect(preloadedTeamTools(root, { hidden: true })).toEqual([]);
    expect(preloadedTeamTools(root, { triggeredBy: { automationId: 'a' } })).toEqual([]);
  });

  // Team workers: a delegated member of a team with workers on gets the worker tools up front; a worker
  // session (no team binding, so it would read as a chief) gets nothing.
  describe('with team workers', () => {
    afterEach(() => setSessionRoleResolver(null));

    function workersOn(slug: string) {
      // The block is read by loadTeam (workers: enabled: true), whatever else the team has
      const path = join(root, 'teams', slug, 'TEAM.md');
      writeFileSync(path, readFileSync(path, 'utf8').replace(/^---\n/, '---\nworkers:\n  enabled: true\n'));
    }

    it('gives a delegated member list_workers and delegate_to_worker, but not a lead, a user-driven member chat or a team with workers off', () => {
      makeTeam('finance', 'Finance', 'Budgets');
      const member = { id: 'member-session', team: { teamSlug: 'finance', profileId: 'specialist' } };
      setSessionRoleResolver(id => (id === 'member-session' ? 'delegated' : 'user'));
      // workers off: nothing
      expect(preloadedTeamTools(root, member)).toEqual([]);
      workersOn('finance');
      expect(preloadedTeamTools(root, member)).toEqual(['list_workers', 'delegate_to_worker', 'check_delegations']);
      expect(preloadedTeamTools(root, { id: 'member-session', team: { teamSlug: 'finance', profileId: 'missing' } })).toEqual([]);
      expect(preloadedTeamTools(root, { id: 'lead-session', team: { teamSlug: 'finance', profileId: 'lead' } })).toEqual(['delegate_to_member', 'check_delegations']);
      // a user-driven chat is not a delegated member
      expect(preloadedTeamTools(root, { id: 'chat', team: { teamSlug: 'finance', profileId: 'specialist' } })).toEqual([]);
    });

    it('a worker session gets nothing, though it has no team binding and the workspace has teams', () => {
      makeTeam('finance', 'Finance', 'Budgets');
      setSessionRoleResolver(id => (id === 'worker-session' ? 'worker' : 'user'));
      expect(preloadedTeamTools(root, { id: 'worker-session' })).toEqual([]);
      expect(preloadedTeamTools(root, { id: 'other-session' })).toEqual(['assign_team', 'check_delegations']);
    });
  });
});
