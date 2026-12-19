/** The media index is append-only (#42 O4): a save appends one line, never rewrites what is there. */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MediaStore } from '../store.ts';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
let root: string;
let data: string;
const save = (store: MediaStore, prompt: string) => store.save({ bytes: PNG, mimeType: 'image/png' }, { model: 'm', connection: 'c', prompt });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'media-index-'));
  data = join(root, 'session', 'data');
  mkdirSync(data, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('MediaStore index', () => {
  it('appends one JSON line per save and lists them oldest first', () => {
    const store = new MediaStore(data);
    const a = save(store, 'first');
    const b = save(store, 'second');
    const lines = readFileSync(join(data, 'media', 'index.jsonl'), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!).path).toBe(a.path);
    expect(store.list().map(x => x.path)).toEqual([a.path, b.path]);
    expect(store.lastImage()?.path).toBe(b.path);
    // No whole-file rewrite: the legacy index is never created.
    expect(existsSync(join(data, 'media', 'index.json'))).toBe(false);
  });

  it('a save leaves the bytes already in the index untouched', () => {
    const store = new MediaStore(data);
    save(store, 'first');
    const before = readFileSync(join(data, 'media', 'index.jsonl'), 'utf8');
    const size = statSync(join(data, 'media', 'index.jsonl')).size;
    save(store, 'second');
    const after = readFileSync(join(data, 'media', 'index.jsonl'), 'utf8');
    expect(after.startsWith(before)).toBe(true);
    expect(after.length).toBeGreaterThan(size);
  });

  it('still reads an existing index.json, then the new entries after it, and does not rewrite it', () => {
    const store = new MediaStore(data);
    const old = join(data, 'media', 'old.png');
    mkdirSync(join(data, 'media'), { recursive: true });
    writeFileSync(old, PNG);
    const legacy = JSON.stringify([{ path: old, kind: 'image', mimeType: 'image/png', model: 'm', connection: 'c', prompt: 'old', createdAt: 1 }], null, 2);
    writeFileSync(join(data, 'media', 'index.json'), legacy);
    expect(store.lastImage()?.path).toBe(old);
    const fresh = save(store, 'new');
    expect(store.list().map(x => x.path)).toEqual([old, fresh.path]);
    expect(readFileSync(join(data, 'media', 'index.json'), 'utf8')).toBe(legacy);
  });

  it('skips torn, edited and malformed lines instead of losing the whole index', () => {
    const store = new MediaStore(data);
    const a = save(store, 'first');
    appendFileSync(join(data, 'media', 'index.jsonl'), '{"path": "half\n\nnot json\n{"kind":"image"}\n');
    const b = save(store, 'second');
    expect(store.list().map(x => x.path)).toEqual([a.path, b.path]);
  });

  it('lists only the newest 500 entries', () => {
    const store = new MediaStore(data);
    mkdirSync(join(data, 'media'), { recursive: true });
    const lines = Array.from({ length: 700 }, (_, i) => JSON.stringify({ path: `/nonexistent/${i}.png`, kind: 'image', mimeType: 'image/png', model: 'm', connection: 'c', prompt: `p${i}`, createdAt: i }));
    writeFileSync(join(data, 'media', 'index.jsonl'), `${lines.join('\n')}\n`);
    const listed = store.list();
    expect(listed).toHaveLength(500);
    expect(listed[0]!.prompt).toBe('p200');
    expect(listed.at(-1)!.prompt).toBe('p699');
  });

  it('lastImage returns the newest image that exists, ignoring videos and missing files', () => {
    const store = new MediaStore(data);
    const a = save(store, 'kept');
    const b = save(store, 'gone');
    rmSync(b.path);
    store.save({ bytes: new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]), mimeType: 'video/mp4' }, { model: 'v', connection: 'c', prompt: 'clip' });
    expect(store.lastImage()?.path).toBe(a.path);
  });
});
