/**
 * #31 P5: a real video run (service → client → pinned transport, loopback provider) stages the
 * download as `<data>/media/.partial-*` — not in os.tmpdir() — and saving renames that same file
 * into place (same inode: no cross-filesystem copy). Isolated: connections and credentials are fakes.
 */
import { afterAll, expect, mock, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LlmConnection } from '../../config/llm-connections.ts';

const MP4_HEAD = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0]);

const root = mkdtempSync(join(tmpdir(), 'craft-media-staging-'));
const dataDir = join(root, 'sessions', 's1', 'data');
mkdirSync(dataDir, { recursive: true });
const mediaDir = join(dataDir, 'media');
let stagedIno: number | undefined;
let stagedPath: string | undefined;

const server = http.createServer((req, res) => {
  req.resume();
  if (req.url === '/v1/videos' && req.method === 'POST') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"id":"j1"}'); return; }
  if (req.url === '/v1/videos/j1') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"status":"completed"}'); return; }
  if (req.url === '/v1/videos/j1/content') {
    res.writeHead(200, { 'content-type': 'video/mp4' });
    res.write(MP4_HEAD);
    // Finish only once the client has a staged file, and remember which file it is.
    const wait = setInterval(() => {
      const partial = existsSync(mediaDir) ? readdirSync(mediaDir).find(f => f.startsWith('.partial-')) : undefined;
      if (!partial) return;
      clearInterval(wait);
      stagedPath = join(mediaDir, partial);
      stagedIno = statSync(stagedPath).ino;
      res.end(Buffer.alloc(4096, 1));
    }, 5);
    return;
  }
  res.writeHead(404).end();
});
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const port = (server.address() as { port: number }).port;
afterAll(() => { server.closeAllConnections(); server.close(); rmSync(root, { recursive: true, force: true }); });

const CONNECTIONS = [{
  slug: 'local', name: 'Local', baseUrl: `http://127.0.0.1:${port}/v1`, mediaApi: { style: 'openai' },
  mediaModels: [{ id: 'vid', role: 'text-to-video' }],
}] as unknown as LlmConnection[];
mock.module('../../config/storage.ts', () => ({
  getLlmConnections: () => CONNECTIONS,
  getLlmConnection: (slug: string) => CONNECTIONS.find(c => c.slug === slug) ?? null,
  loadStoredConfig: () => ({ llmConnections: CONNECTIONS, defaultLlmConnection: 'local' }),
}));
mock.module('../../credentials/manager.ts', () => ({
  getCredentialManager: () => ({ getLlmApiKey: async () => 'test-key' }),
}));

const { runGenerateVideo } = await import('../service.ts');

test('runGenerateVideo stages under <data>/media/.partial-* and renames that file into place', async () => {
  const tmpPartials = () => readdirSync(tmpdir()).filter(f => f.startsWith('.partial-')).length;
  const before = tmpPartials();
  const result = await runGenerateVideo({ dataFolderPath: dataDir, sessionConnection: 'local' }, { prompt: 'a clip' });
  expect(stagedPath?.startsWith(join(mediaDir, '.partial-'))).toBe(true);
  expect(result.asset.path.startsWith(mediaDir)).toBe(true);
  expect(result.asset.mimeType).toBe('video/mp4');
  expect(statSync(result.asset.path).ino).toBe(stagedIno!); // renamed, not copied
  expect(statSync(result.asset.path).size).toBe(MP4_HEAD.length + 4096);
  expect(readdirSync(mediaDir).filter(f => f.startsWith('.partial-'))).toEqual([]);
  expect(tmpPartials()).toBe(before);
}, 30_000);
