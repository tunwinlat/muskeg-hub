import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { getModels } from '@earendil-works/pi-ai/compat';
import {
  CODEX_EXTENDED_CONTEXT_ENV,
  CODEX_EXTENDED_CONTEXT_WINDOW,
  DEFAULT_PI_CONTEXT_OVERRIDES,
  resolvePiContextWindowOverride,
  setPiContextOverrides,
  withPiContextOverride,
} from '../pi-context-overrides.ts';
import { getAllPiModels, getPiModelsForAuthProvider } from '../models-pi.ts';

const ON = { [CODEX_EXTENDED_CONTEXT_ENV]: '1' };
const OFF = {};
const CODEX_IDS = Object.keys(DEFAULT_PI_CONTEXT_OVERRIDES['openai-codex']!);

const ambientGate = process.env[CODEX_EXTENDED_CONTEXT_ENV];
beforeEach(() => {
  // The gate may be set in the environment that runs the tests (a deployed server sets it).
  delete process.env[CODEX_EXTENDED_CONTEXT_ENV];
});
afterEach(() => {
  setPiContextOverrides();
  if (ambientGate === undefined) delete process.env[CODEX_EXTENDED_CONTEXT_ENV];
  else process.env[CODEX_EXTENDED_CONTEXT_ENV] = ambientGate;
});

describe('resolvePiContextWindowOverride', () => {
  it('keeps the ten ids the vendor patch listed, all at 872k', () => {
    expect(CODEX_IDS.sort()).toEqual([
      'gpt-5.6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-6-astra', 'gpt-6-luna', 'gpt-6-sol',
      'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6.2-astra', 'gpt-6.2-sol',
    ]);
    expect(Object.values(DEFAULT_PI_CONTEXT_OVERRIDES['openai-codex']!).every(w => w === CODEX_EXTENDED_CONTEXT_WINDOW)).toBe(true);
    expect(CODEX_EXTENDED_CONTEXT_WINDOW).toBe(872_000);
  });

  it('does nothing unless the env gate is exactly 1', () => {
    for (const env of [OFF, { [CODEX_EXTENDED_CONTEXT_ENV]: '0' }, { [CODEX_EXTENDED_CONTEXT_ENV]: 'true' }, { [CODEX_EXTENDED_CONTEXT_ENV]: '' }]) {
      expect(resolvePiContextWindowOverride('openai-codex', 'gpt-6.2-sol', 272_000, env)).toBeUndefined();
    }
    expect(resolvePiContextWindowOverride('openai-codex', 'gpt-6.2-sol', 272_000, ON)).toBe(872_000);
  });

  it('applies per provider and id, with or without the pi/ prefix', () => {
    expect(resolvePiContextWindowOverride('openai-codex', 'pi/gpt-6-sol', 272_000, ON)).toBe(872_000);
    // Same id under another provider, an unlisted Codex id, and no provider: the catalog stays.
    expect(resolvePiContextWindowOverride('openai', 'gpt-6-sol', 272_000, ON)).toBeUndefined();
    expect(resolvePiContextWindowOverride('openai-codex', 'gpt-9-new', 272_000, ON)).toBeUndefined();
    expect(resolvePiContextWindowOverride(undefined, 'gpt-6-sol', 272_000, ON)).toBeUndefined();
  });

  it('never lowers a window, and ignores invalid map values', () => {
    expect(resolvePiContextWindowOverride('openai-codex', 'gpt-6-sol', 872_000, ON)).toBeUndefined();
    expect(resolvePiContextWindowOverride('openai-codex', 'gpt-6-sol', 1_000_000, ON)).toBeUndefined();
    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, '900000' as unknown as number]) {
      expect(resolvePiContextWindowOverride('p', 'm', 100, ON, { p: { m: bad } })).toBeUndefined();
    }
  });

  it('is driven by a configurable map', () => {
    const map = { 'openai-codex': { 'gpt-7': 500_000 }, custom: { 'm-1': 64_000 } };
    expect(resolvePiContextWindowOverride('openai-codex', 'gpt-7', 272_000, ON, map)).toBe(500_000);
    // Replaced, not merged: the default ids are gone from this map.
    expect(resolvePiContextWindowOverride('openai-codex', 'gpt-6-sol', 272_000, ON, map)).toBeUndefined();
    setPiContextOverrides(map);
    process.env[CODEX_EXTENDED_CONTEXT_ENV] = '1';
    expect(withPiContextOverride({ id: 'gpt-7', provider: 'openai-codex', contextWindow: 272_000 }).contextWindow).toBe(500_000);
    setPiContextOverrides();
    expect(withPiContextOverride({ id: 'gpt-7', provider: 'openai-codex', contextWindow: 272_000 }).contextWindow).toBe(272_000);
  });
});

describe('withPiContextOverride', () => {
  it('returns a copy and leaves the input untouched', () => {
    const model: Readonly<{ id: string; provider: string; contextWindow: number; maxTokens: number }> =
      Object.freeze({ id: 'gpt-6.2-sol', provider: 'openai-codex', contextWindow: 272_000, maxTokens: 128_000 });
    const out = withPiContextOverride(model, ON);
    expect(out).toEqual({ ...model, contextWindow: 872_000 });
    expect(out).not.toBe(model);
    expect(model.contextWindow).toBe(272_000);
  });

  it('returns the same object when nothing applies', () => {
    const model = { id: 'gpt-6.2-sol', provider: 'openai-codex', contextWindow: 272_000 };
    expect(withPiContextOverride(model, OFF)).toBe(model);
    const other = { id: 'claude-x', provider: 'anthropic', contextWindow: 200_000 };
    expect(withPiContextOverride(other, ON)).toBe(other);
  });
});

describe('picker and catalog', () => {
  const catalog = getModels('openai-codex');

  it('never mutates the pi-ai catalog, with the gate on or off', () => {
    const before = catalog.map(m => [m.id, m.contextWindow]);
    process.env[CODEX_EXTENDED_CONTEXT_ENV] = '1';
    getPiModelsForAuthProvider('openai-codex');
    getAllPiModels();
    expect(getModels('openai-codex').map(m => [m.id, m.contextWindow])).toEqual(before);
    // The vendor patch is gone: without Craft's override no listed id reaches the extended window.
    for (const id of CODEX_IDS) {
      const entry = catalog.find(m => m.id === id);
      if (entry) expect(entry.contextWindow).toBeLessThan(CODEX_EXTENDED_CONTEXT_WINDOW);
    }
  });

  it('shows the catalog windows with the gate off and the extended window with it on', () => {
    const windows = () => new Map(getPiModelsForAuthProvider('openai-codex').map(m => [m.id, m.contextWindow]));
    const off = windows();
    for (const m of catalog) expect(off.get(`pi/${m.id}`)).toBe(m.contextWindow);
    process.env[CODEX_EXTENDED_CONTEXT_ENV] = '1';
    const on = windows();
    for (const m of catalog) {
      const expected = CODEX_IDS.includes(m.id) && m.contextWindow < CODEX_EXTENDED_CONTEXT_WINDOW ? CODEX_EXTENDED_CONTEXT_WINDOW : m.contextWindow;
      expect(on.get(`pi/${m.id}`)).toBe(expected);
    }
  });
});
