import { Window } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import StoryPage from './pages/StoryPage.astro';
import { identity, identitySiteName } from '../lib/build-identity';
import { parseIdentitySnapshot } from '../lib/site-identity';
import { pathOf, type Trip } from '../lib/trips';
import { buildSiteInventory } from '../lib/site-inventory';
import { siteLanguage } from '../lib/site-language';
import { GET as feed } from '../pages/[...locale]/rss.xml';

const content = vi.hoisted(() => ({ trips: [] as Trip[] }));
vi.mock('astro:content', () => ({
  getCollection: async (name: string) => name === 'trips' ? content.trips : [],
  getEntry: async () => undefined,
  render: async () => ({ headings: [] }),
}));
const windows: Window[] = [];
function documentOf(text: string, xml = false) {
  const window = new Window(); windows.push(window);
  return new window.DOMParser().parseFromString(text, xml ? 'application/xml' : 'text/html');
}
afterEach(async () => {
  Object.assign(identity, parseIdentitySnapshot(undefined));
  vi.unstubAllEnvs();
  content.trips = [];
  await Promise.all(windows.splice(0).map((window) => window.happyDOM.close()));
});

const origin = 'https://simonswanderlust.com';
const HOSTILE = `<img src=x onerror=alert(1)> & "Q" 'q' </title><script>alert(2)</script> Åland`;

type Locale = 'de' | 'en';
function story(locale: Locale, slug: string, key: string, title: string, day: string, seoTitle?: string): Trip {
  return {
    id: `${locale}/${slug}`, collection: 'trips', rendered: { html: '<p>A published story.</p>' },
    data: {
      title, date: new Date(day), translationKey: key, country: 'Country', countryCode: 'DE', region: 'europe',
      excerpt: `Excerpt of ${title}`, coordinates: { lat: 1, lng: 2 },
      heroImage: { src: 'https://images.example/photo', width: 1600, height: 900, alt: 'Landscape' },
      ...(seoTitle === undefined ? {} : { seoTitle }),
    },
  } as Trip;
}

/** The German and English target stories, each with a newer neighbour in its own language (card/pagination input). */
function fixture(seo: { de?: string; en?: string }) {
  return [
    story('de', 'ziel', 'target', 'Ziel & Titel', '2024-01-01', seo.de),
    story('en', 'target', 'target', 'Target & Title', '2024-01-01', seo.en),
    story('de', 'nachbar', 'neighbour', 'Nachbarreise', '2024-02-01', 'NACHBAR-SUCHTITEL'),
    story('en', 'neighbour', 'neighbour', 'Neighbour trip', '2024-02-01', 'NEIGHBOUR-SEARCH-TITLE'),
  ];
}

async function render(trips: Trip[], target: Trip) {
  vi.stubEnv('SITE_LANGUAGE_JSON', JSON.stringify({ primary: 'de', locales: ['de', 'en'] }));
  Object.assign(identity, parseIdentitySnapshot(undefined), { canonicalOrigin: origin, locales: ['de', 'en'] });
  content.trips = trips;
  const container = await AstroContainer.create({ astroConfig: { site: origin } });
  const { layout } = buildSiteInventory({ trips, pages: [], journeys: [], navigation: undefined }, siteLanguage());
  const html = await container.renderToString(StoryPage, {
    props: { trip: target, layout }, request: new Request(`https://request-host.example${pathOf(target)}`),
  });
  return { html, document: documentOf(html) };
}

/** Everything the title override may not touch is compared with its <title> element blanked. */
const titleElement = /<title>[\s\S]*?<\/title>/;

describe.each(['de', 'en'] as const)('story <title> override in %s', (locale) => {
  const other: Locale = locale === 'de' ? 'en' : 'de';
  const pick = (trips: Trip[], l: Locale) => trips.find((t) => t.id.startsWith(`${l}/`) && t.data.translationKey === 'target')!;
  const suffix = ` – ${identitySiteName(locale)}`;

  it('keeps the default title and site-name suffix when unset', async () => {
    const trips = fixture({ [other]: 'ONLY THE OTHER LOCALE' });
    const { document, html } = await render(trips, pick(trips, locale));
    expect(document.querySelector('title')?.textContent).toBe(pick(trips, locale).data.title + suffix);
    expect(html).not.toContain('ONLY THE OTHER LOCALE');
  });

  it('is byte-identical to a story with no seoTitle key outside of <title> and uses the override verbatim without suffix', async () => {
    const unset = fixture({});
    const set = fixture({ [locale]: 'Exact Search Title' });
    const base = await render(unset, pick(unset, locale));
    const overridden = await render(set, pick(set, locale));
    expect(overridden.document.querySelector('title')?.textContent).toBe('Exact Search Title');
    expect(overridden.html).toContain('<title>Exact Search Title</title>');
    expect(overridden.html.replace(titleElement, '')).toBe(base.html.replace(titleElement, ''));
    expect(overridden.document.querySelectorAll('title')).toHaveLength(1);
  });

  it('escapes hostile text and never emits markup from it', async () => {
    const trips = fixture({ [locale]: HOSTILE });
    const { html, document } = await render(trips, pick(trips, locale));
    expect(document.querySelector('title')?.textContent).toBe(HOSTILE);
    const rawTitle = /<title>([\s\S]*?)<\/title>/.exec(html)![1]!;
    expect(rawTitle).not.toMatch(/[<>]/);
    expect(rawTitle).toContain('&lt;img');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<script>alert(2)');
    expect(document.querySelector('img[src="x"]')).toBeNull();
  });

  it('leaves heading, social, structured, link, card and feed inputs on the existing story data', async () => {
    const trips = fixture({ [locale]: 'Override Only' });
    const target = pick(trips, locale);
    const { html, document } = await render(trips, target);
    const path = pathOf(target);
    expect(document.querySelector('h1')?.textContent).toContain(target.data.title);
    expect(document.querySelector('h1')?.textContent).not.toContain('Override Only');
    expect(document.querySelector('meta[property="og:title"]')?.getAttribute('content')).toBe(target.data.title);
    expect(document.querySelector('meta[property="og:description"]')?.getAttribute('content')).toBe(target.data.excerpt);
    const structured = JSON.parse(document.querySelector('script[type="application/ld+json"]')!.textContent!);
    expect(structured.headline).toBe(target.data.title);
    expect(structured.mainEntityOfPage).toBe(origin + path);
    expect(document.querySelector('link[rel="canonical"]')?.getAttribute('href')).toBe(origin + path);
    const siblings = pick(trips, other);
    const hreflang = Object.fromEntries([...document.querySelectorAll('link[hreflang]')].map((l) => [l.getAttribute('hreflang'), l.getAttribute('href')]));
    expect(hreflang[locale]).toBe(origin + path);
    expect(hreflang[other]).toBe(origin + pathOf(siblings));
    expect(hreflang['x-default']).toBe(origin + pathOf(pick(trips, 'de')));
    // Neighbour story's own override never reaches this page; its card/navigation text is its H1 title.
    expect(html).not.toMatch(/NACHBAR-SUCHTITEL|NEIGHBOUR-SEARCH-TITLE/);
    expect(html).toContain(locale === 'de' ? 'Nachbarreise' : 'Neighbour trip');
    // The feed lists story titles, never the search title.
    const xml = documentOf(await (await feed({ site: new URL(origin), currentLocale: locale })).text(), true);
    const feedText = xml.documentElement.textContent;
    expect(feedText).toContain(target.data.title);
    expect(feedText).not.toContain('Override Only');
    expect(feedText).not.toMatch(/NACHBAR-SUCHTITEL|NEIGHBOUR-SEARCH-TITLE/);
  });

  it('applies the override per language: one locale set, the other still default', async () => {
    const trips = fixture({ [locale]: 'Only This Language' });
    const mine = await render(trips, pick(trips, locale));
    const theirs = await render(trips, pick(trips, other));
    expect(mine.document.querySelector('title')?.textContent).toBe('Only This Language');
    expect(theirs.document.querySelector('title')?.textContent).toBe(pick(trips, other).data.title + ` – ${identitySiteName(other)}`);
  });
});
