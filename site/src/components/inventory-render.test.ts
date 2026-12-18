import { Window } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import Dispatcher, { getStaticPaths } from '../pages/[...path].astro';
import NotFound from '../pages/404.astro';
import { publicRoutes } from '../lib/public-routes';
import type * as PublicRoutesModule from '../lib/public-routes';
import { buildSiteInventory } from '../lib/site-inventory';
import type * as SiteInventoryModule from '../lib/site-inventory';
import { homePath } from '../lib/paths';
import type { SiteLanguage } from '../lib/site-language';
import { pathOf, type Trip } from '../lib/trips';
import type { Locale } from '../i18n/ui';
import { modes, tripFixture } from '../../test/journey-fixtures';

const content = vi.hoisted(() => ({ trips: [] as Trip[], navigation: undefined as unknown }));
vi.mock('astro:content', () => ({
  getCollection: async (name: string) => name === 'trips' ? content.trips : [],
  getEntry: async (collection: string) => collection === 'navigation' ? { data: content.navigation } : undefined,
  render: async () => ({ headings: [] }),
}));
// Pass-through spies on the real modules: they count calls and change nothing.
vi.mock('../lib/site-inventory', async (importOriginal) => {
  const real = await importOriginal<typeof SiteInventoryModule>();
  return { ...real, buildSiteInventory: vi.fn(real.buildSiteInventory) };
});
vi.mock('../lib/public-routes', async (importOriginal) => {
  const real = await importOriginal<typeof PublicRoutesModule>();
  return { ...real, publicRoutes: vi.fn(real.publicRoutes) };
});

const windows: Window[] = [];
function documentOf(html: string) {
  const window = new Window(); windows.push(window);
  return new window.DOMParser().parseFromString(html, 'text/html');
}
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(windows.splice(0).map((window) => window.happyDOM.close()));
});

const linked = (locale: Locale, mode: SiteLanguage) => pathOf(tripFixture('story-0', locale), mode);

/** Renders every dispatcher page plus 404 the way a build does: one getStaticPaths, then one render per path. */
async function renderSite(mode: SiteLanguage, stories: number) {
  vi.stubEnv('SITE_LANGUAGE_JSON', JSON.stringify(mode));
  // `posts` is a grandfathered story slug in the primary namespace: one warning per route validation.
  content.trips = ['posts', ...Array.from({ length: stories }, (_, index) => `story-${index}`)]
    .flatMap((key) => [tripFixture(key, 'de'), tripFixture(key, 'en')]);
  content.navigation = { version: 1, header: [{ kind: 'builtin', target: 'stories' }, { kind: 'builtin', target: 'map' }],
    footer: [{ kind: 'path', href: Object.fromEntries(mode.locales.map((locale) => [locale, linked(locale, mode)])), label: { de: 'Linked', en: 'Linked' } },
      { kind: 'path', href: { de: '/missing-714/', en: '/missing-714/' }, label: { de: 'Missing', en: 'Missing' } }], legal: [] };
  vi.mocked(buildSiteInventory).mockClear();
  vi.mocked(publicRoutes).mockClear();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const pages = new Map<string, string>();
  let messages: string[];
  try {
    const container = await AstroContainer.create();
    for (const { params, props } of await getStaticPaths()) {
      pages.set(props.route.path, await container.renderToString(Dispatcher, {
        params, props: { ...props }, request: new Request(`https://simonswanderlust.com${props.route.path}`),
      }));
    }
    pages.set('/404.html', await container.renderToString(NotFound, { request: new Request('https://simonswanderlust.com/404.html') }));
    messages = warn.mock.calls.map(([message]) => String(message));
  } finally {
    warn.mockRestore();
  }
  return { pages, counts: {
    inventories: vi.mocked(buildSiteInventory).mock.calls.length,
    routeInventories: vi.mocked(publicRoutes).mock.calls.length,
    routeValidations: messages.filter((message) => message.endsWith(': story:posts:' + mode.primary + ' and app:posts')).length,
    navigationWarnings: messages.filter((message) => message.endsWith('relative target is not emitted')).length,
  } };
}

describe('dispatcher render path', () => {
  it.each(modes)('builds the inventory a constant number of times as pages grow in $primary/$locales', async (mode) => {
    const small = await renderSite(mode, 1);
    const large = await renderSite(mode, 6);
    expect(large.pages.size).toBeGreaterThanOrEqual(small.pages.size + 5 * mode.locales.length);
    expect(large.counts).toEqual(small.counts);
    // The dispatcher's getStaticPaths and 404.astro each build one inventory.
    expect(small.counts).toEqual({ inventories: 2, routeInventories: 2, routeValidations: 2, navigationWarnings: 2 * mode.locales.length });
  });
  it.each(modes)('marks the rendered page from the shared inventory in $primary/$locales', async (mode) => {
    const { pages } = await renderSite(mode, 2);
    for (const locale of mode.locales) {
      const home = documentOf(pages.get(homePath(locale, mode))!);
      expect([...home.querySelectorAll('header a[aria-current="page"]')].map((link) => link.getAttribute('href'))).toEqual([`${homePath(locale, mode)}#stories`]);
      const story = documentOf(pages.get(linked(locale, mode))!);
      const manual = [...story.querySelectorAll('footer a')].find((link) => link.textContent?.trim() === 'Linked');
      expect(manual?.getAttribute('href')).toBe(linked(locale, mode));
      expect(manual?.hasAttribute('aria-current')).toBe(false);
      expect(story.querySelectorAll('header a[aria-current], footer a[aria-current]')).toHaveLength(0);
      expect(story.body.textContent).not.toContain('Missing');
    }
  });
});
