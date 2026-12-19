/**
 * #29: a media call's abort signal and progress reach the client; a cancelled call saves nothing
 * and a deleted session's media folder is not recreated. Isolated (mock.module): the connections,
 * credentials and the provider client are fakes.
 */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LlmConnection } from '../../config/llm-connections.ts';
import type { MediaOutput } from '../types.ts';

const CONNECTIONS = [
  {
    slug: 'venice', name: 'Venice', baseUrl: 'https://venice.example.test/api/v1', mediaApi: { style: 'venice' },
    mediaModels: [
      { id: 'img', role: 'image' },
      { id: 'edit', role: 'image-edit' },
      { id: 'vid', role: 'text-to-video' },
    ],
  },
] as unknown as LlmConnection[];

mock.module('../../config/storage.ts', () => ({
  getLlmConnections: () => CONNECTIONS,
  getLlmConnection: (slug: string) => CONNECTIONS.find(c => c.slug === slug) ?? null,
  loadStoredConfig: () => ({ llmConnections: CONNECTIONS, defaultLlmConnection: 'venice' }),
}));
mock.module('../../credentials/manager.ts', () => ({
  getCredentialManager: () => ({ getLlmApiKey: async () => 'test-key' }),
}));

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 9, 9]);

/** What the fake client does for the next call. */
type VideoImpl = (onProgress?: (m: string) => void, signal?: AbortSignal) => Promise<MediaOutput>;
type ImageImpl = (signal?: AbortSignal) => Promise<MediaOutput>;
let videoImpl: VideoImpl;
let imageImpl: ImageImpl;
const videoCalls: Array<{ onProgress?: unknown; signal?: unknown }> = [];
let imageCalls = 0;
const endpoints: Array<{ mediaDir?: string }> = [];

mock.module('../client.ts', () => ({
  sniffMimeType: (_bytes: Uint8Array, fallback = 'application/octet-stream') => fallback,
  inferMediaApiStyle: () => 'openai',
  generateImage: async (ep: { mediaDir?: string }, _model: unknown, _req: unknown, signal?: AbortSignal) => { endpoints.push(ep); imageCalls++; return imageImpl(signal); },
  editImage: async (_ep: unknown, _model: unknown, _req: unknown, _image: unknown, signal?: AbortSignal) => { imageCalls++; return imageImpl(signal); },
  generateVideo: async (ep: { mediaDir?: string }, _model: unknown, _req: unknown, _image: unknown, onProgress?: (m: string) => void, signal?: AbortSignal) => {
    endpoints.push(ep);
    videoCalls.push({ onProgress, signal });
    return videoImpl(onProgress, signal);
  },
}));

const { runGenerateImage, runGenerateVideo } = await import('../service.ts');
const { MediaStore } = await import('../store.ts');

let root: string;
let sessionDir: string;
let dataDir: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'media-abort-'));
  sessionDir = join(root, 'sessions', 's1');
  dataDir = join(sessionDir, 'data');
  mkdirSync(dataDir, { recursive: true });
  videoCalls.length = 0;
  endpoints.length = 0;
  imageCalls = 0;
  videoImpl = async () => ({ bytes: MP4, mimeType: 'video/mp4' });
  imageImpl = async () => ({ bytes: PNG, mimeType: 'image/png' });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A streamed output (#31): the video is a temp file, not bytes in memory. */
function streamedOutput(): MediaOutput & { filePath: string } {
  const filePath = join(root, 'stream.tmp');
  writeFileSync(filePath, MP4);
  return { bytes: MP4, mimeType: 'video/mp4', filePath };
}

test('the call\'s signal and progress sink reach the provider client', async () => {
  const controller = new AbortController();
  const seen: string[] = [];
  videoImpl = async (onProgress) => { onProgress?.('Generating video (~42%, 120s)'); return { bytes: MP4, mimeType: 'video/mp4' }; };
  const result = await runGenerateVideo({ dataFolderPath: dataDir, sessionConnection: 'venice', signal: controller.signal, onProgress: m => seen.push(m) }, { prompt: 'a fox' });
  expect(videoCalls[0]!.signal).toBe(controller.signal);
  expect(seen).toEqual(['Generating video (~42%, 120s)']);
  expect(existsSync(result.asset.path)).toBe(true);
});

test('Stop while the video job runs: the client\'s abort error comes through, nothing is saved', async () => {
  const controller = new AbortController();
  videoImpl = async (_p, signal) => {
    controller.abort();
    const error = Object.assign(new Error('cancelled'), { name: 'AbortError', jobId: 'job-1' });
    if (signal?.aborted) throw error;
    return { bytes: MP4, mimeType: 'video/mp4' };
  };
  const err = await runGenerateVideo({ dataFolderPath: dataDir, sessionConnection: 'venice', signal: controller.signal }, { prompt: 'p' }).catch(e => e);
  expect(err).toMatchObject({ name: 'AbortError', jobId: 'job-1' });
  expect(existsSync(join(dataDir, 'media'))).toBe(false);
});

test('Stop just as the job finished: the output is dropped (temp file too), not saved', async () => {
  const controller = new AbortController();
  const out = streamedOutput();
  videoImpl = async () => { controller.abort(); return out; };
  const err = await runGenerateVideo({ dataFolderPath: dataDir, sessionConnection: 'venice', signal: controller.signal }, { prompt: 'p' }).catch(e => e);
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).name).toBe('AbortError');
  expect(existsSync(join(dataDir, 'media'))).toBe(false);
  expect(existsSync(out.filePath)).toBe(false);
});

test('image generation and edits: a call cancelled mid-request saves nothing', async () => {
  const controller = new AbortController();
  imageImpl = async () => { controller.abort(); return { bytes: PNG, mimeType: 'image/png' }; };
  const err = await runGenerateImage({ dataFolderPath: dataDir, sessionConnection: 'venice', signal: controller.signal }, { prompt: 'p' }).catch(e => e);
  expect((err as Error).name).toBe('AbortError');
  expect(existsSync(join(dataDir, 'media'))).toBe(false);
});

test('an already-cancelled call never reaches the provider', async () => {
  const signal = AbortSignal.abort();
  const image = await runGenerateImage({ dataFolderPath: dataDir, sessionConnection: 'venice', signal }, { prompt: 'p' }).catch(e => e);
  const video = await runGenerateVideo({ dataFolderPath: dataDir, sessionConnection: 'venice', signal }, { prompt: 'p' }).catch(e => e);
  expect((image as Error).name).toBe('AbortError');
  expect((video as Error).name).toBe('AbortError');
  expect(imageCalls).toBe(0);
  expect(videoCalls).toHaveLength(0);
});

test('session deleted while the job ran: no media folder is recreated, the temp file is removed', async () => {
  const out = streamedOutput();
  videoImpl = async () => { rmSync(sessionDir, { recursive: true, force: true }); return out; };
  const err = await runGenerateVideo({ dataFolderPath: dataDir, sessionConnection: 'venice' }, { prompt: 'p' }).catch(e => e);
  expect((err as Error).message).toContain('session no longer exists');
  expect(existsSync(sessionDir)).toBe(false);
  expect(readdirSync(join(root, 'sessions'))).toEqual([]);
  expect(existsSync(out.filePath)).toBe(false);
});

test('MediaStore.save refuses a missing session folder, and still creates data/media in a live one', () => {
  const gone = join(root, 'sessions', 'gone', 'data');
  expect(() => new MediaStore(gone).save({ bytes: PNG, mimeType: 'image/png' }, { model: 'm', connection: 'c', prompt: 'p' }))
    .toThrow('This session no longer exists');
  expect(existsSync(join(root, 'sessions', 'gone'))).toBe(false);

  // An older session may have no data folder yet: the session folder is what must exist.
  rmSync(dataDir, { recursive: true, force: true });
  const asset = new MediaStore(dataDir).save({ bytes: PNG, mimeType: 'image/png' }, { model: 'm', connection: 'c', prompt: 'p' });
  expect(existsSync(asset.path)).toBe(true);
});

test('streamed outputs are staged in the session media folder, so save is a same-folder rename (#31)', async () => {
  const staged = join(dataDir, 'media', '.partial-test');
  videoImpl = async () => {
    mkdirSync(join(dataDir, 'media'), { recursive: true });
    writeFileSync(staged, MP4);
    return { mimeType: 'video/mp4', filePath: staged };
  };
  const result = await runGenerateVideo({ dataFolderPath: dataDir }, { prompt: 'a clip' });
  expect(endpoints[0]?.mediaDir).toBe(new MediaStore(dataDir).dir);
  expect(existsSync(staged)).toBe(false);
  expect(existsSync(result.asset.path)).toBe(true);
  expect(readdirSync(join(dataDir, 'media')).filter(f => f.startsWith('.partial-'))).toEqual([]);
  await runGenerateImage({ dataFolderPath: dataDir }, { prompt: 'p' });
  expect(endpoints[1]?.mediaDir).toBe(new MediaStore(dataDir).dir);
});
