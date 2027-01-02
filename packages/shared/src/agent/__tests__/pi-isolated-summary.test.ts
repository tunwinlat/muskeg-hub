import { afterAll, expect, it } from 'bun:test';
import { copyFileSync, mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const previousConfigDir = process.env.CRAFT_CONFIG_DIR;
const configDir = mkdtempSync(join(tmpdir(), 'pi-summary-config-'));
process.env.CRAFT_CONFIG_DIR = configDir;
copyFileSync(join(import.meta.dir, '../../../../../apps/electron/resources/config-defaults.json'), join(configDir, 'config-defaults.json'));
const { PiAgent } = await import('../pi-agent.ts');
afterAll(() => {
  if (previousConfigDir === undefined) delete process.env.CRAFT_CONFIG_DIR;
  else process.env.CRAFT_CONFIG_DIR = previousConfigDir;
  rmSync(configDir, { recursive: true, force: true });
});

function makeAgent(mode: string) {
  const root = mkdtempSync(join(tmpdir(), 'pi-summary-'));
  const log = join(root, 'messages');
  const agent = new PiAgent({ provider: 'pi', providerType: 'pi_compat', authType: 'api_key_with_endpoint',
    isHeadless: true, workspace: { id: 'test', name: 'test', rootPath: root } as any,
    envOverrides: { FIXTURE_LOG: log, FIXTURE_MODE: mode },
    runtime: { paths: { node: process.execPath, piServer: join(import.meta.dir, 'fixtures/pi-isolated-child.cjs') },
      piAuthProvider: 'openai', customEndpoint: { api: 'openai-completions' }, customModels: ['test'] },
  } as any);
  (agent as any).getPiAuth = async () => undefined;
  return { agent, log };
}
async function until(predicate: () => boolean) {
  for (let i = 0; i < 500; i++) { if (predicate()) return; await Bun.sleep(10); }
  throw new Error('fixture did not reach barrier');
}
const lines = (file: string) => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : [];

it('drains the exact child after a successful isolated completion', async () => {
  const { agent, log } = makeAgent('success');
  const op = agent.startIsolatedSummary('synthetic prompt', { deadlineMs: 5000, beforeSend: () => {} });
  expect(await op.result).toBe('synthetic');
  await op.drained;
  expect(lines(log).filter(x => x === 'mini_completion')).toHaveLength(1);
  expect(() => agent.startIsolatedSummary('again', { deadlineMs: 100, beforeSend: () => {} })).toThrow();
}, 10000);

it('returns a deadline refusal before delayed child close and never writes again', async () => {
  const { agent, log } = makeAgent('stall');
  const op = agent.startIsolatedSummary('synthetic prompt', { deadlineMs: 1000, beforeSend: () => {} });
  const rejected = op.result.catch(error => error);
  await until(() => lines(log).includes('mini_completion'));
  const child = (agent as any).subprocess;
  op.cancel();
  expect((await rejected).message).toContain('cancelled');
  let drained = false;
  void op.drained.then(() => { drained = true; });
  await Bun.sleep(50);
  expect(drained).toBe(false);
  (agent as any).send({ type: 'mini_completion', id: 'late', prompt: 'late' });
  await op.drained;
  expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  expect(lines(log).filter(x => x === 'mini_completion')).toHaveLength(1);
}, 10000);

it('fences pending startup before it can spawn after a deadline', async () => {
  const { agent, log } = makeAgent('success');
  let release!: () => void;
  (agent as any).getPiAuth = () => new Promise(resolve => { release = () => resolve(undefined); });
  const op = agent.startIsolatedSummary('synthetic', { deadlineMs: 100, beforeSend: () => {} });
  await expect(op.result).rejects.toThrow('deadline');
  await op.drained;
  release();
  await Bun.sleep(100);
  expect(existsSync(log)).toBe(false);
}, 10000);

it('fences a delayed postInit continuation before it can start a child', async () => {
  const { agent, log } = makeAgent('success');
  let release!: () => void;
  agent.postInit = () => new Promise(resolve => { release = () => resolve({ authInjected: true }); });
  const op = agent.startIsolatedSummary('synthetic', { deadlineMs: 100, beforeSend: () => {} });
  await expect(op.result).rejects.toThrow('deadline');
  await op.drained;
  release();
  await Bun.sleep(100);
  expect(existsSync(log)).toBe(false);
}, 10000);

it('drains a child stalled before readiness on deadline', async () => {
  const { agent, log } = makeAgent('readiness');
  const op = agent.startIsolatedSummary('synthetic', { deadlineMs: 500, beforeSend: () => {} });
  await expect(op.result).rejects.toThrow('deadline');
  expect(lines(log)).toContain('init');
  await op.drained;
  expect(lines(log)).not.toContain('mini_completion');
}, 10000);

it('refuses immediately before dispatch when the guard throws', async () => {
  const { agent, log } = makeAgent('success');
  const op = agent.startIsolatedSummary('synthetic', { deadlineMs: 5000, beforeSend: () => { throw new Error('revoked'); } });
  await expect(op.result).rejects.toThrow('revoked');
  await op.drained;
  expect(lines(log)).not.toContain('mini_completion');
}, 10000);

it('times out a stalled completion and closes its child', async () => {
  const { agent, log } = makeAgent('stall');
  const op = agent.startIsolatedSummary('synthetic', { deadlineMs: 750, beforeSend: () => {} });
  await expect(op.result).rejects.toThrow('deadline');
  await op.drained;
  expect(lines(log).filter(x => x === 'mini_completion')).toHaveLength(1);
}, 10000);
