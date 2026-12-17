import { createHash } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { savedBodySources, type SavedBodySources } from '../../site/src/lib/rendered-media.js';
import { retargetImageOrigins } from '../../site/src/lib/images.js';
import { renderMarkdownForUsage } from '../../site/src/lib/render-markdown.js';
import type { LanguageConfig } from './language.js';
import { savedImageResolver } from './media-files.js';
import type { PageContent, PagePair } from './pages.js';
import type { PostUsageRow } from './posts.js';
import { publicPath } from './public-paths.js';

type BodyRow = PostUsageRow | PageContent;
export type BodyUsage = ReadonlyMap<BodyRow, ReadonlySet<string>>;

// Cache only source strings, never manuscripts, resolved keys, or failed renders.
// Budget for UTF-16 and entry/string overhead, including bodies with no sources.
const CACHE_BUDGET = 8 * 1024 * 1024;
const cache = new Map<string, { sources: SavedBodySources; bytes: number }>();
let cacheBytes = 0;
let coldRender = Promise.resolve();

async function bodySources(body: string, allowRender: boolean): Promise<SavedBodySources | undefined> {
  const digest = createHash('sha256').update(body, 'utf16le').digest('hex');
  const hit = cache.get(digest);
  if (hit) return hit.sources;
  if (!allowRender) return;

  // Serialize cold renders across concurrent Media requests. Recheck after the
  // previous request finishes and yield between bodies on a long initial scan.
  const previous = coldRender;
  const slot = Promise.withResolvers<void>();
  coldRender = slot.promise;
  await previous;
  try {
    const ready = cache.get(digest);
    if (ready) return ready.sources;
    await setImmediate();
    const { code, localImagePaths, literals } = await renderMarkdownForUsage(body);
    const sources = savedBodySources(code);
    for (const path of localImagePaths) sources.images.push(path);
    for (const url of literals) sources.links.push(url);
    let bytes = 384;
    for (const group of [sources.images, sources.links]) {
      for (let i = 0; i < group.length; i++) {
        // Only origin and pathname identify a photo. Keep the delimiter:
        // removing it too would let URL trim a space at the end of the path.
        const src = group[i]!;
        const suffix = src.search(/[?#]/);
        if (suffix !== -1) group[i] = src.slice(0, suffix + 1);
        bytes += 64 + 2 * group[i]!.length;
      }
    }
    if (bytes <= CACHE_BUDGET) {
      while (cacheBytes + bytes > CACHE_BUDGET) {
        const [oldest, entry] = cache.entries().next().value!;
        cache.delete(oldest);
        cacheBytes -= entry.bytes;
      }
      // A sliced srcset token must not keep the entire rendered HTML alive.
      cache.set(digest, { sources: structuredClone(sources), bytes });
      cacheBytes += bytes;
    }
    return sources;
  } finally {
    slot.resolve();
  }
}

/** Prepare once per corpus; match against the same locale row objects. Errors
 * propagate: an incomplete scan cannot authorize permanent deletion. */
export async function prepareBodyUsage(
  posts: readonly PostUsageRow[], pages: readonly PagePair[], imageBase: string, language: LanguageConfig,
): Promise<BodyUsage> {
  const result = new Map<BodyRow, Set<string>>();
  const origin = new URL(imageBase).origin;
  const resolveImage = savedImageResolver(imageBase);
  // Retained locales still own their prefixed routes for relative resolution.
  const routes: LanguageConfig = { primary: language.primary, locales: ['de', 'en'] };
  // Consume hits before admitting misses: a nearly full sequential scan
  // must not evict each next hit. Remember only one byte per input row,
  // never a queue of retargeted manuscripts, parsed sources or promises.
  let misses: Uint8Array | undefined;
  async function collect(row: BodyRow, index: number, allowRender: boolean, about = false) {
    // GFM recognizes bare URLs after entity and backslash decoding. Any
    // part of the scheme or its separators can be encoded; let the real
    // parser decide rather than duplicating its character-reference rules.
    if (allowRender && misses) {
      if (!misses[index]) return;
    } else if (!/[!<\[&\\]|https?:\/\/|www\./i.test(row.bodyMarkdown)) return;
    const { body } = retargetImageOrigins({ heroSrc: '', images: row.images, body: row.bodyMarkdown }, origin);
    const sources = await bodySources(body, allowRender);
    if (!sources) {
      misses ??= new Uint8Array(posts.length + 2 * pages.length);
      misses[index] = 1;
      return;
    }
    const { images, links } = sources;
    if (!images.length && !links.length) return;
    const path = publicPath(routes, row.locale, about ? 'about' : row.slug ? 'story' : 'home', row.slug);
    const url = new URL(path, origin).href;
    const keys = new Set<string>();
    for (const src of images) {
      const key = resolveImage(src, url);
      if (key !== null) keys.add(key);
    }
    for (const href of links) {
      const key = resolveImage(href, url, 'link');
      if (key !== null) keys.add(key);
    }
    if (keys.size) result.set(row, keys);
  }
  async function scan(allowRender: boolean) {
    let index = 0;
    for (const row of posts) await collect(row, index++, allowRender);
    for (const page of pages) {
      await collect(page.de, index++, allowRender, page.key === 'about');
      await collect(page.en, index++, allowRender, page.key === 'about');
    }
  }
  await scan(cache.size === 0);
  if (misses) await scan(true);
  return result;
}
