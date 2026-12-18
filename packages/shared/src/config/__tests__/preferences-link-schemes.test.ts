/**
 * Tests for the per-device "always allow" list of link schemes (`allowedLinkSchemes`).
 *
 * `CONFIG_DIR` is captured at module load from `CRAFT_CONFIG_DIR`, so each scenario runs in a
 * subprocess with its own temp dir (same pattern as `preferences-ui-language.test.ts`).
 */
import { describe, it, expect } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { pathToFileURL } from 'url';

const PREFS_MODULE = pathToFileURL(join(import.meta.dir, '..', 'preferences.ts')).href;

function run(configDir: string, body: string): { exitCode: number; stdout: string; stderr: string } {
  const script = `
    const m = await import(${JSON.stringify(PREFS_MODULE)});
    ${body}
  `;
  const result = Bun.spawnSync([process.execPath, '--eval', script], {
    env: { ...process.env, CRAFT_CONFIG_DIR: configDir },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { exitCode: result.exitCode ?? -1, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

function withDir<T>(fn: (configDir: string, prefsFile: string) => T): T {
  const configDir = mkdtempSync(join(tmpdir(), 'preferences-link-schemes-'));
  try {
    return fn(configDir, join(configDir, 'preferences.json'));
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
}

describe('allowedLinkSchemes store', () => {
  it('stores a scheme lower-cased, without the colon', () => {
    withDir((dir, file) => {
      const r = run(dir, `console.log(m.addPersistedAllowedLinkScheme(' VSCode: '), JSON.stringify(m.getPersistedAllowedLinkSchemes()));`);
      expect(r.stderr).toBe('');
      expect(r.stdout.trim()).toBe('true ["vscode"]');
      expect(JSON.parse(readFileSync(file, 'utf-8')).allowedLinkSchemes).toEqual(['vscode']);
    });
  });

  it('refuses a malformed scheme and writes nothing', () => {
    withDir((dir, file) => {
      const r = run(dir, `
        const bad = ['', '1abc', 'a b', 'a/b', 'vs\\ncode', 'x'.repeat(65), '../x', 'ünï', 42, null];
        console.log(JSON.stringify(bad.map((s) => m.addPersistedAllowedLinkScheme(s))));
        console.log(JSON.stringify(m.getPersistedAllowedLinkSchemes()));
      `);
      expect(r.stderr).toBe('');
      const [results = "", stored = ""] = r.stdout.trim().split("\n");
      expect(JSON.parse(results)).toEqual(Array(10).fill(false));
      expect(JSON.parse(stored)).toEqual([]);
      expect(() => readFileSync(file, 'utf-8')).toThrow();
    });
  });

  it('stores a duplicate once', () => {
    withDir((dir, file) => {
      const r = run(dir, `
        console.log(m.addPersistedAllowedLinkScheme('obsidian'), m.addPersistedAllowedLinkScheme('OBSIDIAN:'));
      `);
      expect(r.stdout.trim()).toBe('true true');
      expect(JSON.parse(readFileSync(file, 'utf-8')).allowedLinkSchemes).toEqual(['obsidian']);
    });
  });

  it('refuses the 101st scheme and keeps the first 100', () => {
    withDir((dir, file) => {
      const r = run(dir, `
        const results = [];
        for (let i = 0; i < 101; i++) results.push(m.addPersistedAllowedLinkScheme('s' + i));
        console.log(results.filter(Boolean).length, results[100]);
        console.log(m.addPersistedAllowedLinkScheme('s0'));
      `);
      expect(r.stderr).toBe('');
      const [counts, again] = r.stdout.trim().split("\n") as [string, string];
      expect(counts).toBe('100 false');
      // A scheme already on the full list still reports success
      expect(again).toBe('true');
      expect(JSON.parse(readFileSync(file, 'utf-8')).allowedLinkSchemes).toHaveLength(100);
    });
  });

  it('drops stored garbage on read and keeps the valid entries', () => {
    withDir((dir, file) => {
      writeFileSync(file, JSON.stringify({
        allowedLinkSchemes: ['vscode', 'JavaScript:', 7, null, '', 'a b', {}, 'obsidian'],
      }));
      const r = run(dir, `console.log(JSON.stringify(m.getPersistedAllowedLinkSchemes()));`);
      expect(r.stderr).toBe('');
      // Normalised, malformed entries gone. (The URL blocklist still denies javascript: itself.)
      expect(JSON.parse(r.stdout.trim())).toEqual(['vscode', 'javascript', 'obsidian']);
    });
  });

  it('reads a non-array value as an empty list', () => {
    withDir((dir, file) => {
      writeFileSync(file, JSON.stringify({ allowedLinkSchemes: 'vscode' }));
      const r = run(dir, `console.log(JSON.stringify(m.getPersistedAllowedLinkSchemes()));`);
      expect(JSON.parse(r.stdout.trim())).toEqual([]);
    });
  });
});
