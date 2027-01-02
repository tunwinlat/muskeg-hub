import { describe, expect, it } from 'bun:test';
import { createSessionHeader } from '../jsonl.ts';
import type { StoredSession } from '../types.ts';

function preview(content: string): string | undefined {
  return createSessionHeader({
    id: 'preview-test', workspaceRootPath: '/workspace', createdAt: 1, lastUsedAt: 1,
    messages: [{ id: 'u1', type: 'user', content, timestamp: 1 }],
  } as StoredSession).preview;
}

describe('session header preview', () => {
  it('removes complete edit blocks, tags and mentions in order', () => {
    expect(preview(' Hello <edit_request>private\nedit</edit_request> <b>world</b> [skill:group:name] [source:docs] [file:a] [folder:b] ! ')).toBe('Hello world !');
    expect(preview('<edit_request>one</edit_request>ok<edit_request>two</edit_request>')).toBe('ok');
  });

  it('keeps readable incomplete markup and removes remaining angle brackets', () => {
    expect(preview('before <edit_request>unfinished <b>text</b> <tail')).toBe('before unfinished text tail');
    expect(preview('a <> b > c')).toBe('a b c');
    expect(preview('[file:] [folder:]')).toBe('[file:] [folder:]');
  });

  it('handles repeated markup, whitespace and the 150 character limit', () => {
    expect(preview('<b>x</b> '.repeat(200))).toBe(('x '.repeat(200)).trim().substring(0, 150));
    expect(preview('x'.repeat(151))).toBe('x'.repeat(150));
    expect(preview('<b></b> [source:docs]')).toBeUndefined();
  });
});
