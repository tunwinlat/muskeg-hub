import { describe, expect, it } from 'bun:test';
import { codexRuntimeStale, shouldRestartCodexRuntime, type CodexRuntimeShape } from './runtime-restart.ts';

const base: CodexRuntimeShape = { profile: 'standard', cwd: '/path/to/project', mediaOn: false };

describe('Codex app-server restart (#42: media models change image_generation)', () => {
  it('media models appear: restarts between turns, so the new server starts with image_generation disabled', () => {
    expect(shouldRestartCodexRuntime(base, { ...base, mediaOn: true }, true, false)).toBe(true);
  });

  it('media models disappear: restarts between turns, so the new server starts with image_generation enabled', () => {
    expect(shouldRestartCodexRuntime({ ...base, mediaOn: true }, base, true, false)).toBe(true);
  });

  it('nothing changed: no restart, whichever way media is', () => {
    expect(shouldRestartCodexRuntime(base, base, true, false)).toBe(false);
    expect(shouldRestartCodexRuntime({ ...base, mediaOn: true }, { ...base, mediaOn: true }, true, false)).toBe(false);
  });

  it('never mid-turn: a change is held until the turn is over', () => {
    expect(shouldRestartCodexRuntime(base, { ...base, mediaOn: true }, true, true)).toBe(false);
    expect(shouldRestartCodexRuntime({ ...base, mediaOn: true }, base, true, true)).toBe(false);
    expect(shouldRestartCodexRuntime(base, { ...base, mediaOn: true }, true, false)).toBe(true); // and applies after it
  });

  it('the existing triggers still restart: profile, cwd, Private folders; and no running server is stale', () => {
    expect(codexRuntimeStale(base, { ...base, profile: 'restricted' }, true)).toBe(true);
    expect(codexRuntimeStale(base, { ...base, cwd: '/path/to/other' }, true)).toBe(true);
    expect(codexRuntimeStale(base, base, false)).toBe(true);
    expect(codexRuntimeStale(undefined, base, true)).toBe(true);
    expect(codexRuntimeStale(base, base, true)).toBe(false);
  });
});
