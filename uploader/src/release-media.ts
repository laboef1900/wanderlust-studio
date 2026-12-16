import { constants } from 'node:fs';
import { lstat, open, opendir, readlink } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { RELEASE_MANIFEST_MAX_BYTES, RELEASE_STAMP_RE } from '../../site/src/lib/publication-manifest.js';
import { visitRenderedMedia } from '../../site/src/lib/rendered-media.js';
import { hostedImageKey } from './hosted-image-key.js';
import { writeReleaseSidecar } from './release-manifest.js';
import { assertSafeKey } from './storage.js';
import { assertWorkWritable, type WorkCancellationOptions } from './work-cancellation.js';

export type ReleaseMediaObservation =
  | { release: 'none' | 'unknown' }
  | { release: 'known'; keys: ReadonlySet<string> };

/** Both the private JSON and each individual HTML input must be regular,
 * bounded UTF-8 files. Do not block on a FIFO or follow a final symlink. */
async function readRegularText(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > RELEASE_MANIFEST_MAX_BYTES) throw new Error('Invalid release file');
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== stat.size) throw new Error('Release file changed while reading');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length));
  } finally { await file.close(); }
}

async function releaseDirectory(siteDir: string, stamp: string): Promise<string> {
  const releases = join(siteDir, 'releases');
  const path = join(releases, stamp);
  if (!RELEASE_STAMP_RE.test(stamp) || !(await lstat(releases)).isDirectory() || !(await lstat(path)).isDirectory()) {
    throw new Error('Invalid release directory');
  }
  return path;
}

function inventoryKeys(value: unknown, stamp: string): Set<string> {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 3 ||
      !('schema' in value) || value.schema !== 1 || !('stamp' in value) || value.stamp !== stamp ||
      !('keys' in value) || !Array.isArray(value.keys)) throw new Error('Invalid release media inventory');
  const keys = new Set<string>();
  for (const key of value.keys) {
    if (typeof key !== 'string' || keys.has(key)) throw new Error('Invalid release media key');
    assertSafeKey(key);
    keys.add(key);
  }
  return keys;
}

/** No cache, including on delete. Only readlink's own ENOENT establishes that
 * there is no release. A legacy, dangling or uninspectable release is unknown. */
export async function readReleaseMedia(siteDir: string): Promise<ReleaseMediaObservation> {
  let target: string;
  try { target = await readlink(join(siteDir, 'current')); }
  catch (error) {
    return { release: error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT' ? 'none' : 'unknown' };
  }
  try {
    const stamp = basename(target);
    const relative = join('releases', stamp);
    if (target !== relative && target !== `./${relative}` && target !== resolve(siteDir, relative)) return { release: 'unknown' };
    await releaseDirectory(siteDir, stamp);
    const directory = join(siteDir, 'manifests');
    if (!(await lstat(directory)).isDirectory()) return { release: 'unknown' };
    const json = await readRegularText(join(directory, `${stamp}.media.json`));
    return { release: 'known', keys: inventoryKeys(JSON.parse(json), stamp) };
  } catch { return { release: 'unknown' }; }
}

/** Ignore bare bases (including ordinary page links), unrelated URLs and
 * filenames that cannot address a storage key. Decode only after URL parsing. */
function variantKey(url: URL, origin: string, base: string): string | null {
  if (url.origin !== origin || (url.protocol !== 'https:' && url.protocol !== 'http:')) return null;
  try {
    const path = decodeURIComponent(url.pathname);
    const suffix = /-\d+\.(?:avif|webp|jpeg)$/.exec(path);
    if (!suffix) return null;
    return hostedImageKey(origin + path.slice(0, suffix.index), base);
  } catch { return null; }
}

export interface ReleaseMediaOrigins {
  imageBase: string;
  documentOrigin: string | null;
}

/** Scan only the staged bytes for this stamp. Nothing becomes visible until
 * the full walk succeeds; a failure never publishes a partial or empty guess. */
export async function publishReleaseMedia(
  siteDir: string, stamp: string, origins: ReleaseMediaOrigins, work: WorkCancellationOptions,
): Promise<void> {
  try {
    assertWorkWritable(work);
    const root = await releaseDirectory(siteDir, stamp);
    const image = new URL(origins.imageBase);
    if (!['http:', 'https:'].includes(image.protocol) || image.username || image.password || image.search || image.hash) {
      throw new Error('Invalid image base');
    }
    const base = image.origin + decodeURIComponent(image.pathname).replace(/\/+$/, '');
    // Relative links belong to the blog, not a separate image host. Without
    // a configured canonical origin we cannot rule out same-origin serving.
    const documentOrigin = origins.documentOrigin ?? image.origin;
    const keys = new Set<string>();
    let bytes = JSON.stringify({ schema: 1, stamp, keys: [] }).length;
    const collect = (url: URL) => {
      const key = variantKey(url, image.origin, base);
      if (key === null || keys.has(key)) return;
      // Safe keys are unescaped ASCII. Bound the set as we go, not only after serialization.
      bytes += key.length + (keys.size ? 3 : 2);
      if (bytes > RELEASE_MANIFEST_MAX_BYTES) throw new Error('Release media inventory too large');
      keys.add(key);
    };
    let sawHtml = false;
    async function scan(directory: string, route: string): Promise<void> {
      assertWorkWritable(work);
      for await (const entry of await opendir(directory)) {
        assertWorkWritable(work);
        const path = join(directory, entry.name);
        const segment = encodeURIComponent(entry.name);
        if (entry.isDirectory()) await scan(path, `${route}${segment}/`);
        else if (!entry.isFile()) throw new Error('Unsupported release entry');
        else if (/\.html?$/i.test(entry.name)) {
          const documentUrl = new URL(entry.name === 'index.html' ? route : route + segment, documentOrigin);
          visitRenderedMedia(await readRegularText(path), documentUrl, collect);
          sawHtml = true;
        }
      }
    }
    await scan(root, '/');
    if (!sawHtml) throw new Error('No rendered pages');
    await writeReleaseSidecar(siteDir, stamp, 'media', JSON.stringify({ schema: 1, stamp, keys: [...keys] }), work);
  } catch {
    assertWorkWritable(work);
    try { console.warn('Release media inventory unavailable; photo deletion requires a successful rebuild.'); }
    catch { /* Diagnostics cannot change promotion. */ }
  }
}
