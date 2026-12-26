import { glob, readlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { RELEASE_STAMP_RE } from '../../site/src/lib/publication-manifest.js';
import { publicPath } from './public-paths.js';
import type { LanguageConfig } from './language.js';
import { legacyRedirect, readReleaseLanguage } from './redirects.js';
import type { ReleaseObservation } from './release-manifest.js';

type Story = { translationKey: string; locale: 'de' | 'en' };
interface ReleaseIndex {
  paths: Set<string>;
  stories: Map<string, Story>;
  language: LanguageConfig;
}

/** Only app-generated names reach the filesystem. Never resolve a beacon path against /data. */
async function indexRelease(root: string, release: ReleaseObservation): Promise<ReleaseIndex> {
  const language = await readReleaseLanguage(root);
  if (!language) throw new Error('Release language unavailable');
  const paths = new Set<string>();
  for await (const file of glob('**/index.html', { cwd: root })) {
    paths.add(file === 'index.html' ? '/' : `/${dirname(file)}/`);
  }
  if (!paths.has('/')) throw new Error('Release unavailable');
  const stories = new Map<string, Story>();
  if (release.release === 'known' && release.manifest.stamp === basename(root)) {
    for (const { locale, slug, translationKey } of release.manifest.posts) {
      if (language.locales.includes(locale)) stories.set(publicPath(language, locale, 'story', slug), { translationKey, locale });
    }
  }
  return { paths, stories, language };
}

/** One shared fill per immutable release. Publication sidecars are optional; HTML is authoritative. */
export function releaseLookup(siteDir: string, readManifest: () => Promise<ReleaseObservation>) {
  let cached: { root: string; index: Promise<ReleaseIndex> } | undefined;
  return async (path: string) => {
    const root = resolve(siteDir, await readlink(join(siteDir, 'current')));
    if (!RELEASE_STAMP_RE.test(basename(root)) || dirname(root) !== resolve(siteDir, 'releases')) return null;
    if (cached?.root !== root) {
      const index = readManifest().then(release => indexRelease(root, release));
      cached = { root, index };
      void index.catch(() => { if (cached?.index === index) cached = undefined; });
    }
    const { paths, stories, language } = await cached.index;
    const route = decodeURIComponent(path).replace(/\/index\.html$/, '/');
    if (legacyRedirect(route, language)) return null;
    const canonical = route.endsWith('/') ? route : route + '/';
    return { known: paths.has(canonical), canonical, story: stories.get(canonical) };
  };
}
