import type { Locale, PostStore } from './posts.js';

/**
 * Published locales for the unique translation keys, in one batch read when the store has one and
 * per key otherwise. Keys with no published locales map to an empty array.
 */
export async function publishedLocalesFor(
  posts: Pick<PostStore, 'getPublishedLocales'> & Partial<Pick<PostStore, 'getPublishedLocalesBatch'>>,
  keys: Iterable<string>,
): Promise<Map<string, Locale[]>> {
  const unique = [...new Set(keys)];
  if (!unique.length) return new Map();
  if (posts.getPublishedLocalesBatch) return posts.getPublishedLocalesBatch(unique);
  const locales = new Map<string, Locale[]>();
  await Promise.all(unique.map(async (key) => { locales.set(key, await posts.getPublishedLocales(key)); }));
  return locales;
}
