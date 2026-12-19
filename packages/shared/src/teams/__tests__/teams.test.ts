import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  addProfile,
  deleteProfile,
  deleteTeam,
  loadTeam,
  loadTeams,
  teamErrorInfo,
  TeamStorageError,
  saveProfile,
  saveTeam,
  toKebabId,
  validateTeam,
  getTeamSetupInfo,
} from '../index.ts';
import type { LlmConnection } from '../../config/llm-connections.ts';

let root: string;

const connections: LlmConnection[] = [
  {
    slug: 'claude-max',
    name: 'Claude Max',
    providerType: 'anthropic',
    authType: 'oauth',
    models: ['claude-opus-5-5', { id: 'claude-haiku-5' } as any],
    defaultModel: 'claude-opus-5-5',
  } as LlmConnection,
  {
    slug: 'local',
    name: 'Local',
    providerType: 'openai_compat',
    authType: 'none',
    models: [],
  } as unknown as LlmConnection,
];
const opts = { connections, defaultConnection: 'claude-max' };

function makeTeam() {
  saveTeam(root, 'cyber-security', {
    name: 'Cyber Security',
    description: 'Offensive and defensive security assessments',
    icon: '🛡️',
    lead: 'security-lead',
    charter: '# Mission\n\nKeep things secure.',
  });
  addProfile(root, 'cyber-security', {
    id: 'security-lead',
    name: 'Security Lead',
    role: 'Team lead — plans assessments and assigns work',
    description: 'Plans and coordinates',
    llmConnection: 'claude-max',
    model: 'claude-opus-5-5',
    thinkingLevel: 'high',
    instructions: 'Lead the team.',
  });
  addProfile(root, 'cyber-security', {
    name: 'Pen Tester',
    role: 'Offensive testing',
    description: 'Finds vulnerabilities',
    model: 'claude-haiku-5',
    sources: ['github'],
    skills: ['threat-model'],
    instructions: 'Test things.\n\n- Report to the lead.',
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'teams-test-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('teams storage', () => {
  it('returns [] when there is no teams folder', () => {
    expect(loadTeams(root)).toEqual([]);
  });

  it('round-trips TEAM.md and profiles', () => {
    makeTeam();
    const teams = loadTeams(root);
    expect(teams).toHaveLength(1);
    const team = teams[0]!;
    expect(team.slug).toBe('cyber-security');
    expect(team.name).toBe('Cyber Security');
    expect(team.icon).toBe('🛡️');
    expect(team.lead).toBe('security-lead');
    expect(team.charter).toBe('# Mission\n\nKeep things secure.');
    expect(team.issues).toBeUndefined();
    expect(team.profiles.map(p => p.id)).toEqual(['security-lead', 'pen-tester']);

    const tester = team.profiles[1]!;
    expect(tester.sources).toEqual(['github']);
    expect(tester.skills).toEqual(['threat-model']);
    expect(tester.instructions).toBe('Test things.\n\n- Report to the lead.');
    expect(team.profiles[0]!.thinkingLevel).toBe('high');

    // Arrays are YAML block lists
    const raw = readFileSync(tester.path, 'utf-8');
    expect(raw).toContain('sources:\n  - github\n');
    expect(raw.startsWith('---\nname: Pen Tester\nrole: Offensive testing\n')).toBe(true);

    // Saving without changes is stable
    saveProfile(root, 'cyber-security', 'pen-tester', {});
    expect(readFileSync(tester.path, 'utf-8')).toBe(raw);
  });

  it('puts the lead first even if not alphabetically first', () => {
    saveTeam(root, 'alpha', { name: 'Alpha', description: 'd', lead: 'zed' });
    addProfile(root, 'alpha', { id: 'zed', name: 'Zed', role: 'Lead', instructions: 'x' });
    addProfile(root, 'alpha', { name: 'Amy', role: 'Member', instructions: 'x' });
    expect(loadTeam(root, 'alpha')!.profiles.map(p => p.id)).toEqual(['zed', 'amy']);
  });

  it('sorts teams by name and tolerates broken files', () => {
    saveTeam(root, 'b-team', { name: 'Beta', description: 'd', lead: 'x' });
    saveTeam(root, 'a-team', { name: 'Zulu', description: 'd', lead: 'x' });
    mkdirSync(join(root, 'teams', 'broken', 'profiles'), { recursive: true });
    writeFileSync(join(root, 'teams', 'broken', 'TEAM.md'), '---\nname: [unclosed\n---\nbody');
    writeFileSync(join(root, 'teams', 'broken', 'profiles', 'Bad Name.md'), 'x');
    writeFileSync(join(root, 'teams', 'broken', 'profiles', 'ok.md'), '---\nthinkingLevel: extreme\n---\nhi');

    const teams = loadTeams(root);
    expect(teams.map(t => t.slug)).toEqual(['b-team', 'broken', 'a-team']);
    const broken = teams.find(t => t.slug === 'broken')!;
    expect(broken.issues!.some(i => i.includes('invalid frontmatter'))).toBe(true);
    expect(broken.issues!.some(i => i.includes('Bad Name.md'))).toBe(true);
    expect(broken.issues!.some(i => i.includes('invalid thinkingLevel'))).toBe(true);
    expect(teams.find(t => t.slug === 'b-team')!.issues!.some(i => i.includes('Lead profile "x" not found'))).toBe(true);
  });

  it('saveTeam preserves unknown keys and updates fields', () => {
    makeTeam();
    const file = join(root, 'teams', 'cyber-security', 'TEAM.md');
    writeFileSync(file, readFileSync(file, 'utf-8').replace('lead: security-lead', 'lead: security-lead\ncustom: keep-me'));
    saveTeam(root, 'cyber-security', { description: 'New description', icon: '' });
    const raw = readFileSync(file, 'utf-8');
    expect(raw).toContain('custom: keep-me');
    expect(raw).not.toContain('icon:');
    const team = loadTeam(root, 'cyber-security')!;
    expect(team.description).toBe('New description');
    expect(team.charter).toBe('# Mission\n\nKeep things secure.');
  });

  it('addProfile derives unique kebab ids and first profile becomes lead', () => {
    saveTeam(root, 'ops', { name: 'Ops', description: 'd' });
    const a = addProfile(root, 'ops', { name: 'Site Reliability Engineer', role: 'SRE' });
    const b = addProfile(root, 'ops', { name: 'Site Reliability Engineer', role: 'SRE' });
    expect(a).toBe('site-reliability-engineer');
    expect(b).toBe('site-reliability-engineer-2');
    expect(loadTeam(root, 'ops')!.lead).toBe(a);
    expect(() => addProfile(root, 'ops', { id: a, name: 'X', role: 'Y' })).toThrow(/already exists/);
    expect(() => addProfile(root, 'ops', { name: 'X', role: '' })).toThrow(/role/);
    expect(() => addProfile(root, 'nope', { name: 'X', role: 'Y' })).toThrow(/not found/);
  });

  it('saveProfile updates and clears fields', () => {
    makeTeam();
    saveProfile(root, 'cyber-security', 'pen-tester', { model: '', sources: [], role: 'Red team', instructions: 'New body' });
    const p = loadTeam(root, 'cyber-security')!.profiles.find(x => x.id === 'pen-tester')!;
    expect(p.model).toBeUndefined();
    expect(p.sources).toEqual([]);
    expect(p.skills).toEqual(['threat-model']);
    expect(p.role).toBe('Red team');
    expect(p.instructions).toBe('New body');
    expect(() => saveProfile(root, 'cyber-security', 'pen-tester', { thinkingLevel: 'bogus' as any })).toThrow(/thinkingLevel/);
    expect(() => saveProfile(root, 'cyber-security', 'ghost', {})).toThrow(/not found/);
  });

  it('deleteProfile refuses the lead', () => {
    makeTeam();
    expect(() => deleteProfile(root, 'cyber-security', 'security-lead')).toThrow(/lead/);
    deleteProfile(root, 'cyber-security', 'pen-tester');
    expect(loadTeam(root, 'cyber-security')!.profiles.map(p => p.id)).toEqual(['security-lead']);
    expect(() => deleteProfile(root, 'cyber-security', 'pen-tester')).toThrow(/not found/);
  });

  it('deleteTeam removes the folder', () => {
    makeTeam();
    deleteTeam(root, 'cyber-security');
    expect(existsSync(join(root, 'teams', 'cyber-security'))).toBe(false);
    expect(() => deleteTeam(root, 'cyber-security')).toThrow(/not found/);
  });

  it('rejects path traversal and invalid slugs/ids', () => {
    makeTeam();
    for (const bad of ['../evil', '..', 'a/b', 'A', 'a.b', '', '/etc', 'a\\b']) {
      expect(() => saveTeam(root, bad, { name: 'x' })).toThrow(/Invalid team slug/);
      expect(() => deleteTeam(root, bad)).toThrow(/Invalid team slug/);
      expect(loadTeam(root, bad)).toBeNull();
    }
    for (const bad of ['../../x', 'a/b', 'X', 'a.md']) {
      expect(() => addProfile(root, 'cyber-security', { id: bad, name: 'x', role: 'y' })).toThrow(/Invalid profile id/);
      expect(() => saveProfile(root, 'cyber-security', bad, {})).toThrow(/Invalid profile id/);
      expect(() => deleteProfile(root, 'cyber-security', bad)).toThrow(/Invalid profile id/);
    }
    expect(() => saveTeam(root, 'cyber-security', { lead: '../x' })).toThrow(/Invalid profile id/);
    expect(existsSync(join(root, 'evil'))).toBe(false);
  });

  it('toKebabId', () => {
    expect(toKebabId('Security Lead')).toBe('security-lead');
    expect(toKebabId('  Café — Ops!! ')).toBe('cafe-ops');
    expect(toKebabId('🛡️')).toBe('');
  });
});

describe('validateTeam', () => {
  it('passes a well-formed team (with warnings for missing sources/skills)', () => {
    makeTeam();
    const result = validateTeam(root, 'cyber-security', opts);
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
    expect(result.warnings.some(w => w.includes('source "github"'))).toBe(true);
    expect(result.warnings.some(w => w.includes('skill "threat-model"'))).toBe(true);
  });

  it('reports errors and warnings', () => {
    makeTeam();
    saveTeam(root, 'cyber-security', { description: '' });
    saveProfile(root, 'cyber-security', 'pen-tester', { llmConnection: 'nope', instructions: '' });
    saveProfile(root, 'cyber-security', 'security-lead', { model: 'gpt-0' });
    const result = validateTeam(root, 'cyber-security', opts);
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes('missing "description"'))).toBe(true);
    expect(result.errors.some(e => e.includes('unknown llmConnection "nope"'))).toBe(true);
    expect(result.errors.some(e => e.includes('pen-tester.md: instructions'))).toBe(true);
    expect(result.warnings.some(w => w.includes('model "gpt-0"'))).toBe(true);
  });

  it('flags missing lead, lone lead and invalid thinking level', () => {
    saveTeam(root, 'solo', { name: 'Solo', description: 'd', lead: 'boss' });
    let result = validateTeam(root, 'solo', opts);
    expect(result.errors.some(e => e.includes('Lead profile "boss" not found'))).toBe(true);

    addProfile(root, 'solo', { id: 'boss', name: 'Boss', role: 'Lead', instructions: 'x' });
    const file = join(root, 'teams', 'solo', 'profiles', 'boss.md');
    writeFileSync(file, readFileSync(file, 'utf-8').replace('role: Lead', 'role: Lead\nthinkingLevel: huge'));
    result = validateTeam(root, 'solo', opts);
    expect(result.errors.some(e => e.includes('invalid thinkingLevel'))).toBe(true);
    expect(result.warnings).toContain('Team has no members besides the lead');
  });

  it('handles unknown or invalid teams', () => {
    expect(validateTeam(root, 'missing', opts).errors[0]).toMatch(/not found/);
    expect(validateTeam(root, '../x', opts).errors[0]).toMatch(/Invalid team slug/);
  });
});

describe('getTeamSetupInfo', () => {
  it('lists connections with model ids, default flag, skills and sources', () => {
    mkdirSync(join(root, 'skills', 'threat-model'), { recursive: true });
    writeFileSync(join(root, 'skills', 'threat-model', 'SKILL.md'), '---\nname: Threat Model\ndescription: STRIDE\n---\nbody');
    const info = getTeamSetupInfo(root, opts);
    expect(info.connections[0]).toEqual({
      slug: 'claude-max', name: 'Claude Max', providerType: 'anthropic',
      models: ['claude-opus-5-5', 'claude-haiku-5'], defaultModel: 'claude-opus-5-5', isDefault: true,
    });
    expect(info.connections[1]!.isDefault).toBeUndefined();
    expect(info.skills.some(s => s.slug === 'threat-model' && s.name === 'Threat Model')).toBe(true);
    expect(Array.isArray(info.sources)).toBe(true);
  });

  it('prefers the workspace default connection', () => {
    writeFileSync(join(root, 'config.json'), JSON.stringify({ id: 'ws', name: 'WS', defaults: { defaultLlmConnection: 'local' } }));
    const info = getTeamSetupInfo(root, opts);
    expect(info.connections.find(c => c.isDefault)?.slug).toBe('local');
  });
});

describe('stable message codes (#39)', () => {
  it('mutation errors carry a code and parameters next to the English text', () => {
    saveTeam(root, 'blue', { name: 'Blue', description: 'd', lead: 'x' });
    const fail = (fn: () => void) => { try { fn(); } catch (e) { return e; } throw new Error('expected a failure'); };

    const missing = fail(() => addProfile(root, 'nope', { name: 'A', role: 'B' }));
    expect(missing).toBeInstanceOf(TeamStorageError);
    expect((missing as Error).message).toBe('Team "nope" not found');
    expect(teamErrorInfo(missing)).toEqual({ code: 'teamNotFound', params: { slug: 'nope' } });

    expect(teamErrorInfo(fail(() => addProfile(root, 'blue', { name: '', role: 'B' })))).toEqual({ code: 'profileNameRequired' });
    expect(teamErrorInfo(fail(() => saveProfile(root, 'blue', 'ghost', {})))).toEqual({ code: 'profileNotFound', params: { id: 'ghost', slug: 'blue' } });
    expect(teamErrorInfo(fail(() => saveTeam(root, 'Bad Slug', { name: 'x' })))?.code).toBe('invalidTeamSlug');
    expect(teamErrorInfo(fail(() => addProfile(root, 'blue', { name: 'A', role: 'B', thinkingLevel: 'extreme' as never })))?.code).toBe('invalidThinkingLevel');
  });

  it('teamErrorInfo is undefined for an uncoded or foreign error', () => {
    expect(teamErrorInfo(new TeamStorageError('plain'))).toBeUndefined();
    expect(teamErrorInfo(new Error('x'))).toBeUndefined();
    expect(teamErrorInfo(undefined)).toBeUndefined();
  });

  it('load issues carry codes at the same index as the English issues', () => {
    mkdirSync(join(root, 'teams', 'broken', 'profiles'), { recursive: true });
    writeFileSync(join(root, 'teams', 'broken', 'TEAM.md'), '---\ndescription: d\n---\nbody');
    writeFileSync(join(root, 'teams', 'broken', 'profiles', 'Bad Name.md'), 'x');
    writeFileSync(join(root, 'teams', 'broken', 'profiles', 'ok.md'), '---\nthinkingLevel: extreme\n---\nhi');
    const broken = loadTeam(root, 'broken')!;
    expect(broken.issueCodes).toHaveLength(broken.issues!.length);
    const byCode = (code: string) => broken.issueCodes!.findIndex(c => c?.code === code);
    expect(broken.issues![byCode('invalidProfileFileName')]).toContain('Bad Name.md');
    expect(broken.issueCodes![byCode('invalidThinkingLevelIn')]!.params).toMatchObject({ file: 'profiles/ok.md', value: 'extreme' });
    const missing = broken.issueCodes!.filter(c => c?.code === 'missingField').map(c => c!.params!.field);
    expect(missing).toContain('name');
    expect(missing).toContain('lead');
    expect(missing).toContain('role');
  });

  it('a clean team has no issues and no codes', () => {
    makeTeam();
    const team = loadTeam(root, 'cyber-security')!;
    expect(team.issues).toBeUndefined();
    expect(team.issueCodes).toBeUndefined();
  });
});
