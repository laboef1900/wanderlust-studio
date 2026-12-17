import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FileSystem from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RELEASE_MANIFEST_MAX_BYTES } from '../../site/src/lib/publication-manifest.js';
import { publishReleaseMedia, readReleaseMedia } from '../src/release-media.js';
import { StorageReadOnlyError } from '../src/storage-owner.js';

const faults = vi.hoisted(() => ({
  link: undefined as (() => void) | undefined,
  open: undefined as ((path: string) => void) | undefined,
  afterStat: undefined as (() => Promise<void>) | undefined,
  afterWrite: undefined as (() => void) | undefined,
}));
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof FileSystem>();
  return {
    ...fs,
    readlink: async (path: string) => { faults.link?.(); return fs.readlink(path); },
    open: async (...args: Parameters<typeof fs.open>) => {
      faults.open?.(String(args[0]));
      const file = await fs.open(...args);
      if (faults.afterStat) {
        const stat = file.stat.bind(file);
        vi.spyOn(file, 'stat').mockImplementation(async () => {
          const result = await stat();
          await faults.afterStat?.();
          return result;
        });
      }
      return file;
    },
    writeFile: async (...args: Parameters<typeof fs.writeFile>) => { await fs.writeFile(...args); faults.afterWrite?.(); },
  };
});
const fs = await vi.importActual<typeof FileSystem>('node:fs/promises');
const stamp = '1793280607605-1-0000';
const base = 'https://cdn.example:8443/library/';
const unconfigured = { imageBase: base, documentOrigin: null };
const valid = { schema: 1, stamp, keys: ['trips/image-2'] };
let root: string;
let release: string;
let link: string;
let file: string;
beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), 'release-media-'));
  release = join(root, 'releases', stamp);
  link = join(root, 'current');
  file = join(root, 'manifests', `${stamp}.media.json`);
  await fs.mkdir(release, { recursive: true });
  await fs.mkdir(join(root, 'manifests'));
});
afterEach(async () => {
  faults.link = faults.open = faults.afterStat = faults.afterWrite = undefined;
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

describe('fresh served media evidence', () => {
  it('distinguishes absent, unreadable, non-link, legacy, valid empty and newly corrupt evidence', async () => {
    expect(await readReleaseMedia(root)).toEqual({ release: 'none' });
    faults.link = () => { throw Object.assign(new Error('private'), { code: 'EIO' }); };
    expect(await readReleaseMedia(root)).toEqual({ release: 'unknown' });
    faults.link = undefined;
    await fs.writeFile(link, 'not a link');
    expect(await readReleaseMedia(root)).toEqual({ release: 'unknown' });
    await fs.unlink(link);
    await fs.symlink(join('releases', stamp), link);
    await fs.writeFile(join(root, 'manifests', `${stamp}.json`), JSON.stringify({ schema: 1, stamp, posts: [] }));
    expect(await readReleaseMedia(root)).toEqual({ release: 'unknown' });
    await fs.writeFile(file, JSON.stringify({ ...valid, keys: [] }));
    expect(await readReleaseMedia(root)).toEqual({ release: 'known', keys: new Set() });
    await fs.writeFile(file, '{');
    expect(await readReleaseMedia(root)).toEqual({ release: 'unknown' });
    await fs.writeFile(file, JSON.stringify(valid));
    expect(await readReleaseMedia(root)).toEqual({ release: 'known', keys: new Set(valid.keys) });
  });

  it.each([
    { schema: 2 }, { stamp: '1-1-0001' }, { extra: true }, { keys: 'a' }, { keys: ['x', 'x'] }, { keys: [1] },
    { keys: ['x', '../secret'] }, { keys: ['x/'] }, { keys: ['a//b'] }, { keys: ['a'.repeat(201)] },
  ])('rejects the entire inventory for %j', async patch => {
    await fs.symlink(release, link);
    await fs.writeFile(file, JSON.stringify({ ...valid, ...patch }));
    expect(await readReleaseMedia(root)).toEqual({ release: 'unknown' });
  });

  it.each(['outside', 'alias', 'bad-stamp', 'dangling', 'symlink-release', 'symlink-file', 'symlink-parent', 'directory'])('does not trust %s', async kind => {
    await fs.writeFile(file, JSON.stringify(valid));
    let target = release;
    const outside = join(root, 'other', stamp);
    await fs.mkdir(outside, { recursive: true });
    if (kind === 'outside') target = outside;
    if (kind === 'alias') target = `other/../releases/${stamp}`;
    if (kind === 'bad-stamp') {
      target = join(root, 'releases', 'invalid');
      await fs.mkdir(target);
      await fs.writeFile(join(root, 'manifests', 'invalid.media.json'), JSON.stringify({ ...valid, stamp: 'invalid' }));
    }
    if (kind === 'dangling' || kind === 'symlink-release') await fs.rmdir(release);
    if (kind === 'symlink-release') await fs.symlink(outside, release);
    if (kind === 'symlink-file' || kind === 'directory') {
      await fs.rename(file, join(outside, 'payload'));
      if (kind === 'directory') await fs.mkdir(file);
      else await fs.symlink(join(outside, 'payload'), file);
    }
    if (kind === 'symlink-parent') {
      await fs.rename(join(root, 'manifests'), join(root, 'external'));
      await fs.symlink(join(root, 'external'), join(root, 'manifests'));
    }
    await fs.symlink(target, link);
    expect(await readReleaseMedia(root)).toEqual({ release: 'unknown' });
  });

  it('accepts exactly 8 MiB but refuses larger input, growth and short reads even with valid JSON', async () => {
    await fs.symlink(release, link);
    const json = JSON.stringify(valid);
    await fs.writeFile(file, json.padEnd(RELEASE_MANIFEST_MAX_BYTES));
    expect(await readReleaseMedia(root)).toEqual({ release: 'known', keys: new Set(valid.keys) });
    await fs.appendFile(file, ' ');
    expect(await readReleaseMedia(root)).toEqual({ release: 'unknown' });
    await fs.writeFile(file, json);
    faults.afterStat = () => fs.appendFile(file, ' ');
    expect(await readReleaseMedia(root)).toEqual({ release: 'unknown' });
    faults.afterStat = () => fs.truncate(file, json.length);
    expect(await readReleaseMedia(root)).toEqual({ release: 'unknown' });
  });
});

describe('rendered release inventory', () => {
  it('collects unique complete hosted keys across pages, variant formats, URL spellings and configured prefixes', async () => {
    const story = join(release, 'library', 'en', 'story');
    await fs.mkdir(story, { recursive: true });
    await fs.writeFile(join(story, 'index.html'), `<picture>
      <source srcset="photo-640.avif 640w, ../%74itle-123.jpeg?x=1&amp;y=2 123w">
      <img src="//CDN.example:8443/library/en/story/photo-1280.webp#crop">
      </picture><a href="/library/gallery%2Ffull%2D99%2Ewebp">Open</a>
      <img src="/libr&#97;ry/portrait-640.jpeg"><img src="${base}photo-2-1920.webp">
      <img src="https://foreign.example:8443/library/other-640.webp"><img src="/library2/sibling-640.webp">
      <img src="https://cdn.example/library/port-640.webp"><img src="${base}double//slash-640.webp">
      <a href="${base}not-a-variant">page</a><a href="${base}x-640.webp.pdf">PDF</a>
      <a href="${base}x-orig.jpeg">original</a><a href="${base}x-640.jpg">other</a>`);
    await fs.writeFile(join(release, '404.html'), '<meta property="og:image" content="/library/social-42.webp">');
    await fs.writeFile(join(release, 'app.js'), '<img src="/library/ignored-640.webp">');
    await publishReleaseMedia(root, stamp, unconfigured, {});
    await fs.symlink(release, link);
    expect(await readReleaseMedia(root)).toEqual({ release: 'known', keys: new Set([
      'en/story/photo', 'en/title', 'gallery/full', 'portrait', 'photo-2', 'social',
    ]) });
    expect(await fs.readFile(file, 'utf8')).not.toContain('cdn.example');
  });

  it.each([
    { documentOrigin: 'https://blog.example', expected: ['absolute', 'network'] },
    { documentOrigin: 'http://localhost:3000', expected: ['absolute'] },
    { documentOrigin: 'https://cdn.example:8443', expected: ['absolute', 'network', 'root', 'en/story/local', 'en/parent'] },
    { documentOrigin: null, expected: ['absolute', 'network', 'root', 'en/story/local', 'en/parent'] },
  ])('resolves against the document route and scheme with blog origin $documentOrigin', async ({ documentOrigin, expected }) => {
    const story = join(release, 'library', 'en', 'story');
    await fs.mkdir(story, { recursive: true });
    await fs.writeFile(join(story, 'index.html'), `
      <a href="${base}absolute-640.webp">Original</a>
      <a href="//cdn.example:8443/library/network-640.avif">Download</a>
      <a href="/library/root-640.webp">Root</a>
      <a href="local-640.webp?size=full#download">Local</a>
      <img src="../parent-640.jpeg">
      <a href="https://blog.example/library/foreign-640.webp">Blog</a>
      <a href="//blog.example/library/elsewhere-640.webp">Elsewhere</a>
      <img src="https://cdn.example:8443/library2/sibling-640.webp">
      <a href="../../../outside-640.webp">Outside the image mount</a>`);
    await publishReleaseMedia(root, stamp, { imageBase: base, documentOrigin }, {});
    await fs.symlink(release, link);
    expect(await readReleaseMedia(root)).toEqual({ release: 'known', keys: new Set(expected) });
  });

  it.each(['no pages', 'bad utf8', 'oversized', 'symlink', 'read error', 'failed write'])('never installs partial evidence after %s', async failure => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => { throw new Error('log sink'); });
    const broken = join(release, 'other.html');
    if (failure !== 'no pages') await fs.writeFile(join(release, 'index.html'), '<img src="/library/first-640.jpeg">');
    if (failure === 'bad utf8') await fs.writeFile(broken, Buffer.from([0xff]));
    if (failure === 'oversized') await fs.writeFile(broken, 'x'.repeat(RELEASE_MANIFEST_MAX_BYTES + 1));
    if (failure === 'symlink') await fs.symlink(root, join(release, 'outside'));
    if (failure === 'read error') {
      await fs.writeFile(broken, 'second');
      faults.open = path => { if (path === broken) throw new Error('/private/diagnostic'); };
    }
    if (failure === 'failed write') faults.afterWrite = () => { throw new Error('/private/diagnostic'); };
    await publishReleaseMedia(root, stamp, unconfigured, {});
    expect(warn).toHaveBeenCalledExactlyOnceWith('Release media inventory unavailable; photo deletion requires a successful rebuild.');
    await fs.symlink(release, link);
    expect(await readReleaseMedia(root)).toEqual({ release: 'unknown' });
    await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['lease', 'abort'])('fences the sidecar rename on %s loss after the admitted write', async mode => {
    await fs.writeFile(join(release, 'index.html'), '<img src="/library/first-640.jpeg">');
    const controller = new AbortController();
    let writable = true;
    faults.afterWrite = () => { if (mode === 'lease') writable = false; else controller.abort(); };
    await expect(publishReleaseMedia(root, stamp, unconfigured, { isWritable: () => writable, signal: controller.signal }))
      .rejects.toBeInstanceOf(StorageReadOnlyError);
    expect(await fs.readdir(join(root, 'manifests'))).toEqual([`.${stamp}.media.partial`]);
  });
});
