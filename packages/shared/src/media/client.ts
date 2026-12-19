import {
  DEFAULT_MEDIA_PATHS, type MediaApiConfig, type MediaApiPaths, type MediaImageInput, type MediaModelDefinition,
  type MediaOutput, type MediaProgress, type MediaRequestBase, type MediaRole,
} from './types.ts';
import {
  checkDownloadUrl, discardBody, discardMediaOutput, isSameOrigin, MAX_REDIRECTS, MediaTooLargeError, MediaTooSlowError, pinnedRequest,
  readBodyCapped, readTextCapped, readTextPrefix, resolveAllowed, safeFetch, UnsafeUrlError,
  writeBodyToTempFile, type HostResolver,
} from './safe-fetch.ts';

/** HTTP client for image/video generation on OpenAI-style and Venice-style APIs. */

export interface MediaEndpoint {
  baseUrl: string;
  /** Absent for a connection without authentication (authType 'none'): no Authorization header is sent. */
  apiKey?: string;
  api: MediaApiConfig;
  /** Transport override (tests). */
  fetchImpl?: typeof fetch;
  /** DNS resolver override for download URL checks (tests). */
  resolveHost?: HostResolver;
  /**
   * Where streamed outputs (videos) are staged as `.partial-*` files: the session's media folder
   * (`MediaStore.dir`), so `MediaStore.save` can rename them into place. It is created only if its
   * parent (the session's data folder) exists. Without it, os.tmpdir() is used.
   */
  mediaDir?: string;
}

const REQUEST_TIMEOUT_MS = 5 * 60_000;
const VIDEO_TIMEOUT_MS = 30 * 60_000;
/** Caps on generated media (#31): images are buffered, videos are streamed to a temp file. */
export const MAX_IMAGE_BYTES = 50 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 512 * 1024 * 1024;
/** JSON image responses carry base64 (4/3 of the bytes) plus a little JSON. */
export const MAX_IMAGE_JSON_BYTES = Math.ceil(MAX_IMAGE_BYTES * 4 / 3) + 1024 * 1024;
/** Caps on non-media bodies: job/status JSON, /models lists, and error text (only a prefix is read). */
const MAX_STATUS_JSON_BYTES = 2 * 1024 * 1024;
const MAX_MODEL_LIST_JSON_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_TEXT_BYTES = 64 * 1024;
const IMAGE_DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
const VIDEO_DOWNLOAD_TIMEOUT_MS = 20 * 60_000;

type Json = Record<string, unknown>;

function object(value: unknown): Json | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;
}

/**
 * Why a `mediaApi.paths` override is not allowed, or undefined when it is. Overrides receive the
 * API key: a relative path, or an absolute URL whose origin is exactly the base URL's origin.
 * Protocol-relative paths and paths with `\` or `@` are refused.
 */
export function mediaPathOverrideError(key: string, override: string, baseUrl: string | undefined): string | undefined {
  const problem = `The media API path for ${key} (${override.slice(0, 200)})`;
  if (override.startsWith('//') || /[\\@]/.test(override)) {
    return `${problem} must be a plain path relative to the connection's base URL (no "//" prefix, "\\" or "@").`;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(override) && !isSameOrigin(override, baseUrl)) {
    return `${problem} must be relative to the connection's base URL, or a URL on the same origin.`;
  }
  return undefined;
}

function path(ep: MediaEndpoint, key: keyof MediaApiPaths, vars: Record<string, string> = {}): string {
  const defaults = DEFAULT_MEDIA_PATHS[ep.api.style];
  if (!defaults) throw new Error(`Unknown media API style "${String(ep.api.style)}". Use "venice" or "openai".`);
  const override = ep.api.paths?.[key];
  if (override) {
    const error = mediaPathOverrideError(key, override, ep.baseUrl);
    if (error) throw new Error(error);
  }
  const raw = override || defaults[key];
  const filled = raw.replace(/\{(\w+)\}/g, (_, name: string) => encodeURIComponent(vars[name] ?? ''));
  if (/^[a-z][a-z0-9+.-]*:/i.test(filled)) return filled;
  return `${ep.baseUrl.replace(/\/+$/, '')}/${filled.replace(/^\/+/, '')}`;
}

/** Detect the file type from its first bytes (providers often send octet-stream). */
export function sniffMimeType(bytes: Uint8Array, fallback = 'application/octet-stream'): string {
  const b = bytes;
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
    && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
  if (b.length >= 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
    const brand = String.fromCharCode(b[8]!, b[9]!, b[10]!, b[11]!);
    return brand.startsWith('qt') ? 'video/quicktime' : 'video/mp4';
  }
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'video/webm';
  return fallback;
}

function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function dataUrl(image: MediaImageInput): string {
  return `data:${image.mimeType};base64,${base64(image.bytes)}`;
}

async function call(ep: MediaEndpoint, url: string, init: RequestInit, signal?: AbortSignal, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const res = await authorizedFetch(ep, url, init, combined);
  if (!res.ok) throw new MediaHttpError(res.status, await describeError(res), parseRetryAfter(res.headers.get('retry-after')));
  return res;
}

function connectionOrigin(ep: MediaEndpoint): string {
  try { return new URL(ep.baseUrl).origin; } catch { return ep.baseUrl; }
}

/**
 * A request to the provider API with the bearer token. The token is only ever sent to the origin
 * of `baseUrl`; redirects are followed by hand: same-origin hops keep the token, a hop to any other
 * origin continues as a download under the safe-fetch policy without it.
 */
async function authorizedFetch(ep: MediaEndpoint, url: string, init: RequestInit, signal: AbortSignal): Promise<Response> {
  let current = url;
  let method = (init.method ?? 'GET').toUpperCase();
  const baseHeaders = new Headers(init.headers);
  let payload = await serializeBody(init.body);
  for (let hops = 0; ; hops++) {
    if (!isSameOrigin(current, ep.baseUrl)) {
      throw new Error(`Refusing to send the API key to ${safeOrigin(current)}: it is not the connection's origin (${connectionOrigin(ep)}).`);
    }
    // The connection's own origin is trusted for private addresses (local providers), never for
    // metadata ones; every hop (redirects included) is re-checked, as literal and at connect time.
    const { url: target } = checkDownloadUrl(current, ep.baseUrl, true);
    const headers: Record<string, string> = {};
    baseHeaders.forEach((value, name) => { headers[name] = value; });
    if (payload.contentType) headers['content-type'] = payload.contentType;
    if (ep.apiKey) headers.authorization = `Bearer ${ep.apiKey}`;
    // Uncompressed only: an inflating client would decompress ahead of any byte cap (gzip bomb).
    headers['accept-encoding'] = 'identity';
    let res: Response;
    if (ep.fetchImpl) {
      // Test transport: check an injected resolver like the real lookup would.
      if (ep.resolveHost) await resolveAllowed(target.hostname.replace(/^\[|\]$/g, ''), true, ep.resolveHost);
      res = await ep.fetchImpl(current, { method, headers, body: payload.raw, redirect: 'manual', signal });
    } else {
      res = await pinnedRequest(target, { method, headers, body: payload.bytes, trusted: true, signal, resolve: ep.resolveHost, maxBytes: MAX_VIDEO_BYTES });
    }
    const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (!location) return res;
    await discardBody(res);
    if (hops >= MAX_REDIRECTS) throw new UnsafeUrlError(`Too many redirects (more than ${MAX_REDIRECTS}) from the provider.`);
    let next: string;
    try { next = new URL(location, current).href; } catch { throw new UnsafeUrlError('The provider redirected to an invalid URL.'); }
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
      method = 'GET';
      payload = {};
      baseHeaders.delete('content-type');
    }
    if (!isSameOrigin(next, ep.baseUrl)) {
      if (method !== 'GET') throw new UnsafeUrlError(`The provider redirected a ${method} request to another origin (${safeOrigin(next)}).`);
      return safeFetch(next, {
        allowedOrigin: ep.baseUrl, trusted: false, signal, fetchImpl: ep.fetchImpl, resolve: ep.resolveHost,
        maxRedirects: MAX_REDIRECTS - hops - 1, maxBytes: MAX_VIDEO_BYTES,
      });
    }
    current = next;
  }
}

/** A request body as bytes for node:http (FormData gets its multipart bytes and boundary type). */
async function serializeBody(body: RequestInit['body']): Promise<{ bytes?: Uint8Array; raw?: RequestInit['body']; contentType?: string }> {
  if (body === undefined || body === null) return {};
  if (typeof body === 'string') return { bytes: new TextEncoder().encode(body), raw: body };
  const encoded = new Response(body);
  // Read the type (with the multipart boundary) first: Bun drops it once the body is consumed.
  const contentType = encoded.headers.get('content-type') ?? undefined;
  return { bytes: new Uint8Array(await encoded.arrayBuffer()), raw: body, contentType };
}

function safeOrigin(url: string): string {
  try { return new URL(url).origin; } catch { return 'an invalid URL'; }
}

/** A JSON API response (job, status, model list), read with a byte cap before parsing. */
async function readJson(res: Response, signal?: AbortSignal, maxBytes = MAX_STATUS_JSON_BYTES): Promise<unknown> {
  return JSON.parse(await readTextCapped(res, maxBytes, signal));
}

async function describeError(res: Response): Promise<string> {
  let detail = '';
  try {
    const text = await readTextPrefix(res, MAX_ERROR_TEXT_BYTES);
    try {
      const json = object(JSON.parse(text));
      const err = json?.error;
      detail = typeof err === 'string' ? err
        : typeof object(err)?.message === 'string' ? String(object(err)!.message)
        : typeof json?.message === 'string' ? json.message
        : typeof json?.detail === 'string' ? json.detail
        : text;
      if (json?.needs_consent) detail = `${detail} (this model requires provider consent: ${JSON.stringify(json.needs_consent).slice(0, 400)})`;
    } catch {
      detail = text;
    }
  } catch { /* no body */ }
  return `Provider returned HTTP ${res.status}${detail ? `: ${detail.trim().slice(0, 1_000)}` : ''}`;
}

/**
 * The media type proven by the file's own magic bytes, or undefined: PNG (full signature), JPEG,
 * WebP and GIF87a/89a for images; ISO-BMFF (`ftyp`) and WebM/Matroska for videos. Unlike
 * sniffMimeType there is no fallback, so an HTML/JSON/text body is never stored as media (#31).
 */
export function provenMediaType(b: Uint8Array, kind: 'image' | 'video'): string | undefined {
  const at = (offset: number, ...bytes: number[]) => b.length >= offset + bytes.length && bytes.every((x, i) => b[offset + i] === x);
  const ascii = (offset: number, text: string) => at(offset, ...Array.from(text, ch => ch.charCodeAt(0)));
  if (kind === 'image') {
    if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
    if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
    if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return 'image/webp';
    if (ascii(0, 'GIF87a') || ascii(0, 'GIF89a')) return 'image/gif';
    return undefined;
  }
  if (ascii(4, 'ftyp')) return ascii(8, 'qt') ? 'video/quicktime' : 'video/mp4';
  if (at(0, 0x1a, 0x45, 0xdf, 0xa3)) return 'video/webm';
  return undefined;
}

function notMedia(kind: 'image' | 'video', contentType: string | null | undefined): Error {
  // Never echo the body: it may be what an SSRF tried to read back.
  return new Error(`The provider's response is not a supported ${kind} file (content-type: ${(contentType ?? 'none').slice(0, 60)}); nothing was saved.`);
}

/**
 * Read a binary provider response body into output, capped by kind. Images are buffered (up to
 * MAX_IMAGE_BYTES); videos are streamed (up to MAX_VIDEO_BYTES) to a `.partial-*` file in
 * `stagingDir` (pass `ep.mediaDir`), returned as `filePath` and removed again on error or abort.
 */
async function mediaFromResponse(res: Response, kind: 'image' | 'video', _fallbackMime: string, signal?: AbortSignal, stagingDir?: string): Promise<MediaOutput> {
  // The type comes from the magic bytes only (no fallback to the header or `_fallbackMime`, #31 P3).
  const contentType = res.headers.get('content-type');
  if (kind === 'image') {
    const bytes = await readBodyCapped(res, MAX_IMAGE_BYTES, signal);
    const mimeType = provenMediaType(bytes, 'image');
    if (!mimeType) throw notMedia('image', contentType);
    return { bytes, mimeType };
  }
  const { filePath, head } = await writeBodyToTempFile(res, MAX_VIDEO_BYTES, signal, stagingDir);
  const mimeType = provenMediaType(head, 'video');
  if (!mimeType) {
    discardMediaOutput({ filePath, mimeType: '' });
    throw notMedia('video', contentType);
  }
  return { filePath, mimeType };
}

/**
 * Fetch a provider-supplied download URL (never with the Authorization header) and return output.
 * Same-origin URLs are allowed as is; others must be https to public addresses (see safe-fetch.ts).
 * A download timeout always applies, also when the caller passes a signal.
 */
async function downloadMedia(ep: MediaEndpoint, url: string, kind: 'image' | 'video', fallbackMime: string, signal?: AbortSignal): Promise<MediaOutput> {
  const timeout = AbortSignal.timeout(kind === 'video' ? VIDEO_DOWNLOAD_TIMEOUT_MS : IMAGE_DOWNLOAD_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const res = await safeFetch(url, {
    allowedOrigin: ep.baseUrl, signal: combined, fetchImpl: ep.fetchImpl, resolve: ep.resolveHost,
    maxBytes: kind === 'video' ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES,
  });
  if (!res.ok) {
    await discardBody(res);
    throw new Error(`Could not download the generated ${kind} (HTTP ${res.status}).`);
  }
  return mediaFromResponse(res, kind, fallbackMime, combined, ep.mediaDir);
}

function decodeBase64Image(b64: string): Uint8Array {
  const clean = b64.replace(/^data:[^;]+;base64,/, '');
  if (Math.floor(clean.length * 3 / 4) > MAX_IMAGE_BYTES + 3) throw new MediaTooLargeError(MAX_IMAGE_BYTES);
  const bytes = new Uint8Array(Buffer.from(clean, 'base64'));
  if (bytes.byteLength > MAX_IMAGE_BYTES) throw new MediaTooLargeError(MAX_IMAGE_BYTES, bytes.byteLength);
  return bytes;
}

function isBinary(res: Response): boolean {
  const type = res.headers.get('content-type') ?? '';
  return /^(image|video)\//.test(type) || type.startsWith('application/octet-stream');
}

/** Bytes from an image API response: raw bytes, { data: [{ b64_json | url }] }, or { images: [b64] }. */
async function imageFromResponse(ep: MediaEndpoint, res: Response, signal?: AbortSignal): Promise<MediaOutput> {
  if (isBinary(res)) return mediaFromResponse(res, 'image', 'image/png', signal);
  const text = await readTextCapped(res, MAX_IMAGE_JSON_BYTES, signal);
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new Error(`The provider returned no image: ${text.slice(0, 300)}`); }
  const json = object(parsed);
  const first = object(Array.isArray(json?.data) ? json.data[0] : undefined);
  const b64 = typeof first?.b64_json === 'string' ? first.b64_json
    : Array.isArray(json?.images) && typeof json.images[0] === 'string' ? json.images[0] as string
    : undefined;
  if (b64) {
    const bytes = decodeBase64Image(b64);
    const mimeType = provenMediaType(bytes, 'image');
    if (!mimeType) throw notMedia('image', 'base64 JSON');
    return { bytes, mimeType };
  }
  if (typeof first?.url === 'string') return downloadMedia(ep, first.url, 'image', 'image/png', signal);
  throw new Error(`The provider returned no image: ${JSON.stringify(json).slice(0, 300)}`);
}

function body(model: MediaModelDefinition, req: MediaRequestBase): Json {
  return { ...(model.defaults ?? {}), ...(req.options ?? {}), model: model.id, prompt: req.prompt };
}

export async function generateImage(ep: MediaEndpoint, model: MediaModelDefinition, req: MediaRequestBase, signal?: AbortSignal): Promise<MediaOutput> {
  // `response_format` is documented for dall-e-2/3 only; GPT image models always return base64 and some
  // OpenAI-compatible servers reject the unknown parameter (#42 M7). The parser reads b64 and url either way.
  const payload = { n: 1, ...(/^dall-e-/i.test(model.id) && { response_format: 'b64_json' }), ...body(model, req) };
  const res = await call(ep, path(ep, 'imageGeneration'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  }, signal);
  return imageFromResponse(ep, res, signal);
}

export async function editImage(
  ep: MediaEndpoint, model: MediaModelDefinition, req: MediaRequestBase, image: MediaImageInput, signal?: AbortSignal,
): Promise<MediaOutput> {
  if (ep.api.style === 'openai') {
    const form = new FormData();
    for (const [key, value] of Object.entries(body(model, req))) {
      if (value !== undefined && value !== null) form.append(key, typeof value === 'string' ? value : JSON.stringify(value));
    }
    const ext = image.mimeType.split('/')[1] ?? 'png';
    form.append('image', new Blob([new Uint8Array(image.bytes)], { type: image.mimeType }), `image.${ext}`);
    const res = await call(ep, path(ep, 'imageEdit'), { method: 'POST', body: form }, signal);
    return imageFromResponse(ep, res, signal);
  }
  const res = await call(ep, path(ep, 'imageEdit'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body(model, req), image: base64(image.bytes) }),
  }, signal);
  return imageFromResponse(ep, res, signal);
}

// ---------------------------------------------------------------------------------------------
// Video jobs: typed errors, polling with backoff and retries, cancellation (#29, #33).
// ---------------------------------------------------------------------------------------------

/** A non-2xx provider response. The message is the text `call()` has always thrown. */
export class MediaHttpError extends Error {
  override readonly name = 'MediaHttpError';
  constructor(
    readonly status: number,
    message: string,
    /** From `Retry-After` (delta-seconds or HTTP-date), unclamped; undefined when absent or unparsable. */
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

/**
 * The caller's signal aborted a media request. `name` is `'AbortError'`, so checks written for a
 * DOM abort match it too. `jobId` is set when the provider had already accepted the job.
 */
export class MediaCancelledError extends Error {
  override readonly name = 'AbortError';
  constructor(message = 'Cancelled.', readonly jobId?: string) {
    super(message);
  }
}

/** A video job went wrong after the provider accepted it. The message always names the job/queue ID. */
export class MediaJobError extends Error {
  override readonly name = 'MediaJobError';
  constructor(
    message: string,
    readonly jobId: string,
    /** True when the job may still finish at the provider (poll failures, timeout, download failure). */
    readonly mayStillFinish: boolean,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

/** `Retry-After` in ms: delta-seconds or an HTTP-date. Undefined when absent or unparsable. */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  const raw = value?.trim();
  if (!raw) return undefined;
  if (/^\d+(\.\d+)?$/.test(raw)) return Math.round(Number(raw) * 1000);
  // An HTTP-date always names the day/month; this also stops Date.parse reading "-5" as a year.
  const date = /[a-z]/i.test(raw) ? Date.parse(raw) : NaN;
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

/**
 * Wait `ms`. Rejects with a `MediaCancelledError` at once when `signal` is or becomes aborted (and
 * clears the timer); removes its abort listener when the timer fires, so poll loops don't pile them up.
 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new MediaCancelledError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new MediaCancelledError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Video polling timings. Every field is optional; tests inject `sleep` and `now`. */
export interface VideoPollOptions {
  /** Delay before the first status check, and where the backoff (re)starts. Default 3 s. */
  initialPollMs?: number;
  /** Longest delay between status checks. Default 20 s. */
  maxPollMs?: number;
  /** Growth of the delay after each pending status. Default 1.5. */
  backoffFactor?: number;
  /** Failed status checks in a row before the job is given up. Default 5. */
  maxConsecutiveFailures?: number;
  /** Longest wait after a failed status check that sent no `Retry-After`. Default 30 s. */
  maxFailureDelayMs?: number;
  /** `Retry-After` is clamped to this. Default 60 s. */
  maxRetryAfterMs?: number;
  /** Timeout of the best-effort provider cancel request. Default 10 s. */
  cancelTimeoutMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

type PollSettings = Required<VideoPollOptions>;

function pollSettings(options: VideoPollOptions): PollSettings {
  return {
    initialPollMs: 3_000,
    maxPollMs: 20_000,
    backoffFactor: 1.5,
    maxConsecutiveFailures: 5,
    maxFailureDelayMs: 30_000,
    maxRetryAfterMs: 60_000,
    cancelTimeoutMs: 10_000,
    sleep,
    now: Date.now,
    ...Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined)),
  };
}

/** What one status check found. */
type PollStep<T> =
  | { kind: 'done'; value: T }
  /** `delayMs`: a provider-informed delay before the next check; it restarts the backoff. */
  | { kind: 'pending'; progress?: string; delayMs?: number }
  | { kind: 'failed'; message: string };

interface VideoJob {
  /** OpenAI video ID or Venice queue ID. */
  id: string;
  /** "video job ID" / "queue ID", for messages. */
  idLabel: string;
  deadline: number;
  timeoutMs: number;
  signal?: AbortSignal;
  onProgress?: MediaProgress;
}

const MAY_STILL_FINISH = 'the job may still finish at the provider, so it can be retrieved later with this ID';

function jobError(job: VideoJob, message: string, mayStillFinish: boolean, cause?: unknown): MediaJobError {
  const text = `${message.replace(/\.$/, '')} (${job.idLabel}: ${job.id}${mayStillFinish ? `; ${MAY_STILL_FINISH}` : ''}).`;
  return new MediaJobError(text, job.id, mayStillFinish, cause === undefined ? undefined : { cause });
}

/**
 * 408, 429 and 5xx, network errors, per-request timeouts and malformed bodies are worth retrying.
 * A refused URL/redirect or an oversized body (#31) would only fail the same way again.
 */
function isTransient(err: unknown): boolean {
  if (err instanceof MediaHttpError) return err.status === 408 || err.status === 429 || err.status >= 500;
  if (err instanceof UnsafeUrlError || err instanceof MediaTooLargeError || err instanceof MediaTooSlowError) return false;
  return true;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Run `check` until it reports done or failed, or the deadline passes. Delays start at
 * `initialPollMs` and grow by `backoffFactor` up to `maxPollMs`. A check that throws a transient
 * error is retried after `Retry-After` (clamped) or an exponential delay; `maxConsecutiveFailures`
 * in a row give up. Any other error, and the caller's abort, propagate at once.
 */
async function pollUntilDone<T>(job: VideoJob, o: PollSettings, check: () => Promise<PollStep<T>>): Promise<T> {
  let interval = o.initialPollMs;
  const nextBackoff = () => {
    const current = interval;
    interval = Math.min(o.maxPollMs, interval * o.backoffFactor);
    return current;
  };
  let delay = nextBackoff();
  let failures = 0;
  while (o.now() < job.deadline) {
    await o.sleep(Math.max(0, Math.min(delay, job.deadline - o.now())), job.signal);
    if (job.signal?.aborted) throw new MediaCancelledError();
    let step: PollStep<T>;
    try {
      step = await check();
    } catch (err) {
      if (job.signal?.aborted || !isTransient(err)) throw err;
      failures++;
      if (failures >= o.maxConsecutiveFailures) {
        throw new Error(`Gave up after ${failures} failed status checks in a row: ${errorMessage(err)}`, { cause: err });
      }
      const retryAfter = err instanceof MediaHttpError ? err.retryAfterMs : undefined;
      delay = retryAfter !== undefined
        ? Math.min(retryAfter, o.maxRetryAfterMs)
        : Math.min(o.maxFailureDelayMs, interval * 2 ** (failures - 1));
      job.onProgress?.(`Status check for ${job.id} failed (${errorMessage(err).slice(0, 160)}); retrying in ${Math.ceil(delay / 1000)}s (${failures}/${o.maxConsecutiveFailures})`);
      continue;
    }
    failures = 0;
    if (step.kind === 'done') return step.value;
    if (step.kind === 'failed') throw jobError(job, step.message, false);
    if (step.progress) job.onProgress?.(step.progress);
    if (step.delayMs !== undefined) {
      delay = step.delayMs;
      interval = o.initialPollMs;
    } else {
      delay = nextBackoff();
    }
  }
  const limit = job.timeoutMs >= 60_000 ? `${Math.round(job.timeoutMs / 60_000)} min` : `${Math.round(job.timeoutMs / 1000)}s`;
  throw new Error(`Video generation timed out after ${limit}.`);
}

/**
 * Run the post-creation phase of a video job. Errors gain the job ID; on the caller's abort the
 * provider job is cancelled (best effort, when `cancel` is given) and a `MediaCancelledError` thrown.
 */
async function runVideoJob(job: VideoJob, cancel: (() => void) | undefined, cancelNote: string, run: () => Promise<MediaOutput>): Promise<MediaOutput> {
  try {
    const out = await run();
    if (job.signal?.aborted) {
      discardMediaOutput(out); // a streamed video's .partial file must not outlive the cancelled job
      throw new MediaCancelledError();
    }
    return out;
  } catch (err) {
    if (job.signal?.aborted) {
      cancel?.();
      throw new MediaCancelledError(`Video generation cancelled (${job.idLabel}: ${job.id}; ${cancelNote}).`, job.id);
    }
    if (err instanceof MediaJobError) throw err;
    throw jobError(job, errorMessage(err), true, err);
  }
}

/** Abort-aware wrapper for the job-creation request: no job ID exists yet. */
async function createJob<T>(signal: AbortSignal | undefined, create: () => Promise<T>): Promise<T> {
  if (signal?.aborted) throw new MediaCancelledError();
  try {
    return await create();
  } catch (err) {
    if (signal?.aborted) throw new MediaCancelledError();
    throw err;
  }
}

/** Expected time left from Venice's `average_execution_time` / `execution_duration` (ms). */
function veniceRemainingMs(status: Json | undefined): number | undefined {
  const avg = typeof status?.average_execution_time === 'number' ? status.average_execution_time : undefined;
  const done = typeof status?.execution_duration === 'number' ? status.execution_duration : undefined;
  return avg !== undefined && avg > 0 && done !== undefined ? avg - done : undefined;
}

export async function generateVideo(
  ep: MediaEndpoint, model: MediaModelDefinition, req: MediaRequestBase, image: MediaImageInput | undefined,
  onProgress?: MediaProgress, signal?: AbortSignal, timeoutMs = VIDEO_TIMEOUT_MS, options: VideoPollOptions = {},
): Promise<MediaOutput> {
  const o = pollSettings(options);
  const started = o.now();
  const deadline = started + timeoutMs;
  const elapsed = () => `${Math.round((o.now() - started) / 1000)}s`;

  if (ep.api.style === 'openai') {
    const form = new FormData();
    for (const [key, value] of Object.entries(body(model, req))) {
      if (value !== undefined && value !== null) form.append(key, typeof value === 'string' ? value : JSON.stringify(value));
    }
    if (image) form.append('input_reference', new Blob([new Uint8Array(image.bytes)], { type: image.mimeType }), `reference.${image.mimeType.split('/')[1] ?? 'png'}`);
    const job = object(await createJob(signal, async () => readJson(await call(ep, path(ep, 'videoCreate'), { method: 'POST', body: form }, signal), signal)));
    const id = typeof job?.id === 'string' ? job.id : undefined;
    if (!id) throw new Error(`The provider did not return a video job: ${JSON.stringify(job).slice(0, 300)}`);
    const ctx: VideoJob = { id, idLabel: 'video job ID', deadline, timeoutMs, signal, onProgress };
    const retrieveUrl = path(ep, 'videoRetrieve', { id });
    // Best effort, fire-and-forget: its own short timeout, never the aborted signal, errors swallowed.
    const cancel = () => { void call(ep, retrieveUrl, { method: 'DELETE' }, undefined, o.cancelTimeoutMs).catch(() => {}); };
    onProgress?.(`Video job ${id} queued`);
    return runVideoJob(ctx, cancel, 'cancellation was requested at the provider', async () => {
      const content = await pollUntilDone<Response>(ctx, o, async () => {
        const status = object(await readJson(await call(ep, retrieveUrl, { method: 'GET' }, signal), signal));
        const state = String(status?.status ?? '');
        if (state === 'completed') {
          // Fetched inside the check so a transient failure here is retried like a status check.
          // The video body is read under this call's timeout: a download's, not a status check's.
          return { kind: 'done', value: await call(ep, `${retrieveUrl}/content`, { method: 'GET' }, signal, VIDEO_DOWNLOAD_TIMEOUT_MS) };
        }
        if (state === 'failed' || state === 'cancelled') {
          return { kind: 'failed', message: `Video generation ${state}: ${JSON.stringify(status?.error ?? status).slice(0, 400)}` };
        }
        return { kind: 'pending', progress: `Generating video ${id} (${typeof status?.progress === 'number' ? `${status.progress}%, ` : ''}${elapsed()})` };
      });
      if (signal?.aborted) {
        await content.body?.cancel().catch(() => {});
        throw new MediaCancelledError();
      }
      return mediaFromResponse(content, 'video', 'video/mp4', signal, ep.mediaDir);
    });
  }

  // Venice style: queue, then poll /video/retrieve until it returns the file (or a download URL).
  const queued = object(await createJob(signal, async () => readJson(await call(ep, path(ep, 'videoCreate'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body(model, req), ...(image && { image_url: dataUrl(image) }) }),
  }, signal), signal)));
  if (queued?.needs_consent) {
    throw new Error(`This video model needs provider consent before use: ${JSON.stringify(queued.needs_consent).slice(0, 500)}`);
  }
  const queueId = typeof queued?.queue_id === 'string' ? queued.queue_id : undefined;
  if (!queueId) throw new Error(`The provider did not return a queue ID: ${JSON.stringify(queued).slice(0, 300)}`);
  const downloadUrl = typeof queued?.download_url === 'string' ? queued.download_url : undefined;
  const ctx: VideoJob = { id: queueId, idLabel: 'Venice queue ID', deadline, timeoutMs, signal, onProgress };
  onProgress?.(`Video queued (${queueId})`);

  type VeniceDone = { res: Response } | { url: string };
  let completedWithoutFile = 0;
  // Venice documents no cancel endpoint (/video/complete only deletes stored media), so none is sent.
  return runVideoJob(ctx, undefined, 'Venice has no cancel endpoint, so the job may still finish and be billed', async () => {
    const done = await pollUntilDone<VeniceDone>(ctx, o, async () => {
      const res = await call(ep, path(ep, 'videoRetrieve'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: model.id, queue_id: queueId }),
      }, signal);
      if (isBinary(res)) return { kind: 'done', value: { res } };
      const status = object(await readJson(res, signal));
      const state = String(status?.status ?? '').toUpperCase();
      if (state === 'COMPLETED') {
        if (downloadUrl) return { kind: 'done', value: { url: downloadUrl } };
        // Completed, but no file in the body and no download URL: re-check once, then fail.
        if (++completedWithoutFile >= 2) {
          return { kind: 'failed', message: 'Venice reported the video COMPLETED but returned neither the file nor a download URL' };
        }
        return { kind: 'pending', progress: `Video ${queueId} completed; fetching it (${elapsed()})`, delayMs: o.initialPollMs };
      }
      if (status?.error || state === 'FAILED') {
        return { kind: 'failed', message: `Video generation failed: ${JSON.stringify(status?.error ?? status).slice(0, 500)}` };
      }
      const avg = typeof status?.average_execution_time === 'number' ? status.average_execution_time : undefined;
      const ran = typeof status?.execution_duration === 'number' ? status.execution_duration : undefined;
      const pct = avg && ran ? ` ~${Math.min(99, Math.round((ran / avg) * 100))}%` : '';
      const remaining = veniceRemainingMs(status);
      return {
        kind: 'pending',
        progress: `Generating video${pct} (${elapsed()})`,
        // Aim the next check near the expected finish, within the normal bounds; once overdue, back off.
        ...(remaining !== undefined && remaining > 0 && { delayMs: Math.min(o.maxPollMs, Math.max(o.initialPollMs, remaining)) }),
      };
    });
    if (signal?.aborted) {
      if ('res' in done) await done.res.body?.cancel().catch(() => {});
      throw new MediaCancelledError();
    }
    return 'res' in done
      ? mediaFromResponse(done.res, 'video', 'video/mp4', signal, ep.mediaDir)
      : downloadMedia(ep, done.url, 'video', 'video/mp4', signal);
  });
}

/**
 * Media models the provider reports. Venice's /models labels them (image, inpaint, video with
 * text-to-video / image-to-video); other providers are matched by well-known model names.
 */
export async function discoverMediaModels(ep: MediaEndpoint, signal?: AbortSignal): Promise<MediaModelDefinition[]> {
  const models: MediaModelDefinition[] = [];
  const add = (id: unknown, role: MediaRole, name?: unknown) => {
    if (typeof id === 'string' && id && !models.some(m => m.id === id && m.role === role)) {
      models.push({ id, role, ...(typeof name === 'string' && name && name !== id && { name }) });
    }
  };
  const list = async (query: string) => {
    const res = await call(ep, `${ep.baseUrl.replace(/\/+$/, '')}/models${query}`, { method: 'GET' }, signal, 60_000);
    const json = object(await readJson(res, signal, MAX_MODEL_LIST_JSON_BYTES));
    return (Array.isArray(json?.data) ? json.data : []).map(object).filter((m): m is Json => !!m);
  };
  if (ep.api.style === 'venice') {
    for (const m of await list('?type=image')) add(m.id, 'image', object(m.model_spec)?.name);
    for (const m of await list('?type=inpaint')) add(m.id, 'image-edit', object(m.model_spec)?.name);
    for (const m of await list('?type=video')) {
      const spec = object(m.model_spec);
      const kind = object(spec?.constraints)?.model_type;
      add(m.id, kind === 'image-to-video' ? 'image-to-video' : 'text-to-video', spec?.name);
    }
    return models;
  }
  for (const m of await list('')) {
    const id = String(m.id ?? '');
    if (/^(gpt-image|dall-e|chatgpt-image|imagen|flux|sdxl|stable-diffusion)/i.test(id)) {
      add(id, 'image');
      if (/^(gpt-image|dall-e-2|chatgpt-image)/i.test(id)) add(id, 'image-edit');
    } else if (/^(sora|veo|kling|wan|seedance|runway)/i.test(id)) {
      add(id, 'text-to-video');
      add(id, 'image-to-video');
    }
  }
  return models;
}

/** Venice and OpenAI hosts are recognised; anything else defaults to the OpenAI style. */
export function inferMediaApiStyle(baseUrl: string | undefined): MediaApiConfig['style'] {
  return baseUrl && /(^|\.)venice\.ai$/i.test(safeHost(baseUrl)) ? 'venice' : 'openai';
}

function safeHost(url: string): string {
  try { return new URL(url).hostname; } catch { return ''; }
}
