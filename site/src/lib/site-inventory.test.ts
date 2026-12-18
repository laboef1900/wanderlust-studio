import { describe, expect, it, vi } from 'vitest';
import { useTranslations, type Locale } from '../i18n/ui';
import { DEFAULT_NAVIGATION, NAV_SLOTS, validateNavigation, type NavSlot } from './navigation';
import { pageDataSchema, type PublicPage } from './page-content';
import { aboutPath, homePath, mapPath, rssPath } from './paths';
import { emittedPaths, normalizePublicPath, pageAlternates, publicRoutes, type PublicRoute } from './public-routes';
import { markCurrentNavigation, type ResolvedNavigation } from './resolve-navigation';
import { buildSiteInventory, dispatchProps, type SiteSnapshot } from './site-inventory';
import type { SiteLanguage } from './site-language';
import { pathOf, type Trip } from './trips';
import { journeyFixture, modes, tripFixture } from '../../test/journey-fixtures';

/**
 * The pre-#714 `resolveNavigation`, frozen verbatim: `Base.astro` ran it (after `publicRoutes`) on
 * every page. The inventory path must give each page exactly what this gave it.
 */
function legacyResolveNavigation(value: unknown, routes: PublicRoute[], language: SiteLanguage, locale: Locale, pathname: string,
  warn: (message: string) => void = console.warn): ResolvedNavigation {
  const config = validateNavigation(value);
  const result: ResolvedNavigation = { header: [], footer: [], legal: [] };
  if (!language.locales.includes(locale)) return result;
  const t = useTranslations(locale);
  const paths = emittedPaths(routes, language);
  for (const slot of Object.keys(NAV_SLOTS) as NavSlot[]) {
    for (const item of config[slot]) {
      let href: string | undefined;
      let label = item.label?.[locale];
      if (item.kind === 'builtin') {
        const kind = item.target === 'stories' ? 'home' : item.target;
        const route = routes.find((route) => route.locale === locale && route.kind === kind);
        href = route ? route.path + (item.target === 'stories' ? '#stories' : '') : undefined;
        label ??= t(`nav.${item.target}`);
      } else if (item.kind === 'page') {
        const route = routes.find((route) => route.locale === locale && (route.kind === 'about' ? item.target === 'about'
          : route.kind === 'page' && route.page.data.key === item.target));
        href = route?.path;
        label ??= t(`nav.${item.target}`);
      } else {
        href = item.href[locale];
        if (href && item.kind === 'path' && !paths.has(normalizePublicPath(href))) {
          warn(`Navigation ${slot}/${locale}: relative target is not emitted`);
          continue;
        }
      }
      if (!href || !label) continue;
      result[slot].push({ href, label, external: item.kind === 'external',
        current: (item.kind === 'builtin' || item.kind === 'page') && normalizePublicPath(href) === normalizePublicPath(pathname) });
    }
  }
  return result;
}

const empty = { version: 1, header: [], footer: [], legal: [] };
const page = (key: 'contact' | 'privacy', locale: Locale, slug: string): PublicPage =>
  ({ id: `${key}/${locale}`, data: pageDataSchema.parse({ key, locale, slug, title: key }) });
const both = (key: string): Trip[] => [tripFixture(key, 'de'), tripFixture(key, 'en')];
const story = (key: string, locale: Locale, mode: SiteLanguage) => pathOf(tripFixture(key, locale), mode);

/** Stories, a journey, basic pages (one untranslated) and every navigation item kind. */
function snapshot(mode: SiteLanguage): SiteSnapshot {
  const text = (value: string) => ({ de: value, en: value });
  return {
    trips: [...both('a'), ...both('c'), tripFixture('solo', 'de')],
    pages: [page('contact', 'de', 'kontakt'), page('contact', 'en', 'contact'), page('privacy', 'de', 'datenschutz')],
    journeys: [journeyFixture('de'), journeyFixture('en')],
    navigation: {
      version: 1,
      header: [{ kind: 'builtin', target: 'stories' }, { kind: 'builtin', target: 'home', label: text('Start') },
        { kind: 'builtin', target: 'map' }, { kind: 'builtin', target: 'regions' }, { kind: 'page', target: 'about' }],
      footer: [{ kind: 'page', target: 'contact' }, { kind: 'page', target: 'privacy' }, { kind: 'page', target: 'legal' },
        // A manual link to a page that is rendered: equal hrefs must never make it current.
        { kind: 'path', href: Object.fromEntries(mode.locales.map((locale) => [locale, story('a', locale, mode)])), label: text('Story a') },
        { kind: 'path', href: text('/missing-714/'), label: text('Missing') }],
      legal: [{ kind: 'path', href: Object.fromEntries(mode.locales.map((locale) => [locale, rssPath(locale, mode)])), label: text('Feed') },
        { kind: 'external', href: text('https://example.org/source'), label: text('Source') }],
    },
  };
}
const quiet = () => {};

describe('site inventory: routes', () => {
  // Ported from public-routes.test.ts: the approved literal inventory now comes from the inventory.
  const trips: Trip[] = [
    { id: 'de/reise', collection: 'trips', data: { title: 'Reise', date: new Date('2024-01-01'), translationKey: 'pair', region: 'europe', country: 'Deutschland', countryCode: 'DE', excerpt: 'Reise', heroImage: { src: 'https://example.com/photo', width: 100, height: 100, alt: '' }, coordinates: { lat: 1, lng: 2 } } },
    { id: 'en/journey', collection: 'trips', data: { title: 'Journey', date: new Date('2024-01-01'), translationKey: 'pair', region: 'europe', country: 'Germany', countryCode: 'DE', excerpt: 'Journey', heroImage: { src: 'https://example.com/photo', width: 100, height: 100, alt: '' }, coordinates: { lat: 1, lng: 2 } } },
  ];
  const literal: string[][] = [
    ['/', '/uber-mich/', '/karte/', '/reiseziele/', '/reiseziele/europa/', '/reise/', '/en/', '/en/about-me/', '/en/map/', '/en/destinations/', '/en/destinations/europe/', '/en/journey/'],
    ['/', '/about-me/', '/travel-map/', '/destinations/', '/destinations/europe/', '/journey/', '/de/', '/de/uber-mich/', '/de/karte/', '/de/reiseziele/', '/de/reiseziele/europa/', '/de/reise/'],
    ['/', '/uber-mich/', '/karte/', '/reiseziele/', '/reiseziele/europa/', '/reise/'],
    ['/', '/about-me/', '/travel-map/', '/destinations/', '/destinations/europe/', '/journey/'],
  ];
  it.each(modes.map((mode, index) => ({ mode, paths: literal[index]! })))('keeps the approved literal inventory for $mode.primary/$mode.locales', ({ mode, paths }) => {
    const { routes } = buildSiteInventory({ trips, pages: [], journeys: [], navigation: undefined }, mode);
    expect(routes.map(({ path }) => path).sort()).toEqual([...paths].sort());
  });
  it.each(modes)('emits exactly the routes publicRoutes emits for $primary/$locales', (mode) => {
    const input = snapshot(mode);
    expect(buildSiteInventory(input, mode, quiet).routes).toEqual(publicRoutes(input.trips, mode, input, quiet));
  });
  it('still throws on slug collisions and reserved routes, and warns on grandfathered stories once per inventory', () => {
    const mode = modes[0]!;
    const base = { pages: [], journeys: [], navigation: undefined };
    expect(() => buildSiteInventory({ ...base, trips: [{ ...trips[0]!, id: 'de/karte' }] }, mode)).toThrow('Conflicting public routes');
    expect(() => buildSiteInventory({ ...base, trips: [], pages: [page('contact', 'de', 'posts')] }, mode)).toThrow('app:posts');
    expect(() => buildSiteInventory({ ...base, trips: [tripFixture('x', 'de'), { ...tripFixture('y', 'de'), id: 'de/x' }] }, mode)).toThrow('Conflicting public routes at /x/');
    const warn = vi.fn();
    const { routes } = buildSiteInventory({ ...base, trips: [{ ...trips[0]!, id: 'de/posts' }] }, mode, warn);
    expect(routes.map(({ path }) => path)).toContain('/posts/');
    expect(warn.mock.calls).toEqual([['Conflicting public routes at /posts/: story:pair:de and app:posts']]);
  });
  it('hands each basic page the alternates of the same inventory, and every route the one shared layout', () => {
    for (const mode of modes) {
      const inventory = buildSiteInventory(snapshot(mode), mode, quiet);
      const props = dispatchProps(inventory);
      expect(props.map(({ route }) => route)).toEqual(inventory.routes);
      for (const { route, layout, alternates } of props) {
        expect(layout).toBe(inventory.layout);
        if (route.kind === 'page') expect(alternates).toEqual(pageAlternates(inventory.routes, route.page.data.key));
        else expect(alternates).toBeUndefined();
      }
      const contact = props.find(({ route }) => route.kind === 'page' && route.page.data.key === 'contact');
      expect(contact?.alternates).toEqual(mode.locales.length === 2 ? { de: `${homePath('de', mode)}kontakt/`, en: `${homePath('en', mode)}contact/` } : undefined);
      // Untranslated privacy page: a route without a counterpart.
      const privacy = props.find(({ route }) => route.kind === 'page' && route.page.data.key === 'privacy');
      expect(privacy?.alternates).toBeUndefined();
    }
  });
});

describe('site inventory: navigation', () => {
  it.each(modes)('marks exactly the links the per-page resolver marked, on every page of $primary/$locales', (mode) => {
    const input = snapshot(mode);
    const inventory = buildSiteInventory(input, mode, quiet);
    const routes = publicRoutes(input.trips, mode, input, quiet);
    const pathnames = [...routes.map(({ path }) => path), '/404.html', '/not-a-page/'];
    expect(routes.length).toBeGreaterThanOrEqual(10);
    for (const locale of ['de', 'en'] as const) {
      for (const pathname of pathnames) {
        expect(markCurrentNavigation(inventory.layout.navigation[locale], pathname), `${locale} ${pathname}`)
          .toEqual(legacyResolveNavigation(input.navigation, routes, mode, locale, pathname, quiet));
      }
    }
  });
  it.each(modes)('never marks a manual path current, but marks the stories builtin on home, in $primary/$locales', (mode) => {
    const { layout } = buildSiteInventory(snapshot(mode), mode, quiet);
    for (const locale of mode.locales) {
      const storyPage = markCurrentNavigation(layout.navigation[locale], story('a', locale, mode));
      const manual = storyPage.footer.find(({ label }) => label === 'Story a')!;
      expect(manual.href).toBe(story('a', locale, mode));
      expect(manual.current).toBe(false);
      expect([...storyPage.header, ...storyPage.footer, ...storyPage.legal].some(({ current }) => current)).toBe(false);
      const home = markCurrentNavigation(layout.navigation[locale], homePath(locale, mode));
      expect(home.header[0]).toEqual({ href: `${homePath(locale, mode)}#stories`, label: useTranslations(locale)('nav.stories'), external: false, current: true });
      expect(home.header[1]).toEqual({ href: homePath(locale, mode), label: 'Start', external: false, current: true });
      expect(home.footer.map(({ label }) => label)).not.toContain('Missing');
    }
  });
  it.each(modes)('reproduces seeded header/footer links for $primary/$locales', (mode) => {
    // Ported from resolve-navigation.test.ts.
    const { layout } = buildSiteInventory({ trips: [], pages: [], journeys: [], navigation: undefined }, mode);
    for (const locale of mode.locales) {
      const nav = markCurrentNavigation(layout.navigation[locale], aboutPath(locale, mode));
      expect(nav.header.map((link) => link.href)).toEqual([homePath(locale, mode) + '#stories', mapPath(locale, mode), aboutPath(locale, mode)]);
      expect(nav.footer.map((link) => link.href)).toEqual([aboutPath(locale, mode)]);
      expect(nav.legal).toEqual([]);
      expect(nav.header.map((link) => link.current)).toEqual([false, false, true]);
    }
    expect(buildSiteInventory({ trips: [], pages: [], journeys: [], navigation: DEFAULT_NAVIGATION }, mode).layout)
      .toEqual(layout);
  });
  it.each(modes)('gives a locale that is not enabled empty slots, without warnings, in $primary/$locales', (mode) => {
    const warn = vi.fn();
    const { layout } = buildSiteInventory(snapshot(mode), mode, warn);
    for (const locale of ['de', 'en'] as const) {
      if (mode.locales.includes(locale)) expect(layout.navigation[locale].header.length).toBeGreaterThan(0);
      else expect(layout.navigation[locale]).toEqual({ header: [], footer: [], legal: [] });
    }
    // One relative-target warning per enabled locale for the whole inventory, not per page.
    expect(warn.mock.calls).toEqual((['de', 'en'] as const).filter((locale) => mode.locales.includes(locale))
      .map((locale) => [`Navigation footer/${locale}: relative target is not emitted`]));
  });
  it('uses emitted locale resources, never pair status or an unbuilt page', () => {
    // Ported from resolve-navigation.test.ts.
    const mode = modes[0]!;
    const config = { ...empty, header: [{ kind: 'page', target: 'contact' }, { kind: 'page', target: 'privacy' }],
      footer: [{ kind: 'external', href: { de: 'https://example.com/' }, label: { de: '<script>plain text</script>' } }] };
    const { layout } = buildSiteInventory({ trips: [], pages: [page('contact', 'de', 'kontakt')], journeys: [], navigation: config }, mode);
    const de = markCurrentNavigation(layout.navigation.de, '/kontakt/');
    expect(de.header).toEqual([{ href: '/kontakt/', label: 'Kontakt', external: false, current: true }]);
    expect(de.footer).toEqual([{ href: 'https://example.com/', label: '<script>plain text</script>', external: true, current: false }]);
    expect(markCurrentNavigation(layout.navigation.en, '/en/')).toEqual({ header: [], footer: [], legal: [] });
  });
  it('drops absent manual paths with one warning, retaining real paths with query/fragment', () => {
    // Ported from resolve-navigation.test.ts.
    const mode = modes[0]!;
    const warn = vi.fn();
    const config = { ...empty, legal: ['/missing/?a=1#x', '/uber-mich?x=1#content', '/rss.xml'].map((href) => ({ kind: 'path', href: { de: href }, label: { de: 'Read' } })) };
    const { layout } = buildSiteInventory({ trips: [], pages: [], journeys: [], navigation: config }, mode, warn);
    expect(markCurrentNavigation(layout.navigation.de, '/uber-mich/').legal).toEqual([
      { href: '/uber-mich?x=1#content', label: 'Read', external: false, current: false },
      { href: '/rss.xml', label: 'Read', external: false, current: false },
    ]);
    expect(warn).toHaveBeenCalledOnce();
  });
  it('refuses invalid navigation once, before any page renders', () => {
    const input = { trips: [], pages: [], journeys: [], navigation: { ...empty, header: [{ kind: 'external', href: { de: 'javascript:alert(1)' }, label: { de: 'Link' } }] } };
    for (const mode of modes) expect(() => buildSiteInventory(input, mode)).toThrow();
  });
});

describe('consecutive snapshots', () => {
  it.each(modes)('never leak content or navigation into each other in $primary/$locales', (mode) => {
    const first: SiteSnapshot = { trips: both('first'), pages: [page('contact', 'de', 'kontakt'), page('contact', 'en', 'contact')], journeys: [],
      navigation: { ...empty, header: [{ kind: 'page', target: 'contact', label: { de: 'Erste', en: 'First' } }] } };
    const second: SiteSnapshot = { trips: both('second'), pages: [], journeys: [],
      navigation: { ...empty, header: [{ kind: 'builtin', target: 'map', label: { de: 'Zweite', en: 'Second' } }] } };
    const a = buildSiteInventory(first, mode, quiet);
    const before = structuredClone(a);
    const b = buildSiteInventory(second, mode, quiet);
    expect(a).toEqual(before);
    const paths = (routes: PublicRoute[]) => routes.map(({ path }) => path);
    for (const locale of mode.locales) {
      expect(paths(a.routes)).toContain(story('first', locale, mode));
      expect(paths(a.routes)).not.toContain(story('second', locale, mode));
      expect(paths(b.routes)).toContain(story('second', locale, mode));
      expect(paths(b.routes)).not.toContain(story('first', locale, mode));
      expect(a.layout.navigation[locale].header.map(({ label }) => label)).toEqual([locale === 'de' ? 'Erste' : 'First']);
      expect(b.layout.navigation[locale].header).toEqual([{ href: mapPath(locale, mode), label: locale === 'de' ? 'Zweite' : 'Second', external: false, mayBeCurrent: true }]);
    }
    expect(b.layout).not.toBe(a.layout);
    for (const props of dispatchProps(b)) expect(props.layout).toBe(b.layout);
  });
});
