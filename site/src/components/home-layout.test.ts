import { Window } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import HomePage from './pages/HomePage.astro';
import { pathOf, type Trip } from '../lib/trips';
import { ui } from '../i18n/ui';
import { siteLanguage } from '../lib/site-language';
import { buildSiteInventory } from '../lib/site-inventory';

const content = vi.hoisted(() => ({ trips: [] as Trip[], bio: '' }));
vi.mock('astro:content', () => ({
  getCollection: async (name: string) => (name === 'trips' ? content.trips : []),
  getEntry: async (collection: string) => collection === 'pages' && content.bio
    ? { body: content.bio, rendered: { html: `<p>${content.bio}</p><p>Second paragraph</p>` } }
    : undefined,
  render: async () => ({ headings: [] }),
}));

const windows: Window[] = [];
function documentOf(html: string) {
  const window = new Window();
  windows.push(window);
  return new window.DOMParser().parseFromString(html, 'text/html');
}

function makeTrip(slug: string, title: string, coords: { lat: number; lng: number }): Trip {
  return {
    id: `en/${slug}`,
    collection: 'trips',
    rendered: { html: '<p>Body</p>' },
    data: {
      title,
      date: new Date('2025-05-01'),
      translationKey: slug,
      region: 'europe',
      country: 'Romania',
      countryCode: 'RO',
      excerpt: 'Excerpt',
      coordinates: coords,
      heroImage: { src: 'https://example.com/photo', width: 1600, height: 900, alt: '' },
    },
  };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  content.trips = [];
  content.bio = '';
  await Promise.all(windows.splice(0).map((w) => w.happyDOM.close()));
});

describe('HomePage navigation and MapTeaser pins', () => {
  it('still introduces the author with the first paragraph of an edited About page', async () => {
    vi.stubEnv('SITE_LANGUAGE_JSON', JSON.stringify({ primary: 'en', locales: ['en'] }));
    content.trips = [makeTrip('rhodes', 'Rhodes', { lat: 36, lng: 28 })];
    content.bio = 'Phase 2 of my journey started in Rhodes.';
    const container = await AstroContainer.create();
    const layout = buildSiteInventory({ trips: content.trips, pages: [], journeys: [], navigation: undefined }, siteLanguage()).layout;
    const doc = documentOf(await container.renderToString(HomePage, { props: { locale: 'en', layout } }));
    expect(doc.querySelector('#stories')?.textContent).toContain(content.bio);
    expect(doc.querySelector('#stories')?.textContent).not.toContain('Second paragraph');
  });

  it('offers region navigation and links map pins with full accessible titles', async () => {
    vi.stubEnv('SITE_LANGUAGE_JSON', JSON.stringify({ primary: 'en', locales: ['en'] }));
    const tripA = makeTrip('bucharest', '4-day travel report: Bucharest', { lat: 44.4268, lng: 26.1025 });
    const tripB = makeTrip('rhodes', 'Rhodes', { lat: 36.4349, lng: 28.2176 });
    content.trips = [tripA, tripB];

    const container = await AstroContainer.create();
    const doc = documentOf(
      await container.renderToString(HomePage, {
        props: { locale: 'en', layout: buildSiteInventory({ trips: content.trips, pages: [], journeys: [], navigation: undefined }, siteLanguage()).layout },
        request: new Request('https://simonswanderlust.com/'),
      }),
    );

    const storiesSection = doc.getElementById('stories')!;
    expect(storiesSection.querySelector('h2')?.textContent).toBe(ui.en['home.allStories']);
    expect(storiesSection.querySelector(`nav[aria-label="${ui.en['regions.navLabel']}"]`)).not.toBeNull();

    const chartSvg = doc.querySelector(`svg[aria-label="${ui.en['home.mapTeaser.chartLabel']}"]`)!;
    expect(chartSvg).not.toBeNull();
    expect(chartSvg.getAttribute('role')).toBe('group');

    const pinLinks = [...chartSvg.querySelectorAll('a.chart-pin')];
    expect(pinLinks).toHaveLength(2);
    expect(pinLinks[0]?.getAttribute('href')).toBe(pathOf(tripA));
    expect(pinLinks[0]?.getAttribute('aria-label')).toBe(tripA.data.title);
    expect(pinLinks[0]?.querySelector('title')?.textContent).toBe(tripA.data.title);
    expect(pinLinks[1]?.getAttribute('href')).toBe(pathOf(tripB));

    // Pills paint after every pin so no later dot covers them; each repeats its
    // pin's link for the pointer only and stays out of the tab order and a11y tree.
    const pills = [...chartSvg.querySelectorAll('a.chart-pin-pill-link')];
    expect(pills).toHaveLength(2);
    const lastPin = pinLinks[1]!;
    for (const pill of pills) {
      expect(lastPin.compareDocumentPosition(pill) & 4 /* DOCUMENT_POSITION_FOLLOWING */).toBeTruthy();
      expect(pill.getAttribute('tabindex')).toBe('-1');
      expect(pill.getAttribute('aria-hidden')).toBe('true');
    }
    expect(pills[0]?.getAttribute('href')).toBe(pathOf(tripA));
    expect(pills[0]?.getAttribute('data-pin')).toBe(pinLinks[0]?.getAttribute('data-pin'));
    expect(pills[0]?.querySelector('text')?.textContent?.trim()).toBe('4-day travel…');
    expect(pills[1]?.getAttribute('href')).toBe(pathOf(tripB));
    expect(pills[1]?.getAttribute('data-pin')).toBe(pinLinks[1]?.getAttribute('data-pin'));
    expect(pills[1]?.querySelector('text')?.textContent?.trim()).toBe('Rhodes');
  });
});
