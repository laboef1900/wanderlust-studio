import { lstat, readdir, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import sharp from 'sharp';
import { retargetImageOrigin } from '../../site/src/lib/images.js';
import { visitPastedUrls } from '../../site/src/lib/rendered-media.js';
import type { IdentityPortraitMap } from '../../site/src/lib/site-identity.js';
import type { BodyUsage } from './media-body-usage.js';
import { hostedImageKey } from './hosted-image-key.js';
import { assertSafeKey } from './storage.js';
import type { PostUsageRow } from './posts.js';
import type { PageContent, PagePair } from './pages.js';
import { bodyImageKey } from './publish-gate.js';
import { assertWorkWritable, type WorkCancellationOptions } from './work-cancellation.js';
import type { StoredJourney } from './journeys.js';
import type { ImageFormat } from './variants.js';

// The variant filename contract: `${key}-${width}.${format}` (see storage.ts /
// variants.ts). Everything under storageDir that matches this is a variant of
// some key; anything else is ignored by the media library.
// @ai-warning: keys carry a content/profile-hash suffix, but that is part of
// the key, not the variant suffix — this regex still only strips the trailing
// `-{width}.{avif|webp|jpeg}`, so a hashed key groups correctly.
export const VARIANT_FILE_RE = /-(\d+)\.(avif|webp|jpeg)$/;

// The untouched-original sibling written next to the variants (`${key}-orig.<ext>`,
// issue #21). It is a private DR asset, not a gallery item, but deleteMedia must
// remove it alongside the variants so deleting an image doesn't orphan its
// full-resolution original on disk.
export const ORIGINAL_FILE_RE = /-orig\.[a-z0-9]+$/i;

interface ContentUsage {
  kind: 'post' | 'page' | 'journey';
  key: string;
  title: string;
  // Saved versions, not evidence of what is served. Pages have no snapshot:
  // both legacy flags refer to the same saved content.
  published: boolean;
  working: boolean;
}

type AddUse = (photo: string | null, working: boolean, published: boolean) => void;

export type UsageRef = ContentUsage
  | { kind: 'portrait'; key: 'de' | 'en'; working: true; published: false }
  | { kind: 'release'; working: false; published: false };

export interface ImageUsageOptions {
  imageBase: string;
  aboutPortrait?: IdentityPortraitMap;
  releaseKeys?: ReadonlySet<string>;
  bodyKeys?: BodyUsage;
}

/** Resolve at the origin so the whole path, including the mount, is decoded
 * once. #334 accepts bases for images; links require an actual variant unless
 * they are explicit absolute URLs covered by the saved literal contract. */
export function savedImageResolver(imageBase: string) {
  const base = new URL(imageBase);
  const mount = decodeURIComponent(base.pathname).replace(/\/+$/, '');
  const prefix = mount ? `${mount.slice(1)}/` : '';
  return (src: string, documentUrl = base.origin, kind: 'image' | 'link' = 'image'): string | null => {
    let path: string | null;
    if (kind === 'link' && !/^https?:\/\//i.test(src)) {
      const url = URL.parse(src, documentUrl);
      if (!url || url.origin !== base.origin || url.protocol !== base.protocol) return null;
      try { path = decodeURIComponent(url.pathname.slice(1)); } catch { return null; }
      const variant = VARIANT_FILE_RE.exec(path);
      if (!variant) return null;
      path = path.slice(0, variant.index);
    } else {
      path = bodyImageKey(src, base.origin, documentUrl);
    }
    if (path === null || !path.startsWith(prefix)) return null;
    const key = path.slice(prefix.length);
    try { assertSafeKey(key); } catch { return null; }
    return key;
  };
}

/** Single-item observations and deletion use the very same index as the list. */
export function imageUsage(
  src: string, posts: PostUsageRow[], pages: PagePair[], journeys: StoredJourney[] = [], options?: ImageUsageOptions,
): UsageRef[] {
  return imageUsageBatch([src], posts, pages, journeys, options).get(src)!;
}

/**
 * Index the requested items by storage key. Each saved locale is scanned once,
 * including stranded/omitted rows and snapshots independent of the active site.
 */
export function imageUsageBatch(
  srcs: readonly string[],
  posts: PostUsageRow[],
  pages: PagePair[],
  journeys: StoredJourney[] = [],
  options?: ImageUsageOptions,
): Map<string, UsageRef[]> {
  const result = new Map<string, UsageRef[]>();
  if (!srcs.length) return result;
  const imageBase = options?.imageBase.replace(/\/+$/, '') ?? new URL(srcs[0]!).origin;
  const origin = new URL(imageBase).origin;
  const resolveImage = savedImageResolver(imageBase);
  const byKey = new Map<string, UsageRef[]>();
  for (const src of srcs) {
    const refs: UsageRef[] = [];
    byKey.set(hostedImageKey(src, imageBase), refs);
    result.set(src, refs);
  }

  // Only registered HTTP(S) fields are portable. Keep the whole pathname.
  function registered(src: string | undefined): string | null {
    if (!src) return null;
    const url = retargetImageOrigin(src, origin);
    return url.startsWith(`${origin}/`) ? resolveImage(url) : null;
  }

  function content(kind: ContentUsage['kind'], key: string, title: string): AddUse {
    const seen = new Map<string, ContentUsage>();
    return (photo, working, published) => {
      if (photo === null) return;
      const refs = byKey.get(photo);
      if (!refs) return;
      const ref = seen.get(photo);
      if (ref) {
        ref.working ||= working;
        ref.published ||= published;
      } else {
        const first = { kind, key, title, working, published };
        seen.set(photo, first);
        refs.push(first);
      }
    };
  }

  function collect(row: PostUsageRow | PageContent, add: AddUse) {
    const working = !('source' in row) || row.source === 'working';
    const published = !('source' in row) || row.source === 'published';
    if ('heroImage' in row) {
      add(registered(row.heroImage?.src), working, published);
      add(registered(row.titleImage?.src), working, published);
    }
    for (const src of Object.keys(row.images)) add(registered(src), working, published);
    const keys = options?.bodyKeys?.get(row);
    if (keys) {
      for (const photo of keys) add(photo, working, published);
    } else if (!options?.bodyKeys) {
      // Preserve literal evidence when body preparation was unavailable.
      // The server fails closed on deletion in that case.
      visitPastedUrls(row.bodyMarkdown, url => add(resolveImage(url), working, published));
    }
  }

  for (const [key, rows] of Map.groupBy(posts, row => row.translationKey)) {
    const add = content('post', key, rows.find(row => row.title)?.title || key);
    for (const row of rows) collect(row, add);
  }
  for (const page of pages) {
    const add = content('page', page.key, page.de.title || page.en.title || page.key);
    collect(page.de, add);
    collect(page.en, add);
  }
  for (const journey of journeys) {
    const add = content('journey', journey.id, journey.de.title || journey.en.title || journey.id);
    add(registered(journey.de.heroImage?.src), true, false);
    add(registered(journey.en.heroImage?.src), true, false);
    for (const locale of Object.values(journey.publishedSnapshot?.locales ?? {})) {
      // Even an unpublished journey can retain a protected snapshot.
      add(registered(locale.heroImage.src), false, journey.status === 'published');
    }
  }
  for (const key of ['de', 'en'] as const) {
    const photo = registered(options?.aboutPortrait?.[key]?.src);
    if (photo !== null) byKey.get(photo)?.push({ kind: 'portrait', key, working: true, published: false });
  }
  if (options?.releaseKeys) {
    for (const [photo, refs] of byKey) {
      if (options.releaseKeys.has(photo)) refs.push({ kind: 'release', working: false, published: false });
    }
  }
  return result;
}

/** The directory holding `key`'s files and the key's own filename, inside `storageDir`. */
function keyLocation(storageDir: string, key: string): { dir: string; base: string } {
  assertSafeKey(key); // path-traversal guard — same chokepoint as every write
  const root = resolve(storageDir);
  const target = resolve(root, key);
  const prefix = root.endsWith(sep) ? root : root + sep;
  // Deliberately redundant behind assertSafeKey; keep it inline on the resolved path, the only form static analysis credits.
  if (!target.startsWith(prefix)) throw new Error('unsafe storage key (resolves outside the storage directory)');
  return { dir: dirname(target), base: basename(target) };
}

/**
 * Unlink every variant file belonging to `key` (exact match after stripping
 * the variant suffix — sibling keys sharing a prefix are untouched).
 * Returns the number of files removed; 0 when the key has none.
 */
export async function deleteMedia(storageDir: string, key: string, opts: WorkCancellationOptions = {}): Promise<number> {
  assertWorkWritable(opts);
  const { dir, base } = keyLocation(storageDir, key);
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw e;
  }
  let removed = 0;
  for (const d of entries) {
    if (!d.isFile()) continue;
    // A file belongs to `key` when stripping its variant suffix — or its
    // `-orig.<ext>` suffix — yields exactly `base` (sibling keys sharing a
    // prefix, e.g. `hero` vs `hero-b`, are untouched).
    const isVariant = VARIANT_FILE_RE.test(d.name) && d.name.replace(VARIANT_FILE_RE, '') === base;
    const isOriginal = ORIGINAL_FILE_RE.test(d.name) && d.name.replace(ORIGINAL_FILE_RE, '') === base;
    if (isVariant || isOriginal) {
      assertWorkWritable(opts);
      await unlink(join(dir, d.name));
      removed++;
    }
  }
  return removed;
}

/** One variant file of a photo as it exists on disk (#570, the Versions list). */
export interface VariantFile {
  format: ImageFormat;
  /** From the filename — the variant contract. */
  width: number;
  /** From the file header; null when the file cannot be read as an image. */
  height: number | null;
  /** lstat size. */
  bytes: number;
}

/** A variant file plus its public URL, `${item.src}-${width}.${format}`. */
export interface MediaVersion extends VariantFile {
  src: string;
}

/**
 * What `GET /media/items/*?versions=1` adds as `versions`. `available` with no
 * items means the key has no variant files; `processing` rows are not read
 * (their set is in flux); `unavailable` is an unsafe stored key or a storage
 * error other than ENOENT.
 */
export type MediaVersions =
  | { availability: 'available'; items: MediaVersion[] }
  | { availability: 'processing' }
  | { availability: 'unavailable' };

/** The order versions of one width are listed in. */
const VARIANT_FORMAT_ORDER: readonly ImageFormat[] = ['avif', 'webp', 'jpeg'];

/** A variant's pixel height from its header; null when sharp cannot read it. */
async function headerHeight(file: string): Promise<number | null> {
  try {
    const { height } = await sharp(file).metadata(); // header only, no pixel decode
    return typeof height === 'number' && Number.isInteger(height) && height > 0 ? height : null;
  } catch {
    return null;
  }
}

/**
 * The variant files that exist for `key`, sorted by width and then AVIF, WebP,
 * JPEG. The DISK is the authoritative source (media-store.ts), so legacy,
 * partial and JPEG-only sets list exactly what is there.
 *
 * @ai-warning `key` comes from a database row here, and a row can be
 * hand-edited or restored from a dump: `assertSafeKey` is re-asserted BEFORE
 * any path is built, like `deleteMedia`, and its exact-base match keeps `hero`
 * from listing `hero-b`. Regular files only — `Dirent.isFile()` and then
 * `lstat().isFile()` — so a symlink is never followed and its target's size or
 * dimensions are never reported. The private original (`-orig.*`) cannot match
 * `VARIANT_FILE_RE` and is never listed.
 *
 * A missing directory (ENOENT) is an empty list. Every other error is THROWN:
 * the caller reports it as unavailable and must not log it with the path.
 */
export async function listVariantFiles(storageDir: string, key: string): Promise<VariantFile[]> {
  const { dir, base } = keyLocation(storageDir, key);
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const candidates: { format: ImageFormat; width: number; file: string }[] = [];
  for (const d of entries) {
    if (!d.isFile()) continue;
    const match = VARIANT_FILE_RE.exec(d.name);
    if (!match || d.name.replace(VARIANT_FILE_RE, '') !== base) continue;
    const format = VARIANT_FORMAT_ORDER.find((f) => f === match[2]);
    const width = Number(match[1]);
    // The public URL is rebuilt from the parsed width (`${src}-${width}.${format}`),
    // so a name that does not round-trip (`hero-0640.webp`, a width past the safe
    // integers) is not a variant the site can address and is left out.
    if (!format || String(width) !== match[1]) continue;
    candidates.push({ format, width, file: join(dir, d.name) });
  }
  const probed = await Promise.all(candidates.map(async ({ format, width, file }): Promise<VariantFile | null> => {
    let stat;
    try {
      stat = await lstat(file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; // deleted since the listing
      throw e;
    }
    if (!stat.isFile()) return null;
    return { format, width, height: await headerHeight(file), bytes: stat.size };
  }));
  const files = probed.filter((f): f is VariantFile => f !== null);
  return files.sort((a, b) =>
    a.width - b.width || VARIANT_FORMAT_ORDER.indexOf(a.format) - VARIANT_FORMAT_ORDER.indexOf(b.format));
}
