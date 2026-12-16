import { createHash } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { savedBodyImageSources } from '../../site/src/lib/rendered-media.js';
import { retargetImageOrigins } from '../../site/src/lib/images.js';
import { renderMarkdownForUsage } from '../../site/src/lib/render-markdown.js';
import type { LanguageConfig } from './language.js';
import type { PageContent, PagePair } from './pages.js';
import type { PostUsageRow } from './posts.js';
import { publicPath } from './public-paths.js';
import { bodyImageKey } from './publish-gate.js';
import { assertSafeKey } from './storage.js';

type BodyRow = PostUsageRow | PageContent;
export type BodyUsage = ReadonlyMap<BodyRow, ReadonlySet<string>>;

// Cache only source strings, never manuscripts, resolved keys, or failed renders.
// Budget for UTF-16 and entry/string overhead, including bodies with no sources.
const CACHE_BUDGET = 8 * 1024 * 1024;
const cache = new Map<string, { sources: string[]; bytes: number }>();
let cacheBytes = 0;
let coldRender = Promise.resolve();

async function bodySources(body: string): Promise<string[]> {
  const digest = createHash('sha256').update(body, 'utf16le').digest('hex');
  const hit = cache.get(digest);
  if (hit) return hit.sources;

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
    const { code, localImagePaths } = await renderMarkdownForUsage(body);
    const sources = savedBodyImageSources(code);
    for (const path of localImagePaths) sources.push(path);
    const bytes = sources.reduce((size, src) => size + 64 + 2 * src.length, 256);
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

/** Resolve at the origin so #334 decodes the entire path exactly once before
 * comparing the mount. Publication keeps its own configured-base checks. */
export function savedImageResolver(imageBase: string) {
  const base = new URL(imageBase);
  const mount = decodeURIComponent(base.pathname).replace(/\/+$/, '');
  const prefix = mount ? `${mount.slice(1)}/` : '';
  return (src: string, documentUrl = base.origin): string | null => {
    const path = bodyImageKey(src, base.origin, documentUrl);
    if (path === null || !path.startsWith(prefix)) return null;
    const key = path.slice(prefix.length);
    try { assertSafeKey(key); } catch { return null; }
    return key;
  };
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
  async function collect(row: BodyRow, about = false) {
    if (!/[!<]/.test(row.bodyMarkdown)) return;
    const { body } = retargetImageOrigins({ heroSrc: '', images: row.images, body: row.bodyMarkdown }, origin);
    const sources = await bodySources(body);
    if (!sources.length) return;
    const path = publicPath(routes, row.locale, about ? 'about' : row.slug ? 'story' : 'home', row.slug);
    const url = new URL(path, origin).href;
    const keys = new Set<string>();
    for (const src of sources) {
      const key = resolveImage(src, url);
      if (key !== null) keys.add(key);
    }
    if (keys.size) result.set(row, keys);
  }
  for (const row of posts) await collect(row);
  for (const page of pages) {
    await collect(page.de, page.key === 'about');
    await collect(page.en, page.key === 'about');
  }
  return result;
}
