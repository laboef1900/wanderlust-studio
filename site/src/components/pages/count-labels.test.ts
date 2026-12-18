import { Window } from 'happy-dom';
import { describe, expect, it, vi } from 'vitest';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { ui, type Locale } from '../../i18n/ui';
import type { Trip } from '../../lib/trips';
import { siteLanguage } from '../../lib/site-language';
import { buildSiteInventory } from '../../lib/site-inventory';
import RegionPage from './RegionPage.astro';
import MapPage from './MapPage.astro';
import AboutPage from './AboutPage.astro';
// The layout data the dispatcher prepares from the same mocked snapshot.
const layout = () => buildSiteInventory({ trips: content.trips, pages: [], journeys: [], navigation: undefined }, siteLanguage()).layout;

const content = vi.hoisted(() => ({ trips: [] as Trip[] }));
vi.mock('astro:content', () => ({
  // Only trips exist here; the pages, navigation and journeys collections are empty.
  getCollection: async (name: string) => name === 'trips' ? content.trips : [],
  getEntry: async () => undefined,
  render: vi.fn(),
}));

function seed(locale: Locale, count: number) {
  content.trips = Array.from({ length: count }, (_, index): Trip => ({
    id: `${locale}/trip-${index}`,
    collection: 'trips',
    data: {
      title: `Story ${index}`, date: new Date('2026-01-01'),
      country: 'Japan', countryCode: 'JP', region: 'asia', translationKey: `trip-${index}`,
      excerpt: 'A journey.', coordinates: { lat: 35, lng: 139 },
      heroImage: { src: 'https://images.example/trip', width: 1280, height: 800, alt: 'Landscape' },
    },
  }));
}

const cases = [
  ['de', 0, '0 REISEN'],
  ['de', 1, '1 REISE'],
  ['de', 2, '2 REISEN'],
  ['en', 0, '0 TRIPS'],
  ['en', 1, '1 TRIP'],
  ['en', 2, '2 TRIPS'],
] as const;

describe('rendered public count labels', () => {
  it.each(cases)('renders region and map counts in %s for %d', async (locale, count, trips) => {
    seed(locale, count);
    const renderer = await AstroContainer.create();
    const window = new Window();
    try {
      const region = window.document.createElement('div');
      region.innerHTML = await renderer.renderToString(RegionPage, { props: { locale, region: 'asia', layout: layout() } });
      expect(region.querySelector('main section p')?.textContent?.trim()).toBe(trips);

      const map = window.document.createElement('div');
      map.innerHTML = await renderer.renderToString(MapPage, { props: { locale, layout: layout() } });
      // #280: an empty map shows its empty state instead of a fabricated "0 trips" line.
      if (count === 0) expect(map.querySelector('main h2')?.textContent?.trim()).toBe(ui[locale]['map.emptyTitle']);
      else expect(map.querySelector('main section p')?.textContent?.trim().startsWith(`${trips} · `)).toBe(true);
    } finally {
      await window.happyDOM.close();
    }
  });

  it.each([
    ['de', ['REISE', 'LAND', 'KONTINENT']],
    ['en', ['TRIP', 'COUNTRY', 'CONTINENT']],
  ] as const)('renders singular About statistics in %s', async (locale, labels) => {
    seed(locale, 1);
    const renderer = await AstroContainer.create();
    const window = new Window();
    try {
      const root = window.document.createElement('div');
      root.innerHTML = await renderer.renderToString(AboutPage, { props: { locale, layout: layout() } });
      const rows = [...root.querySelectorAll('main div.flex.justify-between')];
      expect(rows.map((row) => [...row.querySelectorAll('span')].map((span) => span.textContent)))
        .toEqual(labels.map((label) => [label, '1']));
    } finally {
      await window.happyDOM.close();
    }
  });
});
