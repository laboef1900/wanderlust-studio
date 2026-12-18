import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { describe, expect, it, vi } from 'vitest';
import StoryPage from '../components/pages/StoryPage.astro';
import type { Trip } from './trips.js';
import { visitRenderedMedia } from './rendered-media.js';
import { siteLanguage } from './site-language.js';
import { buildSiteInventory } from './site-inventory.js';

function sources(html: string): string[] {
  const urls: string[] = [];
  visitRenderedMedia(html, new URL('https://images.example/en/story/'), (url) => urls.push(url.href));
  return urls;
}

describe('completed release HTML', () => {
  it('reads real browser attributes from layout, pictures, gallery links and social metadata', () => {
    expect(sources(`<!doctype html><html><head>
      <meta property="og:image" content="//cdn.example/social-640.webp?x=1&amp;y=2">
      <meta property="og:image:alt" content="/description-640.webp">
      <link rel="preload" as="image" imagesrcset="/preload-640.webp 640w">
      </head><body><picture>
        <source srcset="/hero-640.avif 640w,../title-800.jpeg 800w">
        <img alt="a > b" SRC="&#46;/portrait-123.webp#x" srcset="inline-200.jpeg, /page-640.avif 2x">
      </picture><a href="../../gallery-1980.webp">Full size</a></body></html>`)).toEqual([
      'https://cdn.example/social-640.webp?x=1&y=2', 'https://images.example/preload-640.webp',
      'https://images.example/hero-640.avif', 'https://images.example/en/title-800.jpeg',
      'https://images.example/en/story/portrait-123.webp#x', 'https://images.example/en/story/inline-200.jpeg',
      'https://images.example/page-640.avif', 'https://images.example/gallery-1980.webp',
    ]);
  });

  it('does not split candidate URLs at embedded commas or infer references from prose, scripts, comments or code', () => {
    expect(sources(`<p>/plain-640.jpeg</p><!-- <img src="/comment-800.webp"> -->
      <pre><code>&lt;img src="/sample-640.jpeg"&gt;</code></pre>
      <script>const s = '<img src="/script-640.webp">'</script>
      <img alt="/alt-640.webp" srcset="data:image/gif;base64,AAAA 1x, /real-640.webp?q=1,/fake-640.avif 2x">`))
      .toEqual(['data:image/gif;base64,AAAA', 'https://images.example/real-640.webp?q=1,/fake-640.avif']);
  });

  it('uses the document base and only the popup photo field from MapPage data', () => {
    expect(sources(`<base href="https://media.example/gallery/"><base href="/ignored/">
      <div id="map" data-geojson='{&quot;features&quot;:[{"properties":{"title":"/title-640.webp","photo":{"src":"journey-640.webp"}}}]}'></div>`))
      .toEqual(['https://media.example/gallery/journey-640.webp']);
  });

  it.each([' ', '<img src="truncated', '<div id="map" data-geojson="{}"></div>'])('rejects incomplete evidence %s', (html) => {
    expect(() => sources(html)).toThrow();
  });
});

const content = vi.hoisted(() => ({ trips: [] as Trip[] }));
vi.mock('astro:content', () => ({
  getCollection: async (name: string) => name === 'trips' ? content.trips : [],
  getEntry: async () => undefined,
  render: async () => ({ headings: [] }),
}));

it('finds the hero, title photo and inline image in a real rendered story layout', async () => {
  const trip: Trip = {
    id: 'de/reise', collection: 'trips', rendered: { html: '<p><img src="/inline-500.webp"></p>' },
    data: {
      title: 'Journey', date: new Date('2024-01-01'), translationKey: 'rendered-media',
      country: 'Country', countryCode: 'DE', region: 'europe', excerpt: 'Excerpt',
      coordinates: { lat: 1, lng: 2 },
      heroImage: { src: 'https://images.example/hero', width: 1600, height: 900, alt: 'Landscape' },
      titleImage: { src: 'https://images.example/title', width: 900, height: 1100, alt: 'Title' },
    },
  };
  content.trips = [trip];
  const container = await AstroContainer.create({ astroConfig: { site: 'https://blog.example' } });
  const html = await container.renderToString(StoryPage, {
    props: { trip, layout: buildSiteInventory({ trips: content.trips, pages: [], journeys: [], navigation: undefined }, siteLanguage()).layout },
    request: new Request('https://blog.example/reise/'),
  });
  expect(sources(html)).toEqual(expect.arrayContaining([
    'https://images.example/hero-1600.webp', 'https://images.example/title-900.webp', 'https://images.example/inline-500.webp',
  ]));
});
