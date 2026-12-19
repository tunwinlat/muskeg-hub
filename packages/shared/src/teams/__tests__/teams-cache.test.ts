import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  addProfile, deleteProfile, deleteTeam, invalidateTeamsCache, loadTeams, loadTeamsCached, saveProfile, saveTeam,
} from '../index.ts';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'teams-cache-'));
  invalidateTeamsCache();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function makeTeam(): void {
  saveTeam(root, 'research', { name: 'Research', description: 'Finds things' });
  addProfile(root, 'research', { id: 'lead', name: 'Lead', role: 'lead' });
  addProfile(root, 'research', { id: 'analyst', name: 'Analyst', role: 'analysis' });
  saveTeam(root, 'research', { lead: 'lead' });
}

describe('loadTeamsCached (#39)', () => {
  it('returns the same parsed teams while nothing changed, equal to a fresh load', () => {
    makeTeam();
    const first = loadTeamsCached(root);
    expect(loadTeamsCached(root)).toBe(first);
    expect(first).toEqual(loadTeams(root));
  });

  it('is empty for a workspace without teams', () => {
    expect(loadTeamsCached(root)).toEqual([]);
  });

  it('sees every kind of change without any invalidation call (a stale list never survives a file change)', () => {
    makeTeam();
    expect(loadTeamsCached(root)[0]!.description).toBe('Finds things');
    saveTeam(root, 'research', { description: 'Finds other things' });
    expect(loadTeamsCached(root)[0]!.description).toBe('Finds other things');

    saveProfile(root, 'research', 'analyst', { role: 'review' });
    expect(loadTeamsCached(root)[0]!.profiles.find(p => p.id === 'analyst')!.role).toBe('review');

    addProfile(root, 'research', { id: 'scribe', name: 'Scribe', role: 'writing' });
    expect(loadTeamsCached(root)[0]!.profiles.map(p => p.id)).toContain('scribe');

    deleteProfile(root, 'research', 'scribe');
    expect(loadTeamsCached(root)[0]!.profiles.map(p => p.id)).not.toContain('scribe');

    saveTeam(root, 'ops', { name: 'Ops' });
    expect(loadTeamsCached(root).map(t => t.slug)).toEqual(['ops', 'research']);

    deleteTeam(root, 'ops');
    expect(loadTeamsCached(root).map(t => t.slug)).toEqual(['research']);
  });

  it('notices an edit made outside the storage functions, even one that keeps the size', () => {
    makeTeam();
    const file = join(root, 'teams', 'research', 'profiles', 'analyst.md');
    loadTeamsCached(root);
    // Same length ("analysis" -> "analyses"), written by hand a little later
    const text = require('fs').readFileSync(file, 'utf-8').replace('analysis', 'analyses');
    writeFileSync(file, text);
    const later = new Date(Date.now() + 5000);
    utimesSync(file, later, later);
    expect(loadTeamsCached(root)[0]!.profiles.find(p => p.id === 'analyst')!.role).toBe('analyses');
  });

  it('picks up a team folder created by hand and a broken file turning valid', () => {
    makeTeam();
    loadTeamsCached(root);
    mkdirSync(join(root, 'teams', 'manual', 'profiles'), { recursive: true });
    writeFileSync(join(root, 'teams', 'manual', 'TEAM.md'), '---\nname: Manual\nlead: boss\n---\n');
    expect(loadTeamsCached(root).map(t => t.slug)).toContain('manual');
    writeFileSync(join(root, 'teams', 'manual', 'profiles', 'boss.md'), '---\nname: Boss\nrole: boss\n---\n');
    const manual = loadTeamsCached(root).find(t => t.slug === 'manual')!;
    expect(manual.profiles.map(p => p.id)).toEqual(['boss']);
    expect(manual.issues ?? []).toEqual([]);
  });

  it('invalidateTeamsCache forces a fresh load of one workspace or of all', () => {
    makeTeam();
    const first = loadTeamsCached(root);
    invalidateTeamsCache(root);
    const second = loadTeamsCached(root);
    expect(second).not.toBe(first);
    expect(second).toEqual(first);
    invalidateTeamsCache();
    expect(loadTeamsCached(root)).not.toBe(second);
  });

  it('keeps workspaces apart', () => {
    const other = mkdtempSync(join(tmpdir(), 'teams-cache-other-'));
    try {
      makeTeam();
      saveTeam(other, 'solo', { name: 'Solo' });
      expect(loadTeamsCached(root).map(t => t.slug)).toEqual(['research']);
      expect(loadTeamsCached(other).map(t => t.slug)).toEqual(['solo']);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('hands out read-only teams: a caller cannot corrupt the cache', () => {
    makeTeam();
    const teams = loadTeamsCached(root);
    expect(() => { (teams[0] as { name: string }).name = 'Hacked'; }).toThrow();
    expect(() => { teams[0]!.profiles.push(teams[0]!.profiles[0]!); }).toThrow();
    expect(loadTeamsCached(root)[0]!.name).toBe('Research');
  });
});

describe('team and profile update shape (#39)', () => {
  beforeEach(makeTeam);

  it('refuses non-text fields in a team update and writes nothing', () => {
    for (const bad of [{ name: {} }, { description: ['a'] }, { icon: 5 }, { lead: {} }, { charter: 7 }, { name: null }]) {
      expect(() => saveTeam(root, 'research', bad as never)).toThrow(/must be text/);
    }
    expect(loadTeams(root)[0]!.name).toBe('Research');
    expect(loadTeams(root)[0]!.issues ?? []).toEqual([]);
  });

  it('refuses a team update that is not an object', () => {
    for (const bad of [null, 'name', 5, ['x']]) {
      expect(() => saveTeam(root, 'research', bad as never)).toThrow(/must be an object/);
    }
  });

  it('refuses wrong types in a profile update (save and add) and writes nothing', () => {
    const before = loadTeams(root)[0]!;
    for (const bad of [{ name: {} }, { role: 3 }, { model: {} }, { instructions: 5 }, { instructions: {} }, { thinkingLevel: [] }]) {
      expect(() => saveProfile(root, 'research', 'analyst', bad as never)).toThrow();
    }
    for (const bad of [{ sources: 'a,b' }, { sources: [1] }, { skills: {} }, { skills: ['ok', null] }]) {
      expect(() => saveProfile(root, 'research', 'analyst', bad as never)).toThrow(/list of text values/);
    }
    expect(() => addProfile(root, 'research', { name: 'X', role: 'y', sources: [{}] } as never)).toThrow(/list of text values/);
    expect(() => addProfile(root, 'research', { name: 'Y', role: 'y', instructions: {} } as never)).toThrow(/must be text/);
    expect(loadTeams(root)[0]).toEqual(before);
  });

  it('still accepts valid updates, including clearing a field with an empty string', () => {
    saveProfile(root, 'research', 'analyst', { description: 'Reads papers', sources: ['a', 'b'], skills: [], instructions: 'Be brief.' });
    saveProfile(root, 'research', 'analyst', { description: '' });
    const analyst = loadTeams(root)[0]!.profiles.find(p => p.id === 'analyst')!;
    expect(analyst.description).toBeUndefined();
    expect(analyst.sources).toEqual(['a', 'b']);
    expect(analyst.instructions).toBe('Be brief.');
  });
});
