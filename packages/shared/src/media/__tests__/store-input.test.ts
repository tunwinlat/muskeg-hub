import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { closeSync, linkSync, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { mediaInputAllowedDirs } from '../input-dirs.ts';
import { runEditImage, runGenerateImage, runGenerateVideo } from '../service.ts';
import { assertMediaOptionsAllowed, MediaStore, resolveMediaInputPath, sniffInputImageType } from '../store.ts';
import { getSessionAttachmentsPath, getSessionDataPath, getSessionDownloadsPath, getSessionPath } from '../../sessions/storage.ts';

// #32: input images for edit_image / generate_video must come from the session's own folders
// (or its working directory) and must really be images.

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50]);
const GIF87 = new Uint8Array([...Buffer.from('GIF87a'), 1, 0, 1, 0]);
const GIF89 = new Uint8Array([...Buffer.from('GIF89a'), 1, 0, 1, 0]);
const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);

let root: string;
let workspace: string;
let sessionDir: string;
let data: string;
let attachments: string;
let downloads: string;
let project: string;
let outside: string;
let allowed: string[];
const SESSION = 's1';
const originalHome = process.env.HOME;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'craft-media-input-')));
  workspace = join(root, 'ws');
  sessionDir = getSessionPath(workspace, SESSION);
  data = getSessionDataPath(workspace, SESSION);
  attachments = getSessionAttachmentsPath(workspace, SESSION);
  downloads = getSessionDownloadsPath(workspace, SESSION);
  project = join(root, 'project');
  outside = join(root, 'outside');
  for (const dir of [join(data, 'media'), attachments, downloads, project, join(project, 'img'), outside, join(root, 'project2'), join(root, 'home')]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(attachments, 'a.png'), PNG);
  writeFileSync(join(project, 'img', 'p.png'), PNG);
  writeFileSync(join(outside, 'secret.png'), PNG);
  writeFileSync(join(root, 'project2', 'x.png'), PNG);
  writeFileSync(join(root, 'home', 'passport.jpg'), JPEG);
  writeFileSync(join(workspace, 'other.png'), PNG);
  mkdirSync(`${sessionDir}-evil`, { recursive: true });
  writeFileSync(join(`${sessionDir}-evil`, 'x.png'), PNG);
  writeFileSync(join(downloads, 'd.png'), PNG);
  allowed = mediaInputAllowedDirs(workspace, SESSION, project);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

afterEach(() => {
  process.env.HOME = originalHome;
  rmSync(join(data, 'media', 'index.json'), { force: true });
  rmSync(join(data, 'media', 'index.jsonl'), { force: true });
});

const store = () => new MediaStore(data);
const read = (path: string | undefined, baseDir: string | undefined = project) => store().readImage(path, { allowedDirs: allowed, baseDir });

describe('mediaInputAllowedDirs', () => {
  it('is the session folder plus the working directory', () => {
    expect(mediaInputAllowedDirs(workspace, SESSION, project)).toEqual([sessionDir, project]);
    expect(mediaInputAllowedDirs(workspace, SESSION)).toEqual([sessionDir]);
    expect(mediaInputAllowedDirs(workspace, SESSION, '  ')).toEqual([sessionDir]);
  });

  it('covers attachments, downloads and generated media (attachments are a sibling of data/: D1)', () => {
    expect(read(join(attachments, 'a.png')).path).toBe(join(attachments, 'a.png'));
    expect(read(join(downloads, 'd.png')).path).toBe(join(downloads, 'd.png'));
    writeFileSync(join(data, 'media', 'gen.png'), PNG);
    expect(read(join(data, 'media', 'gen.png')).path).toBe(join(data, 'media', 'gen.png'));
  });

  it('does not include the workspace root (other sessions, workspace config)', () => {
    expect(mediaInputAllowedDirs(workspace, SESSION, project)).not.toContain(workspace);
    expect(() => read(join(workspace, 'other.png'))).toThrow('outside the folders');
  });
});

describe('input image paths', () => {
  it('accepts an image inside an allowed folder (absolute and relative to the working directory)', () => {
    expect(read(join(attachments, 'a.png'))).toMatchObject({ path: join(attachments, 'a.png'), image: { mimeType: 'image/png' } });
    expect(read('img/p.png').path).toBe(join(project, 'img', 'p.png'));
    expect(read('./img/../img/p.png').path).toBe(join(project, 'img', 'p.png'));
  });

  it('rejects an absolute path outside the allowed folders, naming the allowed folders', () => {
    const run = () => read(join(outside, 'secret.png'));
    expect(run).toThrow('Image is outside the folders media tools may read');
    expect(run).toThrow(sessionDir);
    expect(run).toThrow(project);
    expect(() => read('/etc/passwd')).toThrow('outside the folders');
  });

  it('rejects /proc/self escapes (root, fd, cwd) that resolve outside', () => {
    if (process.platform !== 'linux') return;
    expect(() => read(`/proc/self/root${join(outside, 'secret.png')}`)).toThrow('outside the folders');
    const fd = openSync(join(outside, 'secret.png'), 'r');
    try {
      expect(() => read(`/proc/self/fd/${fd}`)).toThrow('outside the folders');
    } finally {
      closeSync(fd);
    }
    const viaCwd = `/proc/self/cwd/${relative(realpathSync(process.cwd()), join(outside, 'secret.png'))}`;
    expect(() => read(viaCwd)).toThrow('outside the folders');
    // The same escape that lands inside an allowed folder is the same file and is fine.
    expect(read(`/proc/self/root${join(attachments, 'a.png')}`).path).toBe(join(attachments, 'a.png'));
  });

  it('rejects a ~/ path outside the allowed folders', () => {
    process.env.HOME = join(root, 'home');
    expect(() => read('~/passport.jpg')).toThrow('outside the folders');
  });

  it('accepts a ~/ path that lands inside an allowed folder', () => {
    process.env.HOME = root;
    expect(read('~/project/img/p.png').path).toBe(join(project, 'img', 'p.png'));
  });

  it('rejects a relative path that climbs out with ..', () => {
    expect(() => read('../outside/secret.png')).toThrow('outside the folders');
    expect(() => read(join(project, '..', 'outside', 'secret.png'))).toThrow('outside the folders');
  });

  it('rejects a symlink inside an allowed folder that points outside, and a symlinked parent folder', () => {
    const link = join(attachments, 'innocent.png');
    symlinkSync(join(outside, 'secret.png'), link);
    const dirLink = join(project, 'linked-dir');
    symlinkSync(outside, dirLink);
    const parentLink = join(attachments, 'sub');
    symlinkSync(outside, parentLink);
    try {
      expect(() => read(link)).toThrow(`resolves to ${join(outside, 'secret.png')}`);
      expect(() => read('linked-dir/secret.png')).toThrow('outside the folders');
      expect(() => read(join(parentLink, 'secret.png'))).toThrow('outside the folders');
    } finally {
      rmSync(link, { force: true });
      rmSync(dirLink, { force: true });
      rmSync(parentLink, { force: true });
    }
  });

  it('handles an allowed folder that is itself a symlink', () => {
    const linkedProject = join(root, 'project-link');
    symlinkSync(project, linkedProject);
    try {
      const viaLink = mediaInputAllowedDirs(workspace, SESSION, linkedProject);
      // Through the link and through the real path: both are inside the (real) working directory.
      expect(store().readImage(join(linkedProject, 'img', 'p.png'), { allowedDirs: viaLink }).path).toBe(join(project, 'img', 'p.png'));
      expect(store().readImage(join(project, 'img', 'p.png'), { allowedDirs: viaLink }).path).toBe(join(project, 'img', 'p.png'));
      expect(store().readImage('img/p.png', { allowedDirs: viaLink, baseDir: linkedProject }).path).toBe(join(project, 'img', 'p.png'));
      expect(() => store().readImage(join(outside, 'secret.png'), { allowedDirs: viaLink })).toThrow('outside the folders');
    } finally {
      rmSync(linkedProject, { force: true });
    }
  });

  it('handles a session folder behind a symlinked workspace (both sides are realpath\'d)', () => {
    const linkedWorkspace = join(root, 'ws-link');
    symlinkSync(workspace, linkedWorkspace);
    try {
      const dirs = mediaInputAllowedDirs(linkedWorkspace, SESSION);
      expect(store().readImage(join(attachments, 'a.png'), { allowedDirs: dirs }).path).toBe(join(attachments, 'a.png'));
      expect(store().readImage(join(getSessionAttachmentsPath(linkedWorkspace, SESSION), 'a.png'), { allowedDirs: dirs }).path)
        .toBe(join(attachments, 'a.png'));
    } finally {
      rmSync(linkedWorkspace, { force: true });
    }
  });

  it('rejects a sibling folder that shares the allowed folder\'s prefix', () => {
    expect(() => read(join(root, 'project2', 'x.png'))).toThrow('outside the folders');
    expect(() => read(join(`${sessionDir}-evil`, 'x.png'))).toThrow('outside the folders');
    expect(() => resolveMediaInputPath(join(root, 'project2', 'x.png'), { allowedDirs: [project] })).toThrow('outside the folders');
  });

  it('rejects missing files, dangling symlinks and directories', () => {
    expect(() => read(join(attachments, 'nope.png'))).toThrow('Image not found');
    const dangling = join(attachments, 'dangling.png');
    symlinkSync(join(attachments, 'gone.png'), dangling);
    try {
      expect(() => read(dangling)).toThrow('Image not found');
    } finally {
      rmSync(dangling, { force: true });
    }
    expect(() => read(join(project, 'img'))).toThrow('Not a file');
    mkdirSync(join(attachments, 'folder.png'), { recursive: true });
    expect(() => read(join(attachments, 'folder.png'))).toThrow('Not a file');
  });

  it('allows a file whose name starts with ".." inside an allowed folder', () => {
    writeFileSync(join(attachments, '..dots.png'), PNG);
    expect(read(join(attachments, '..dots.png')).path).toBe(join(attachments, '..dots.png'));
  });

  it('rejects a FIFO without blocking on it', () => {
    if (process.platform === 'win32') return;
    const fifo = join(attachments, 'pipe.png');
    expect(Bun.spawnSync(['mkfifo', fifo]).exitCode).toBe(0);
    try {
      expect(() => read(fifo)).toThrow('Not a file');
    } finally {
      rmSync(fifo, { force: true });
    }
  });

  it('rejects an image over 25 MB', () => {
    const big = join(attachments, 'big.png');
    const fd = openSync(big, 'w');
    writeSync(fd, PNG);
    writeSync(fd, new Uint8Array([0]), 0, 1, 25 * 1024 * 1024);
    closeSync(fd);
    try {
      expect(() => read(big)).toThrow('larger than 25 MB');
    } finally {
      rmSync(big, { force: true });
    }
  });

  it('allows only the session data folder when no allowed folders are given', () => {
    expect(() => store().readImage(join(attachments, 'a.png'))).toThrow('outside the folders');
    writeFileSync(join(data, 'in-data.png'), PNG);
    expect(store().readImage(join(data, 'in-data.png')).path).toBe(join(data, 'in-data.png'));
  });
});

describe('hard links', () => {
  it('rejects a file with more than one link (its other names can be anywhere on the volume)', () => {
    const inside = join(attachments, 'hardlink.png');
    linkSync(join(outside, 'secret.png'), inside);
    try {
      expect(() => read(inside)).toThrow('Image has other hard links');
    } finally {
      rmSync(inside, { force: true });
    }
    expect(read(join(attachments, 'a.png')).path).toBe(join(attachments, 'a.png')); // single link: fine
  });
});

describe('no existence oracle outside the allowed folders', () => {
  it('a missing and an existing file outside get the same message, with no symlink target', () => {
    const message = (path: string) => { try { read(path); return ''; } catch (e) { return (e as Error).message.replace(path, '<p>'); } };
    expect(message(join(outside, 'secret.png'))).toBe(message(join(outside, 'does-not-exist.png')));
    expect(message(join(outside, 'secret.png'))).toContain('outside the folders');
    expect(message('/etc/passwd')).toBe(message('/etc/no-such-file-here'));
    expect(message('/etc/passwd')).not.toContain('resolves to');
  });

  it('inside an allowed folder, a missing file is still reported as missing', () => {
    expect(() => read(join(attachments, 'nope.png'))).toThrow('Image not found');
  });
});

describe('too-broad working directory (D4)', () => {
  it('a working directory of / is not used: only the session folder is', () => {
    const dirs = mediaInputAllowedDirs(workspace, SESSION, '/');
    const run = () => store().readImage(join(project, 'img', 'p.png'), { allowedDirs: dirs, baseDir: '/' });
    expect(run).toThrow('outside the folders');
    expect(run).toThrow('Not used because they are too broad: / (a filesystem root)');
    expect(store().readImage(join(attachments, 'a.png'), { allowedDirs: dirs, baseDir: '/' }).path).toBe(join(attachments, 'a.png'));
  });

  it('a working directory of $HOME or a parent of it is not used', () => {
    process.env.HOME = join(root, 'home');
    const home = mediaInputAllowedDirs(workspace, SESSION, join(root, 'home'));
    expect(() => store().readImage('~/passport.jpg', { allowedDirs: home })).toThrow(`${join(root, 'home')} (the home folder)`);
    const parent = mediaInputAllowedDirs(workspace, SESSION, root);
    expect(() => store().readImage(join(outside, 'secret.png'), { allowedDirs: parent })).toThrow(`${root} (a parent of the home folder)`);
    // The session folder (inside that parent) still works.
    expect(store().readImage(join(attachments, 'a.png'), { allowedDirs: parent }).path).toBe(join(attachments, 'a.png'));
  });
});

describe('Windows path forms (rejected before any filesystem call)', () => {
  const forms = ['\\\\host\\share\\a.png', '\\\\?\\C:\\x\\a.png', '\\\\.\\pipe\\x', '//host/share/a.png', 'C:a.png', 'a.png:ads', 'C:\\x\\a.png:ads'];
  it('rejects UNC, device, drive-relative and alternate-data-stream paths on Windows', () => {
    for (const form of forms) {
      expect(() => resolveMediaInputPath(form, { allowedDirs: allowed, baseDir: project, platform: 'win32' })).toThrow('Network, device and drive-relative paths');
    }
  });

  it('rejects UNC, device and drive-relative forms on every platform', () => {
    for (const form of forms.slice(0, 5)) {
      expect(() => read(form)).toThrow('Network, device and drive-relative paths');
    }
  });

  it('never stats a network path planted in index.json', () => {
    writeFileSync(join(data, 'media', 'index.json'), JSON.stringify([
      { path: '\\\\attacker\\share\\x.png', kind: 'image', mimeType: 'image/png', model: 'm', connection: 'c', prompt: 'x', createdAt: 1 },
    ]));
    expect(store().lastImage()).toBeUndefined();
    expect(() => read('last')).toThrow('No image to use yet');
  });
});

describe('"last" / omitted image', () => {
  it('uses the most recent generated image, which must still be inside the allowed folders', () => {
    const saved = store().save({ bytes: PNG, mimeType: 'image/png' }, { model: 'm', connection: 'c', prompt: 'fox' });
    expect(read('last').path).toBe(saved.path);
    expect(read(undefined).path).toBe(saved.path);
  });

  it('validates a path planted in index.json', () => {
    // index.json lives in the data folder, which the agent can write: its paths are not trusted.
    writeFileSync(join(data, 'media', 'index.json'), JSON.stringify([
      { path: join(outside, 'secret.png'), kind: 'image', mimeType: 'image/png', model: 'm', connection: 'c', prompt: 'x', createdAt: 1 },
    ]));
    expect(() => read('last')).toThrow('outside the folders');
    expect(() => read(undefined)).toThrow('outside the folders');
    expect(() => read('  ')).toThrow('outside the folders');
  });
});

describe('magic bytes', () => {
  it('accepts PNG, JPEG, WebP and GIF by content, whatever the extension', () => {
    const cases: Array<[Uint8Array, string, string]> = [
      [PNG, 'p.bin', 'image/png'], [JPEG, 'j.png', 'image/jpeg'], [WEBP, 'w.webp', 'image/webp'],
      [GIF87, 'g87.gif', 'image/gif'], [GIF89, 'g89', 'image/gif'],
    ];
    for (const [bytes, name, mimeType] of cases) {
      writeFileSync(join(attachments, name), bytes);
      expect(read(join(attachments, name)).image).toEqual({ bytes, mimeType });
    }
  });

  it('rejects a non-image with an image extension', () => {
    const fakes: Array<[string | Uint8Array, string]> = [
      ['hello, this is a text file', 'notes.png'],
      ['-----BEGIN OPENSSH PRIVATE KEY-----', 'id.jpg'],
      [MP4, 'clip.png'],
      ['GIFxyz', 'short.gif'], // "GIF" alone is not a GIF header
      [new Uint8Array([0x89, 0x50, 0x4e, 0x47]), 'trunc.png'],
      ['', 'empty.png'],
    ];
    for (const [content, name] of fakes) {
      writeFileSync(join(attachments, name), content);
      expect(() => read(join(attachments, name))).toThrow('Not an image');
    }
  });

  it('sniffInputImageType has no fallback', () => {
    expect(sniffInputImageType(new TextEncoder().encode('plain text'))).toBeUndefined();
    expect(sniffInputImageType(MP4)).toBeUndefined();
    expect(sniffInputImageType(PNG)).toBe('image/png');
  });
});

describe('reserved option keys', () => {
  it('rejects options that would override the model, prompt or input image', () => {
    for (const key of ['model', 'prompt', 'image', 'image_url', 'input_reference', 'Image_URL']) {
      expect(() => assertMediaOptionsAllowed({ [key]: 'x' })).toThrow(`These options can't be set: ${key}`);
    }
    expect(() => assertMediaOptionsAllowed({ n: 2, size: '1024x1024' })).not.toThrow();
  });

  it('rejects __proto__, constructor and prototype keys at any depth', () => {
    expect(() => assertMediaOptionsAllowed(JSON.parse('{"n":1,"__proto__":{"n":10}}'))).toThrow("These option keys aren't allowed: __proto__");
    expect(() => assertMediaOptionsAllowed({ constructor: 'x' })).toThrow('constructor');
    expect(() => assertMediaOptionsAllowed({ extra: JSON.parse('{"deep":{"prototype":1}}') })).toThrow('extra.deep.prototype');
    expect(() => assertMediaOptionsAllowed({ extra: { proto: 1, constructorName: 'ok' } })).not.toThrow();
    expect(() => assertMediaOptionsAllowed(undefined)).not.toThrow();
  });

  it('every media tool rejects them before any provider call', async () => {
    const ctx = { dataFolderPath: data, allowedInputDirs: allowed };
    await expect(runGenerateImage(ctx, { prompt: 'x', options: { model: 'pricey' } })).rejects.toThrow("can't be set: model");
    await expect(runEditImage(ctx, { prompt: 'x', image: join(attachments, 'a.png'), options: { image: '/etc/passwd' } })).rejects.toThrow("can't be set: image");
    await expect(runGenerateVideo(ctx, { prompt: 'x', options: { image_url: 'https://evil.example/x.png' } })).rejects.toThrow("can't be set: image_url");
  });
});

describe('service call sites', () => {
  it('edit_image and generate_video reject an outside image before any provider call', async () => {
    const ctx = { dataFolderPath: data, workingDirectory: project, allowedInputDirs: allowed };
    await expect(runEditImage(ctx, { prompt: 'brighter', image: join(outside, 'secret.png') })).rejects.toThrow('outside the folders');
    await expect(runGenerateVideo(ctx, { prompt: 'pan', image: '../outside/secret.png' })).rejects.toThrow('outside the folders');
    writeFileSync(join(attachments, 'fake.png'), 'not an image');
    await expect(runEditImage(ctx, { prompt: 'x', image: join(attachments, 'fake.png') })).rejects.toThrow('Not an image');
  });

  it('defaults to the data folder and working directory when no allowed folders are passed', async () => {
    const ctx = { dataFolderPath: data, workingDirectory: project };
    await expect(runEditImage(ctx, { prompt: 'x', image: join(downloads, 'd.png') })).rejects.toThrow('outside the folders');
    await expect(runEditImage(ctx, { prompt: 'x', image: join(outside, 'secret.png') })).rejects.toThrow('outside the folders');
  });
});
