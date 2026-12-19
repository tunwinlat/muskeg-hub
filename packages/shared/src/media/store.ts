import {
  appendFileSync, closeSync, constants as fsConstants, copyFileSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync,
  realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { discardMediaOutput, PARTIAL_PREFIX } from './safe-fetch.ts';
import type { MediaAsset, MediaImageInput, MediaOutput } from './types.ts';

/** Legacy index (a JSON array, rewritten on every save). Still read; new entries go to INDEX_LOG. */
const INDEX = 'index.json';
/** Append-only index: one JSON asset per line (#42 O4). */
const INDEX_LOG = 'index.jsonl';
/** Most entries `list()` returns (the newest). */
const MAX_INDEX_ENTRIES = 500;
const MAX_INPUT_IMAGE_BYTES = 25 * 1024 * 1024;

const EXTENSIONS: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
};

// ---------------------------------------------------------------------------------------------
// Input images (#32): only files inside the session's own folders (and its working directory) are
// sent to a media provider, and only when their content is really an image.
// ---------------------------------------------------------------------------------------------

export interface MediaInputOptions {
  /**
   * Folders an input image must resolve inside, after symlinks; see mediaInputAllowedDirs().
   * Default: the session data folder. A folder that is a filesystem root, the home folder or a
   * parent of it is never used (#32 D4).
   */
  allowedDirs?: readonly string[];
  /** Folder relative paths are resolved against (the session's working directory). */
  baseDir?: string;
  /** For tests: the platform whose path forms are checked (default: process.platform). */
  platform?: NodeJS.Platform;
}

/** Option keys the media client sets itself: an agent must not override them (#32). */
export const RESERVED_MEDIA_OPTION_KEYS: readonly string[] = ['model', 'prompt', 'image', 'image_url', 'input_reference'];

/** Object keys that would reach a prototype rather than be sent as data. */
const PROTOTYPE_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

function prototypeKeyPaths(value: unknown, path: string, depth = 0): string[] {
  if (!value || typeof value !== 'object' || depth > 20) return [];
  return Object.keys(value).flatMap(key => [
    ...(PROTOTYPE_KEYS.includes(key) ? [path ? `${path}.${key}` : key] : []),
    ...prototypeKeyPaths((value as Record<string, unknown>)[key], path ? `${path}.${key}` : key, depth + 1),
  ]);
}

/**
 * Reject options that would override what the client sends itself (the model, prompt or input
 * image), and `__proto__` / `constructor` / `prototype` keys at any depth: they would be hashed
 * differently from how they are sent.
 */
export function assertMediaOptionsAllowed(options: Record<string, unknown> | undefined): void {
  if (!options) return;
  const reserved = Object.keys(options).filter(key => RESERVED_MEDIA_OPTION_KEYS.includes(key.toLowerCase()));
  if (reserved.length) {
    throw new Error(`These options can't be set: ${reserved.join(', ')}. Pass the model, prompt and image as the tool's own arguments.`);
  }
  const proto = prototypeKeyPaths(options, '');
  if (proto.length) throw new Error(`These option keys aren't allowed: ${proto.join(', ')}.`);
}

/**
 * Network (UNC), device and drive-relative paths, and NTFS alternate data streams. Checked before
 * any filesystem call: on Windows, even a stat of `\\host\share` can send the user's credentials.
 */
function rejectSpecialPathForms(path: string, platform: NodeJS.Platform): void {
  const special = /^[\\/]{2}/.test(path) // \\host\share, \\?\C:\, \\.\pipe, //host/share
    || /^[A-Za-z]:(?![\\/])/.test(path) // C:foo (relative to drive C's current folder)
    || (platform === 'win32' && path.replace(/^[A-Za-z]:(?=[\\/])/, '').includes(':')); // a.png:stream
  if (special) throw new Error(`Network, device and drive-relative paths can't be used as images: ${path}`);
}

function isSpecialPathForm(path: string, platform: NodeJS.Platform = process.platform): boolean {
  try { rejectSpecialPathForms(path, platform); return false; } catch { return true; }
}

function expandHome(path: string, platform: NodeJS.Platform): string {
  const home = process.env.HOME || homedir();
  if (path === '~') return home;
  if (path.startsWith('~/') || (platform === 'win32' && path.startsWith('~\\'))) return join(home, path.slice(2));
  return path;
}

/** `child` is `dir` itself or below it (by path.relative: separator-aware, `..name` files allowed). */
function isWithin(dir: string, child: string): boolean {
  const rel = relative(dir, child);
  return rel === '' || (rel.split(sep)[0] !== '..' && !isAbsolute(rel));
}

function realpathOrUndefined(path: string): string | undefined {
  try { return realpathSync.native(path); } catch { return undefined; }
}

/** Why a folder is too broad to send images from, if it is: a filesystem root, or the home folder or a parent of it. */
function tooBroadReason(realDir: string): string | undefined {
  if (dirname(realDir) === realDir) return 'a filesystem root';
  for (const home of new Set([process.env.HOME, homedir()].filter((h): h is string => !!h).map(h => realpathOrUndefined(h) ?? h))) {
    if (realDir === home) return 'the home folder';
    if (isWithin(realDir, home)) return 'a parent of the home folder';
  }
  return undefined;
}

/**
 * Resolve an input image path the way edit_image / generate_video read it, and the Ask prompt
 * shows it: reject network/device/drive-relative forms, expand `~/`, resolve a relative path
 * against `baseDir`, follow every symlink (native realpath), then require the real path to be
 * inside the real path of one of `allowedDirs`. Returns the real path and the index (in
 * `allowedDirs`) of the first allowed folder that contains it; otherwise throws a message the
 * agent can act on.
 *
 * A path that is not even lexically inside an allowed folder gets the same "outside" message
 * whether or not it exists, so the tool can't be used to probe for files elsewhere.
 */
export function resolveMediaInputPathDetailed(
  raw: string,
  opts: { allowedDirs: readonly string[]; baseDir?: string; platform?: NodeJS.Platform },
): { path: string; rootIndex: number } {
  const platform = opts.platform ?? process.platform;
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('No image path given.');
  if (trimmed.includes('\0')) throw new Error('Invalid image path.');
  rejectSpecialPathForms(trimmed, platform);
  let candidate = expandHome(trimmed, platform);
  if (!isAbsolute(candidate)) {
    if (!opts.baseDir) throw new Error(`Relative image path with no working directory: ${trimmed}. Pass an absolute path.`);
    rejectSpecialPathForms(opts.baseDir, platform);
    candidate = resolve(opts.baseDir, candidate);
  }
  candidate = resolve(candidate);

  const roots: Array<{ index: number; lexical: string; real: string }> = [];
  const excluded: string[] = [];
  opts.allowedDirs.forEach((dir, index) => {
    if (!dir?.trim() || !isAbsolute(dir)) return;
    try { rejectSpecialPathForms(dir, platform); } catch { return; }
    const realDir = realpathOrUndefined(dir);
    if (!realDir) return;
    const broad = tooBroadReason(realDir);
    if (broad) excluded.push(`${dir} (${broad})`);
    else roots.push({ index, lexical: resolve(dir), real: realDir });
  });
  const outside = (resolvesTo?: string) => {
    const shown = opts.allowedDirs.filter(dir => dir?.trim() && !excluded.some(e => e.startsWith(`${dir} (`)));
    return new Error(
      `Image is outside the folders media tools may read: ${candidate}${resolvesTo && resolvesTo !== candidate ? ` (resolves to ${resolvesTo})` : ''}. `
      + `Use an image in this session's folder or working directory: ${shown.join(', ') || '(none)'}.`
      + (excluded.length ? ` Not used because they are too broad: ${excluded.join(', ')}.` : ''),
    );
  };

  const lexicallyInside = roots.some(root => isWithin(root.lexical, candidate) || isWithin(root.real, candidate));
  const real = realpathOrUndefined(candidate);
  if (!real) {
    if (!lexicallyInside) throw outside();
    throw new Error(`Image not found: ${candidate}`);
  }
  const root = roots.find(r => isWithin(r.real, real));
  // Only name the target of a symlink that sits inside an allowed folder.
  if (!root) throw outside(lexicallyInside ? real : undefined);
  return { path: real, rootIndex: root.index };
}

/** resolveMediaInputPathDetailed() without the matching folder: the real path of an allowed input image. */
export function resolveMediaInputPath(
  raw: string,
  opts: { allowedDirs: readonly string[]; baseDir?: string; platform?: NodeJS.Platform },
): string {
  return resolveMediaInputPathDetailed(raw, opts).path;
}

/**
 * The image type of `bytes` by magic number only — PNG, JPEG, WebP or GIF — or undefined. No
 * extension fallback and no video types: a text file named `photo.png` is not an image.
 */
export function sniffInputImageType(b: Uint8Array): 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | undefined {
  const at = (offset: number, ...bytes: number[]) => bytes.every((v, i) => b[offset + i] === v);
  if (b.length >= 8 && at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (b.length >= 3 && at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (b.length >= 12 && at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp';
  if (b.length >= 6 && (at(0, 0x47, 0x49, 0x46, 0x38, 0x37, 0x61) || at(0, 0x47, 0x49, 0x46, 0x38, 0x39, 0x61))) return 'image/gif';
  return undefined;
}

const READ_CHUNK = 1024 * 1024;

/**
 * Read a resolved input image through one file descriptor: open without following a final symlink
 * (and without blocking on a FIFO), require a regular file within the cap, check the path still
 * resolves to the same file (dev/ino), then read at most cap+1 bytes from the descriptor, so a
 * file that grows or reports size 0 (`/proc`) can't get past the cap.
 */
function readInputImageFile(realPath: string): MediaImageInput {
  let fd: number;
  try {
    fd = openSync(realPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
  } catch {
    throw new Error(`Image not found or not readable: ${realPath}`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`Not a file: ${realPath}`);
    if (st.size > MAX_INPUT_IMAGE_BYTES) throw new Error(`Image is larger than 25 MB: ${realPath}`);
    // A hard link is another name for a file that may live anywhere on the volume: realpath can't
    // tell where its other names are, so only single-link files are sent.
    if (st.nlink > 1) throw new Error(`Image has other hard links, so where it really lives can't be checked: ${realPath}. Copy it into this session's folder instead.`);
    let same = false;
    try {
      const now = statSync(realPath);
      same = realpathSync.native(realPath) === realPath && now.ino === st.ino && now.dev === st.dev;
    } catch { /* gone */ }
    if (!same) throw new Error(`Image changed while it was being read: ${realPath}`);
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (total <= MAX_INPUT_IMAGE_BYTES) {
      const chunk = new Uint8Array(Math.min(READ_CHUNK, MAX_INPUT_IMAGE_BYTES + 1 - total));
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (n <= 0) break;
      chunks.push(n === chunk.length ? chunk : chunk.subarray(0, n));
      total += n;
    }
    if (total > MAX_INPUT_IMAGE_BYTES) throw new Error(`Image is larger than 25 MB: ${realPath}`);
    const bytes = chunks.length === 1 ? chunks[0]! : new Uint8Array(Buffer.concat(chunks, total));
    const mimeType = sniffInputImageType(bytes);
    if (!mimeType) throw new Error(`Not an image (PNG, JPEG, WebP or GIF content required): ${realPath}`);
    return { bytes, mimeType };
  } finally {
    closeSync(fd);
  }
}

/** Move a streamed temp file into place: rename, or copy + delete across filesystems (EXDEV). */
function moveInto(from: string, to: string): void {
  try {
    renameSync(from, to);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') {
      rmSync(from, { force: true });
      throw error;
    }
  }
  try {
    copyFileSync(from, to, fsConstants.COPYFILE_EXCL);
  } catch (error) {
    rmSync(to, { force: true });
    throw error;
  } finally {
    rmSync(from, { force: true });
  }
}

export { discardMediaOutput } from './safe-fetch.ts';

/** `.partial-*` files older than this are leftovers of a crashed job and are swept by `save`. */
const STALE_PARTIAL_MS = 24 * 60 * 60_000;

/** Best effort: remove abandoned `.partial-*` files (a live job's file is at most ~1 h old). */
function sweepStalePartials(dir: string, now = Date.now()): void {
  try {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(PARTIAL_PREFIX)) continue;
      const file = join(dir, name);
      try { if (now - statSync(file).mtimeMs > STALE_PARTIAL_MS) rmSync(file, { force: true }); } catch { /* raced */ }
    }
  } catch { /* unreadable dir: nothing to sweep */ }
}

/** Generated media for one session, kept in `<session>/data/media` with a small index. */
export class MediaStore {
  readonly dir: string;
  private readonly dataFolderPath: string;

  constructor(dataFolderPath: string) {
    this.dataFolderPath = dataFolderPath;
    this.dir = join(dataFolderPath, 'media');
  }

  /** The session's assets, oldest first: the legacy index.json, then the append-only index.jsonl (newest 500). */
  list(): MediaAsset[] {
    const valid = (a: unknown): a is MediaAsset => !!a && typeof (a as MediaAsset).path === 'string';
    let legacy: MediaAsset[] = [];
    try {
      const parsed = JSON.parse(readFileSync(join(this.dir, INDEX), 'utf8'));
      legacy = Array.isArray(parsed) ? parsed.filter(valid) : [];
    } catch { /* none or unreadable */ }
    const logged: MediaAsset[] = [];
    try {
      for (const line of readFileSync(join(this.dir, INDEX_LOG), 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try { const a = JSON.parse(line); if (valid(a)) logged.push(a); } catch { /* a torn or edited line */ }
      }
    } catch { /* none or unreadable */ }
    return [...legacy, ...logged].slice(-MAX_INDEX_ENTRIES);
  }

  /** The most recent generated image that still exists. */
  lastImage(): MediaAsset | undefined {
    // The index can be edited by the agent: never stat a network or device path from it. Newest
    // first, so only entries newer than the answer are checked (usually one `existsSync`).
    const images = this.list().filter(a => a.kind === 'image');
    for (let i = images.length - 1; i >= 0; i--) {
      const a = images[i]!;
      if (!isSpecialPathForm(a.path) && existsSync(a.path)) return a;
    }
    return undefined;
  }

  /** Save an output (taking ownership of its temp file, which is moved or removed). */
  save(output: MediaOutput, meta: Omit<MediaAsset, 'path' | 'kind' | 'mimeType' | 'createdAt'>): MediaAsset {
    try {
      // A session deleted while its job ran must stay deleted: create `media` only inside a session
      // folder that still exists (`data` itself may be missing in an older session), never the folder chain (#29).
      const sessionDir = dirname(dirname(this.dir));
      if (!existsSync(sessionDir)) throw new Error('This session no longer exists; the result was not saved.');
      mkdirSync(this.dir, { recursive: true });
    } catch (error) {
      discardMediaOutput(output);
      throw error;
    }
    sweepStalePartials(this.dir);
    const kind: MediaAsset['kind'] = output.mimeType.startsWith('video/') ? 'video' : 'image';
    const ext = EXTENSIONS[output.mimeType] ?? (kind === 'video' ? 'mp4' : 'png');
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
    const slug = meta.prompt.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || kind;
    let file = join(this.dir, `${kind}-${stamp}-${slug}.${ext}`);
    for (let i = 2; existsSync(file); i++) file = join(this.dir, `${kind}-${stamp}-${slug}-${i}.${ext}`);
    if (output.filePath) moveInto(output.filePath, file);
    else if (output.bytes) writeFileSync(file, output.bytes);
    else throw new Error('The provider returned no media.');
    const asset: MediaAsset = { ...meta, path: file, kind, mimeType: output.mimeType, createdAt: Date.now() };
    appendFileSync(join(this.dir, INDEX_LOG), `${JSON.stringify(asset)}\n`);
    return asset;
  }

  /**
   * Load an input image for an edit or image→video request: a path (absolute, `~/`, or relative
   * to `baseDir`), or "last"/omitted for the most recent generated image. The path must resolve,
   * after following symlinks, inside one of `allowedDirs` (default: this session's data folder),
   * and the file must be a PNG, JPEG, WebP or GIF by its content (#32). The returned `path` is the
   * real path that was read.
   */
  readImage(pathOrLast: string | undefined, opts: MediaInputOptions = {}): { image: MediaImageInput; path: string } {
    let raw = pathOrLast?.trim();
    if (!raw || raw === 'last') {
      const last = this.lastImage();
      if (!last) throw new Error('No image to use yet. Generate one first, or pass the path of an image.');
      // index.json is a file in the data folder, so its paths get the same checks as any other.
      raw = last.path;
    }
    const allowedDirs = opts.allowedDirs ?? [this.dataFolderPath];
    const path = resolveMediaInputPath(raw, { allowedDirs, baseDir: opts.baseDir ?? this.dir, platform: opts.platform });
    return { image: readInputImageFile(path), path };
  }
}
