import { afterAll, afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverMediaModels, editImage, generateImage, generateVideo, inferMediaApiStyle, sniffMimeType, type MediaEndpoint } from '../client.ts';
import { MediaStore } from '../store.ts';
import type { MediaApiStyle } from '../types.ts';

// Streamed videos are staged in a per-file temp "session" (not os.tmpdir()) and removed afterwards (#31).
const MEDIA_SESSION = mkdtempSync(join(tmpdir(), 'craft-media-test-'));
const MEDIA_DIR = join(MEDIA_SESSION, 'data', 'media');
afterAll(() => rmSync(MEDIA_SESSION, { recursive: true, force: true }));

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 9, 9]);

interface Call { url: string; method: string; json?: any; form?: Record<string, string>; auth: string | null }

function fakeEndpoint(style: MediaApiStyle, routes: Array<(call: Call) => Response | undefined>, paths?: MediaEndpoint['api']['paths']) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const call: Call = { url, method: init?.method ?? 'GET', auth: headers.get('authorization') };
    if (typeof init?.body === 'string') call.json = JSON.parse(init.body);
    if (init?.body instanceof FormData) {
      call.form = {};
      for (const [k, v] of init.body.entries()) call.form[k] = typeof v === 'string' ? v : `<file ${(v as Blob).type}>`;
    }
    calls.push(call);
    for (const route of routes) {
      const res = route(call);
      if (res) return res;
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  const ep: MediaEndpoint = { baseUrl: 'https://api.example.test/v1/', apiKey: 'k', mediaDir: MEDIA_DIR, api: { style, ...(paths && { paths }) }, fetchImpl };
  return { ep, calls };
}

const bin = (bytes: Uint8Array, type: string) => new Response(bytes, { headers: { 'content-type': type } });
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

test('detects file types and API styles', () => {
  expect(sniffMimeType(PNG)).toBe('image/png');
  expect(sniffMimeType(MP4)).toBe('video/mp4');
  expect(sniffMimeType(new Uint8Array([0xff, 0xd8, 0xff, 0]))).toBe('image/jpeg');
  expect(inferMediaApiStyle('https://api.venice.ai/api/v1')).toBe('venice');
  expect(inferMediaApiStyle('https://api.openai.com/v1')).toBe('openai');
});

test('image generation: OpenAI-compatible JSON with b64 or URL results, model defaults merged', async () => {
  const { ep, calls } = fakeEndpoint('venice', [
    c => c.url.endsWith('/images/generations') ? json({ data: [{ b64_json: Buffer.from(PNG).toString('base64') }] }) : undefined,
  ]);
  const out = await generateImage(ep, { id: 'z-image-turbo', role: 'image', defaults: { size: '1024x1024' } }, { prompt: 'a fox', options: { size: '512x512' } });
  expect(out).toEqual({ bytes: PNG, mimeType: 'image/png' });
  expect(calls[0]).toMatchObject({ url: 'https://api.example.test/v1/images/generations', method: 'POST', auth: 'Bearer k' });
  expect(calls[0]!.json).toEqual({ n: 1, size: '512x512', model: 'z-image-turbo', prompt: 'a fox' });

  const viaUrl = fakeEndpoint('openai', [
    c => c.url.endsWith('/images/generations') ? json({ data: [{ url: 'https://cdn.example.test/x.png' }] }) : undefined,
    c => c.url === 'https://cdn.example.test/x.png' ? bin(PNG, 'image/png') : undefined,
  ]);
  expect((await generateImage(viaUrl.ep, { id: 'm', role: 'image' }, { prompt: 'p' })).mimeType).toBe('image/png');
});

test('image generation sends response_format only for dall-e-* or when model defaults ask for it (#42 M7)', async () => {
  const body = async (model: { id: string; role: 'image'; defaults?: Record<string, unknown> }, options?: Record<string, unknown>) => {
    const { ep, calls } = fakeEndpoint('openai', [
      c => c.url.endsWith('/images/generations') ? json({ data: [{ b64_json: Buffer.from(PNG).toString('base64') }] }) : undefined,
    ]);
    await generateImage(ep, model, { prompt: 'a fox', ...(options && { options }) });
    return calls[0]!.json as Record<string, unknown>;
  };
  // GPT image models always return base64 and may reject the parameter
  for (const id of ['gpt-image-1', 'gpt-image-2', 'z-image-turbo']) {
    expect('response_format' in await body({ id, role: 'image' })).toBe(false);
  }
  // dall-e models need it to get base64 instead of a URL
  for (const id of ['dall-e-3', 'dall-e-2', 'DALL-E-3']) {
    expect((await body({ id, role: 'image' })).response_format).toBe('b64_json');
  }
  // model defaults (or the call's options) decide for any model, and win over the dall-e default
  expect((await body({ id: 'gpt-image-1', role: 'image', defaults: { response_format: 'b64_json' } })).response_format).toBe('b64_json');
  expect((await body({ id: 'dall-e-3', role: 'image', defaults: { response_format: 'url' } })).response_format).toBe('url');
  expect((await body({ id: 'dall-e-3', role: 'image' }, { response_format: 'url' })).response_format).toBe('url');
});

test('image edit: Venice JSON with base64 (binary reply) and OpenAI multipart', async () => {
  const venice = fakeEndpoint('venice', [c => c.url.endsWith('/image/edit') ? bin(PNG, 'image/png') : undefined]);
  await editImage(venice.ep, { id: 'qwen-edit', role: 'image-edit' }, { prompt: 'daytime' }, { bytes: PNG, mimeType: 'image/png' });
  expect(venice.calls[0]!.json).toEqual({ model: 'qwen-edit', prompt: 'daytime', image: Buffer.from(PNG).toString('base64') });

  const openai = fakeEndpoint('openai', [c => c.url.endsWith('/images/edits') ? json({ data: [{ b64_json: Buffer.from(PNG).toString('base64') }] }) : undefined]);
  await editImage(openai.ep, { id: 'gpt-image-2', role: 'image-edit' }, { prompt: 'daytime' }, { bytes: PNG, mimeType: 'image/png' });
  expect(openai.calls[0]!.form).toEqual({ model: 'gpt-image-2', prompt: 'daytime', image: '<file image/png>' });

  // Custom path override (e.g. a provider's /image/edit-image)
  const custom = fakeEndpoint('venice', [c => c.url.endsWith('/image/edit-image') ? bin(PNG, 'application/octet-stream') : undefined], { imageEdit: '/image/edit-image' });
  expect((await editImage(custom.ep, { id: 'm', role: 'image-edit' }, { prompt: 'x' }, { bytes: PNG, mimeType: 'image/png' })).mimeType).toBe('image/png');
});

test('Venice video: queue with the image as a data URL, poll until the mp4 arrives', async () => {
  let polls = 0;
  const { ep, calls } = fakeEndpoint('venice', [
    c => c.url.endsWith('/video/queue') ? json({ model: 'wan', queue_id: 'q1' }) : undefined,
    c => c.url.endsWith('/video/retrieve') ? (++polls < 2 ? json({ status: 'PROCESSING', average_execution_time: 100, execution_duration: 40 }) : bin(MP4, 'video/mp4')) : undefined,
  ]);
  const progress: string[] = [];
  const out = await generateVideo(ep, { id: 'wan-i2v', role: 'image-to-video' }, { prompt: 'push in', options: { duration: '5s' } },
    { bytes: PNG, mimeType: 'image/png' }, m => progress.push(m), undefined, 60_000);
  expect(out.mimeType).toBe('video/mp4');
  expect(calls[0]!.json).toMatchObject({ model: 'wan-i2v', prompt: 'push in', duration: '5s', image_url: `data:image/png;base64,${Buffer.from(PNG).toString('base64')}` });
  expect(calls[1]!.json).toEqual({ model: 'wan-i2v', queue_id: 'q1' });
  expect(progress.some(p => p.includes('~40%'))).toBe(true);
}, 30_000);

test('Venice video with download_url, and provider errors are surfaced', async () => {
  const { ep } = fakeEndpoint('venice', [
    c => c.url.endsWith('/video/queue') ? json({ queue_id: 'q2', download_url: 'https://cdn.example.test/v.mp4' }) : undefined,
    c => c.url.endsWith('/video/retrieve') ? json({ status: 'COMPLETED' }) : undefined,
    c => c.url === 'https://cdn.example.test/v.mp4' ? bin(MP4, 'application/octet-stream') : undefined,
  ]);
  expect((await generateVideo(ep, { id: 'm', role: 'text-to-video' }, { prompt: 'p' }, undefined, undefined, undefined, 60_000)).mimeType).toBe('video/mp4');

  const failing = fakeEndpoint('venice', [c => c.url.endsWith('/video/queue') ? json({ error: 'Insufficient balance' }, 402) : undefined]);
  await expect(generateVideo(failing.ep, { id: 'm', role: 'text-to-video' }, { prompt: 'p' }, undefined)).rejects.toThrow('HTTP 402: Insufficient balance');
}, 30_000);

test('OpenAI video: create, poll status, download content', async () => {
  let polls = 0;
  const { ep, calls } = fakeEndpoint('openai', [
    c => c.url.endsWith('/videos') && c.method === 'POST' ? json({ id: 'vid_1', status: 'queued' }) : undefined,
    c => c.url.endsWith('/videos/vid_1/content') ? bin(MP4, 'video/mp4') : undefined,
    c => c.url.endsWith('/videos/vid_1') ? json({ id: 'vid_1', status: ++polls < 2 ? 'in_progress' : 'completed', progress: 50 }) : undefined,
  ]);
  const out = await generateVideo(ep, { id: 'sora-2', role: 'image-to-video' }, { prompt: 'p' }, { bytes: PNG, mimeType: 'image/png' }, undefined, undefined, 60_000);
  expect(out.mimeType).toBe('video/mp4');
  expect(calls[0]!.form).toMatchObject({ model: 'sora-2', prompt: 'p', input_reference: '<file image/png>' });
}, 30_000);

test('discovers Venice media models by type, including text- vs image-to-video', async () => {
  const { ep } = fakeEndpoint('venice', [
    c => c.url.endsWith('/models?type=image') ? json({ data: [{ id: 'z-image-turbo', model_spec: { name: 'Z Image Turbo' } }] }) : undefined,
    c => c.url.endsWith('/models?type=inpaint') ? json({ data: [{ id: 'qwen-edit' }] }) : undefined,
    c => c.url.endsWith('/models?type=video') ? json({ data: [
      { id: 'wan-t2v', model_spec: { constraints: { model_type: 'text-to-video' } } },
      { id: 'wan-i2v', model_spec: { constraints: { model_type: 'image-to-video' } } },
    ] }) : undefined,
  ]);
  expect(await discoverMediaModels(ep)).toEqual([
    { id: 'z-image-turbo', role: 'image', name: 'Z Image Turbo' },
    { id: 'qwen-edit', role: 'image-edit' },
    { id: 'wan-t2v', role: 'text-to-video' },
    { id: 'wan-i2v', role: 'image-to-video' },
  ]);
});

let dir: string | undefined;
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = undefined; });

test('the session media store saves, indexes, and resolves "last" and paths', () => {
  dir = mkdtempSync(join(tmpdir(), 'craft-media-'));
  const store = new MediaStore(dir);
  expect(() => store.readImage(undefined)).toThrow('No image to use yet');
  const first = store.save({ bytes: PNG, mimeType: 'image/png' }, { model: 'm', connection: 'c', prompt: 'A fox!' });
  expect(first.path).toMatch(/media\/image-\d{8}-\d{6}-a-fox\.png$/);
  store.save({ bytes: MP4, mimeType: 'video/mp4' }, { model: 'v', connection: 'c', prompt: 'move', source: first.path });
  expect(store.list().map(a => a.kind)).toEqual(['image', 'video']);
  expect(store.lastImage()?.path).toBe(first.path);
  expect(store.readImage('last')).toMatchObject({ path: first.path, image: { mimeType: 'image/png' } });
  const attachment = join(dir, 'attached.png');
  writeFileSync(attachment, PNG);
  expect(store.readImage(attachment).path).toBe(attachment);
  writeFileSync(join(dir, 'notes.txt'), 'hello');
  expect(() => store.readImage(join(dir!, 'notes.txt'))).toThrow('Not an image');
  expect(readFileSync(first.path)).toEqual(Buffer.from(PNG));
});
