import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { previewCsp, renderPagePreviewHtml, renderPreviewHtml } from '../src/preview.js';
import { SHIKI_CSS } from '../../site/src/lib/shiki-classes.js';
import type { PostPair } from '../src/posts.js';
import { BASIC_PAGE_BODY_SIZES, STORY_BODY_SIZES, STORY_OPENING_SIZES } from '../../site/src/lib/body-images.js';
import { editorDocument } from './editor-dom-harness.js';

/** The app's own image base — what server.ts passes as the gallery allow-list. */
const ORIGIN = 'https://img.example.com';

/** A complete draft pair; override pieces per test. */
function pair(overrides: Partial<PostPair> = {}): PostPair {
  return {
    translationKey: 'tk-1',
    status: 'draft',
    shared: {
      date: '2024-10-03',
      countryCode: 'RO',
      region: 'europe',
      coordinates: { lat: 44.4268, lng: 26.1025 },
    },
    de: {
      locale: 'de',
      slug: 'bukarest',
      title: 'Bukarest im Herbst',
      excerpt: 'Ein Wochenende in der Hauptstadt.',
      country: 'Rumänien',
      heroImage: { src: 'https://img.example.com/trips/bukarest/hero', width: 1600, height: 900, alt: 'Altstadt' },
      bodyMarkdown: '## Anreise\n\n**fett** und mehr.',
      images: {},
      keyFacts: { Währung: 'Leu', Sprache: 'Rumänisch' },
    },
    en: {
      locale: 'en',
      slug: 'bucharest',
      title: 'Bucharest in autumn',
      excerpt: 'A weekend in the capital.',
      country: 'Romania',
      heroImage: { src: '', width: 0, height: 0, alt: '' }, // the draft placeholder
      bodyMarkdown: 'Plain text.',
      images: {},
    },
    ...overrides,
  };
}

describe('renderPreviewHtml', () => {
  it.each(['de', 'en'] as const)('names decorative gallery links in script-free %s preview output', async (locale) => {
    const p = pair();
    const src = `${ORIGIN}/trips/bukarest/decorative`;
    p[locale].bodyMarkdown = ['column', 'breakout', 'slider'].map((mode) =>
      `\`\`\`gallery\n#layout: ${mode}\n${src}\n${src} | caption-override="Visible caption"\n\`\`\``).join('\n\n');
    p[locale].images = { [src]: { width: 1600, height: 1200, alt: 'Stale alt', caption: 'Stale caption' } };
    const html = await renderPreviewHtml(p, locale, ORIGIN, new Map([[src, { alt: '', caption: '' }]]));
    const name = locale === 'de' ? 'Foto 1 von 2 öffnen' : 'Open photo 1 of 2';
    expect(html.match(new RegExp(`aria-label="${name}"`, 'g'))).toHaveLength(3);
    expect(html.match(/aria-label="Visible caption"/g)).toHaveLength(3);
    expect(html.split(`href="${src}-1600.webp"`).length - 1).toBe(6);
    expect(html.match(/alt=""/g)?.length).toBeGreaterThanOrEqual(6);
    expect(html).not.toContain('Stale');
    expect(html).not.toContain('<script');
  });

  it('renders the independent title image with its own alt, format and framing, then falls back when removed', async () => {
    const p = pair();
    p.de.titleImage = { src: ORIGIN + '/trips/bukarest/title', width: 2400, height: 800,
      alt: 'Skyline <at dawn>', format: 'jpeg', focus: { x: 25, y: 70 } };
    const html = await renderPreviewHtml(p, 'de', ORIGIN);
    expect(html).toContain('/trips/bukarest/title-1280.jpeg');
    expect(html).toContain('alt="Skyline &lt;at dawn&gt;"');
    expect(html).toContain('object-position:25% 70%');
    expect(html).not.toContain('/trips/bukarest/hero-');
    delete p.de.titleImage;
    const fallback = await renderPreviewHtml(p, 'de', ORIGIN);
    expect(fallback).toContain('/trips/bukarest/hero-1280.webp');
    expect(fallback).not.toContain('/trips/bukarest/title-');
  });

  it('renders the markdown body like the site build (heading ids, bold)', async () => {
    const html = await renderPreviewHtml(pair(), 'de', ORIGIN);
    expect(html).toContain('<h2 id="anreise">Anreise</h2>');
    expect(html).toContain('<strong>fett</strong>');
  });

  it('upgrades known body images (extension-less base keys) to responsive <picture>', async () => {
    const p = pair();
    p.de.bodyMarkdown = '![Old town](https://img.example.com/trips/bukarest/old-town)';
    p.de.images = { 'https://img.example.com/trips/bukarest/old-town': { width: 1600, height: 1200 } };
    const html = await renderPreviewHtml(p, 'de', ORIGIN);
    expect(html).toContain('<figure');
    expect(html).toContain('type="image/avif"');
    expect(html).toContain('type="image/webp"');
    expect(html).toContain('https://img.example.com/trips/bukarest/old-town-1280.webp');
    expect(html).toContain('alt="Old town"');
  });

  it.each(['de', 'en'] as const)('renders inline %s hints matching StoryPage opening and remainder columns', async (locale) => {
    const p = pair();
    const src = `${ORIGIN}/trips/bukarest/preview-body`;
    p[locale].bodyMarkdown = `![First](${src})\n\n## Next\n\nText ![Second](${src}) after.`;
    p[locale].images = { [src]: { width: 3000, height: 2000 } };
    const html = await renderPreviewHtml(p, locale, ORIGIN);
    const { document } = editorDocument(html);
    expect(document.querySelector('.story-reading')?.getAttribute('data-story-layout')).toBe('journal');
    const openingPics = document.querySelector('.story-opening')!.querySelectorAll('picture[data-body-image]');
    const restPics = document.querySelector('.story-rest')!.querySelectorAll('picture[data-body-image]');
    expect(openingPics).toHaveLength(1);
    expect(restPics).toHaveLength(1);
    for (const source of openingPics[0]!.querySelectorAll('source')) {
      expect(source.getAttribute('sizes')).toBe(STORY_OPENING_SIZES);
    }
    for (const source of restPics[0]!.querySelectorAll('source')) {
      expect(source.getAttribute('sizes')).toBe(STORY_BODY_SIZES);
    }
    expect(html).not.toContain('<script');
  });

  it('selects essay layout for two or more galleries and uses STORY_BODY_SIZES', async () => {
    const p = pair();
    const a = `${ORIGIN}/trips/bukarest/a`;
    const b = `${ORIGIN}/trips/bukarest/b`;
    p.de.bodyMarkdown = `Intro.\n\n\`\`\`gallery\n${a}\n\`\`\`\n\n![Inline](${a})\n\n\`\`\`gallery\n${b}\n\`\`\``;
    p.de.images = {
      [a]: { width: 1600, height: 1200, alt: 'A' },
      [b]: { width: 1600, height: 1200, alt: 'B' },
    };
    const html = await renderPreviewHtml(p, 'de', ORIGIN);
    const { document } = editorDocument(html);
    expect(document.querySelector('.story-reading')?.getAttribute('data-story-layout')).toBe('essay');
    expect(document.querySelector('.story-spread')).toBeNull();
    expect(document.querySelector('.story-rest')).toBeNull();
    const pictures = document.querySelectorAll('picture[data-body-image]');
    expect(pictures).toHaveLength(1);
    const sources = pictures[0]!.querySelectorAll('source');
    expect(sources.length).toBeGreaterThan(0);
    for (const source of sources) expect(source.getAttribute('sizes')).toBe(STORY_BODY_SIZES);
  });

  it('selects itinerary layout for two or more visible stops, skipping via points, and keeps route GPX-only', async () => {
    const p = pair();
    p.shared.stops = [
      { name: 'Budapest', lat: 47.4979, lng: 19.0402 },
      { name: 'Border pass', lat: 46.18, lng: 21.31, via: true },
      { name: 'Bukarest', lat: 44.4268, lng: 26.1025 },
    ];
    p.shared.route = 'Nachtzug durch Transsilvanien';
    const withoutGpx = await renderPreviewHtml(p, 'de', ORIGIN);
    const { document } = editorDocument(withoutGpx);
    expect(document.querySelector('.story-reading')?.getAttribute('data-story-layout')).toBe('itinerary');
    expect(document.querySelector('.story-spread')).toBeNull();
    const expanded = document.querySelector('.story-itinerary-map')!.querySelector('details');
    expect(expanded?.hasAttribute('open')).toBe(true);
    const stopTexts = [...document.querySelector('.story-stops__list--expanded')!.querySelectorAll('li')].map((li) => li.textContent);
    expect(stopTexts).toEqual(['Budapest', 'Bukarest']);
    expect(withoutGpx).not.toContain('Nachtzug durch Transsilvanien');

    const withGpx = await renderPreviewHtml(p, 'de', ORIGIN, undefined, { hasGpxTrack: true });
    expect(withGpx).toContain('Nachtzug durch Transsilvanien');
  });

  it('tolerates null, non-object, and blank-named entries in untyped draft stops without crashing or switching layout', async () => {
    const p = pair();
    p.shared.stops = [
      null as unknown as { name: string; lat: number; lng: number },
      { name: '   ', lat: 0, lng: 0 },
      { name: '', lat: 0, lng: 0 },
      42 as unknown as { name: string; lat: number; lng: number },
    ];
    const html = await renderPreviewHtml(p, 'de', ORIGIN);
    const { document } = editorDocument(html);
    expect(document.querySelector('.story-reading')?.getAttribute('data-story-layout')).toBe('journal');
    expect(document.querySelector('.story-itinerary-map')).toBeNull();
  });

  it('keeps an empty-rail journal draft in one continuous column without splitting into a 66rem remainder', async () => {
    const p = pair();
    const src = `${ORIGIN}/trips/bukarest/solo`;
    p.en.keyFacts = {};
    p.shared.coordinates = { lat: 0, lng: 0, generated: { v: 1, details: ['date', 'countryCode', 'region', 'coordinates'] } };
    p.en.bodyMarkdown = `### Part 1\n\n![Photo](${src})\n\n### Part 2\n\nSecond section.`;
    p.en.images = { [src]: { width: 1600, height: 1200 } };
    const html = await renderPreviewHtml(p, 'en', ORIGIN);
    const { document } = editorDocument(html);
    expect(document.querySelector('.story-spread')).toBeNull();
    expect(document.querySelector('.story-rest')).toBeNull();
    expect(document.querySelector('.story-column')).not.toBeNull();
    expect(html).toContain('Second section.');
    for (const source of document.querySelector('picture[data-body-image]')!.querySelectorAll('source')) {
      expect(source.getAttribute('sizes')).toBe(BASIC_PAGE_BODY_SIZES);
    }
  });

  it('hides date and stamp when date or region is outstanding or date is an invalid calendar rollover', async () => {
    const rollover = pair();
    rollover.shared.date = '2024-02-31';
    const rolloverHtml = await renderPreviewHtml(rollover, 'de', ORIGIN);
    expect(rolloverHtml).not.toContain('class="story-hero__stamp"');
    expect(rolloverHtml).not.toContain('MÄR 2024');

    const outstandingDate = pair();
    outstandingDate.shared.coordinates = { lat: 44.4268, lng: 26.1025, generated: { v: 1, details: ['date'] } };
    const dateHtml = await renderPreviewHtml(outstandingDate, 'de', ORIGIN);
    expect(dateHtml).not.toContain('OKT 2024');
    expect(dateHtml).not.toContain('class="story-hero__stamp"');

    const outstandingRegion = pair();
    outstandingRegion.shared.coordinates = { lat: 44.4268, lng: 26.1025, generated: { v: 1, details: ['region'] } };
    expect(await renderPreviewHtml(outstandingRegion, 'de', ORIGIN)).not.toContain('class="story-hero__stamp"');
  });

  it('tolerates non-string hero.src, non-object keyFacts, and empty draft titles', async () => {
    const p = pair();
    p.de.title = '   ';
    p.de.heroImage = { src: 123 as unknown as string, width: 1600, height: 900, alt: 'x' };
    p.de.keyFacts = ['not', 'a', 'record'] as unknown as Record<string, string>;
    const html = await renderPreviewHtml(p, 'de', ORIGIN);
    expect(html).toContain('(untitled)');
    expect(html).not.toContain('class="hero"');
    expect(html).not.toContain('class="keyfacts"');
  });

  it('renders the arrival stamp matching region shape and hides it when countryCode is outstanding', async () => {
    const europeHtml = await renderPreviewHtml(pair(), 'de', ORIGIN);
    expect(europeHtml).toContain('class="story-hero__stamp"');
    expect(europeHtml).toContain('viewBox="0 0 124 72"'); // rect for europe
    expect(europeHtml).toContain('03 10 2024');
    expect(europeHtml).toContain('RUMÄNIEN');

    const asia = pair();
    asia.shared.region = 'asia';
    asia.shared.countryCode = 'JP';
    asia.de.country = 'Japan';
    const asiaHtml = await renderPreviewHtml(asia, 'de', ORIGIN);
    expect(asiaHtml).toContain('viewBox="0 0 100 100"'); // circle outside europe
    expect(asiaHtml).toContain('★ EINREISE ★');

    const draftCountry = pair();
    draftCountry.shared.countryCode = 'XX';
    expect(await renderPreviewHtml(draftCountry, 'de', ORIGIN)).not.toContain('class="story-hero__stamp"');
  });

  it('renders table of contents when there are multiple h2 headings and omits excerpt lede', async () => {
    const p = pair();
    p.de.bodyMarkdown = 'Intro.\n\n## Anreise\n\nText.\n\n## Altstadt\n\nMehr Text.';
    const html = await renderPreviewHtml(p, 'de', ORIGIN);
    const { document } = editorDocument(html);
    const toc = document.querySelector('#story-contents');
    expect(toc).not.toBeNull();
    const links = [...toc!.querySelectorAll('a')].map((a) => ({ href: a.getAttribute('href'), text: a.textContent }));
    expect(links).toEqual([
      { href: '#anreise', text: 'Anreise' },
      { href: '#altstadt', text: 'Altstadt' },
    ]);
    // StoryPage does not render excerpt as a visible body lede.
    expect(document.querySelector('.lede')).toBeNull();
    expect(html).not.toContain(p.de.excerpt);
  });

  it('omits table of contents when there is at most one h2 heading', async () => {
    const html = await renderPreviewHtml(pair(), 'de', ORIGIN);
    expect(html).not.toContain('id="story-contents"');
  });

  it('renders the companion language link only when otherLocaleAvailable is set', async () => {
    const withoutLink = await renderPreviewHtml(pair(), 'de', ORIGIN);
    expect(withoutLink).not.toContain('?locale=en');
    const withLink = await renderPreviewHtml(pair(), 'de', ORIGIN, undefined, { otherLocaleAvailable: true });
    expect(withLink).toContain('href="?locale=en"');
    expect(withLink).toContain('Read this story in English');
  });

  it('suppresses hero alt when it duplicates the title, while preserving titleImage alt', async () => {
    const p = pair();
    p.de.heroImage.alt = 'bukarest im herbst';
    const html = await renderPreviewHtml(p, 'de', ORIGIN);
    expect(html).toContain('alt=""');
    p.de.titleImage = { src: `${ORIGIN}/trips/bukarest/title`, width: 2000, height: 800, alt: 'Bukarest im Herbst' };
    const withTitleImg = await renderPreviewHtml(p, 'de', ORIGIN);
    expect(withTitleImg).toContain('alt="Bukarest im Herbst"');
  });

  it('renders page previews with BasicPage sizing, XSS sanitization, and dark-mode color-scheme meta', async () => {
    const src = `${ORIGIN}/pages/about/photo`;
    const html = await renderPagePreviewHtml({
      key: 'contact',
      status: 'draft',
      updatedAt: null,
      de: {
        locale: 'de',
        slug: 'kontakt',
        title: '<script>x</script>Kontakt',
        bodyMarkdown: `![Desk](${src})\n\n<script>alert(1)</script>`,
        images: { [src]: { width: 1600, height: 1200 } },
      },
      en: { locale: 'en', slug: 'contact', title: 'Contact', bodyMarkdown: 'Hello.', images: {} },
    }, 'de', ORIGIN);
    const { document } = editorDocument(html);
    expect(html).toContain('<meta name="color-scheme" content="light dark">');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;x&lt;/script&gt;Kontakt');
    const pics = document.querySelectorAll('picture[data-body-image]');
    expect(pics).toHaveLength(1);
    for (const source of pics[0]!.querySelectorAll('source')) {
      expect(source.getAttribute('sizes')).toBe(BASIC_PAGE_BODY_SIZES);
    }
  });

  it('renders JPEG-only body references without requesting nonexistent modern variants', async () => {
    const p = pair();
    const src = 'https://img.example.com/trips/bukarest/jpeg';
    p.de.bodyMarkdown = `![JPEG](${src})`;
    p.de.images = { [src]: { width: 1600, height: 1200, format: 'jpeg' } };
    const html = await renderPreviewHtml(p, 'de', ORIGIN);
    expect(html).toContain('type="image/jpeg"');
    expect(html).toContain(`${src}-1280.jpeg`);
    expect(html).not.toContain(`${src}-640.avif`);
    expect(html).not.toContain(`${src}-640.webp`);
  });

  // 2026-10-19 gallery-library-metadata spec: the preview resolves the same
  // library overlay the site build does and hands it to the same renderer.
  it('shows library gallery alt/caption (blank included), keeps a missing row\'s copy, and leaves hero/inline alt alone', async () => {
    const p = pair();
    const lib = `${ORIGIN}/trips/bukarest/lib`;
    const blank = `${ORIGIN}/trips/bukarest/blank`;
    const legacy = `${ORIGIN}/trips/bukarest/legacy`;
    const inline = `${ORIGIN}/trips/bukarest/inline`;
    p.de.bodyMarkdown = '```gallery\n' + [lib, blank, legacy].join('\n') + '\n```\n\n' + `![Inline alt](${inline})`;
    p.de.images = {
      [lib]: { width: 1600, height: 1200, alt: 'Alt kopiert', caption: 'Kopie' },
      [blank]: { width: 1600, height: 1200, alt: 'Veraltet', caption: 'Veraltete Unterschrift' },
      [legacy]: { width: 1600, height: 1200, alt: 'WordPress-Alt', caption: 'WordPress-Text' },
      [inline]: { width: 1600, height: 1200 },
    };
    const metadata = new Map([
      [lib, { alt: 'Neu aus der Bibliothek', caption: 'Neue Unterschrift' }],
      [blank, { alt: '', caption: '' }],
      [p.de.heroImage.src, { alt: 'must not reach the hero', caption: '' }],
      [inline, { alt: 'must not reach inline', caption: '' }],
    ]);
    const html = await renderPreviewHtml(p, 'de', ORIGIN, metadata);
    expect(html).toContain('alt="Neu aus der Bibliothek"');
    expect(html).toContain('Neue Unterschrift');
    expect(html).not.toContain('Alt kopiert');
    expect(html).not.toContain('Veraltet');
    expect(html).toContain('alt="WordPress-Alt"');
    expect(html).toContain('WordPress-Text');
    expect(html).toContain('alt="Inline alt"');
    expect(html).toContain('alt="Altstadt"');
    expect(html).not.toContain('must not reach');
    // Without the overlay the stored copy still renders (unchanged contract).
    expect(await renderPreviewHtml(p, 'de', ORIGIN)).toContain('Alt kopiert');
  });

  it('sanitizes the body: strips <script>, inline handlers and javascript: URLs', async () => {
    const p = pair();
    p.de.bodyMarkdown = [
      'hello <script>alert(1)</script>',
      '<img src="https://x/y" onerror="alert(2)">',
      '[click](javascript:alert(3))',
    ].join('\n\n');
    const html = await renderPreviewHtml(p, 'de', ORIGIN);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('onerror');
    expect(html).not.toContain('javascript:alert');
  });

  it('HTML-escapes hostile frontmatter strings (title, country, key facts, alt)', async () => {
    const p = pair();
    p.de.title = '<script>x</script>';
    p.de.country = '<b>evil</b>';
    p.de.keyFacts = { '<i>k</i>': '"v" & more' };
    p.de.heroImage.alt = '"><script>y</script>';
    const html = await renderPreviewHtml(p, 'de', ORIGIN);
    expect(html).not.toContain('<script>x</script>');
    expect(html).toContain('&lt;script&gt;x&lt;/script&gt;');
    expect(html).not.toContain('<b>evil</b>');
    expect(html).not.toContain('<i>k</i>');
    expect(html).not.toContain('<script>y</script>');
  });

  it('neutralizes non-integer heroImage.width/height (jsonb is untyped on draft saves)', async () => {
    // validateDraft does not type-check heroImage, so a draft can carry a
    // hostile string where a number belongs; it must never reach the markup.
    const p = pair();
    p.de.heroImage = {
      src: 'https://img.example.com/trips/bukarest/hero',
      width: '9" onerror="alert(document.cookie)' as unknown as number,
      height: 1,
      alt: 'Altstadt',
    };
    const html = await renderPreviewHtml(p, 'de', ORIGIN);
    expect(html).not.toContain('onerror');
    // The whole hero block is dropped rather than emitting bogus dimensions.
    expect(html).not.toContain('class="hero"');
  });

  it('tolerates non-string jsonb alt / key-fact values without throwing (draft saves are untyped)', async () => {
    // validateDraft type-checks only title + slug, so hero.alt and keyFacts
    // values can be any JSON on a draft. escapeHtml must coerce them rather
    // than throw a TypeError on .replaceAll and 500 the preview.
    const p = pair();
    p.de.heroImage = {
      src: 'https://img.example.com/trips/bukarest/hero',
      width: 1600,
      height: 900,
      alt: undefined as unknown as string, // missing 'alt' key in the jsonb
    };
    p.de.keyFacts = { Höhe: 42 as unknown as string }; // a number, not a string
    const html = await renderPreviewHtml(p, 'de', ORIGIN);
    expect(html).toContain('class="hero"'); // hero still renders (dims are valid)
    expect(html).toContain('alt=""'); // undefined alt coerced to empty string
    expect(html).toContain('<dd>42</dd>'); // numeric key-fact stringified, not crashed
  });

  it('drops the hero for non-positive or fractional dimensions', async () => {
    const cases: Array<[number, number]> = [[0, 900], [1600, -1], [1600.5, 900], [NaN, 900]];
    for (const [width, height] of cases) {
      const p = pair();
      p.de.heroImage = { src: 'https://img.example.com/trips/bukarest/hero', width, height, alt: 'x' };
      const html = await renderPreviewHtml(p, 'de', ORIGIN);
      expect(html).not.toContain('class="hero"');
    }
  });

  it('renders the hero <picture> when heroImage.src is set', async () => {
    const html = await renderPreviewHtml(pair(), 'de', ORIGIN);
    expect(html).toContain('class="hero"');
    expect(html).toContain('https://img.example.com/trips/bukarest/hero-1280.webp');
    expect(html).toContain('alt="Altstadt"');
  });

  it('renders a JPEG-only hero using only .jpeg variants', async () => {
    const p = pair();
    p.de.heroImage = { ...p.de.heroImage, format: 'jpeg' };
    const html = await renderPreviewHtml(p, 'de', ORIGIN);
    expect(html).toContain('type="image/jpeg"');
    expect(html).toContain('https://img.example.com/trips/bukarest/hero-1280.jpeg');
    expect(html).not.toContain('https://img.example.com/trips/bukarest/hero-640.avif');
    expect(html).not.toContain('https://img.example.com/trips/bukarest/hero-640.webp');
  });

  it('omits the hero block for the empty-src draft placeholder', async () => {
    const html = await renderPreviewHtml(pair(), 'en', ORIGIN);
    expect(html).not.toContain('class="hero"');
    expect(html).toContain('Plain text.');
  });

  it('renders key facts as a full-width card above the story reading area', async () => {
    const html = await renderPreviewHtml(pair(), 'de', ORIGIN);
    const { document } = editorDocument(html);
    const section = document.querySelector('section.story-keyfacts');
    expect(section?.getAttribute('aria-label')).toBe('Fakten über Rumänien');
    expect(document.querySelector('.story-rail')?.querySelector('.keyfacts')).toBeNull();
    expect(html).toContain('<dt>Währung</dt>');
    expect(html).toContain('<dd>Leu</dd>');
  });

  // Issue #87: country and key facts are per-locale — the EN preview must show
  // its OWN country, never the DE row's.
  it('shows each locale\'s own country, not the other locale\'s', async () => {
    const de = await renderPreviewHtml(pair(), 'de', ORIGIN);
    const en = await renderPreviewHtml(pair(), 'en', ORIGIN);
    expect(de).toContain('Rumänien');
    expect(en).not.toContain('Rumänien');
    expect(en).toContain('Romania');
    expect(de).not.toContain('Romania');
  });

  it('carries a draft banner and a robots noindex meta', async () => {
    const html = await renderPreviewHtml(pair(), 'de', ORIGIN);
    expect(html).toContain('<meta name="robots" content="noindex">');
    expect(html).toContain('Entwurfsvorschau — nicht die Live-Website');
    expect(html).toContain('· DE');
  });

  it.each(['de', 'en'] as const)('keeps a published working-copy preview visibly draft-only in %s', async (locale) => {
    const p = pair({ status: 'published' });
    p[locale].bodyMarkdown = 'Saved working copy, not a release snapshot.';
    const html = await renderPreviewHtml(p, locale, ORIGIN);
    expect(html).toContain('Saved working copy, not a release snapshot.');
    expect(html).toContain(locale === 'de' ? 'Entwurfsvorschau — nicht die Live-Website' : 'Draft preview — not the live site');
    expect(html).toContain(locale === 'de' ? 'Galerien zeigen die aktuellen Medienbeschreibungen' : 'Galleries show current Media descriptions');
    expect(html).not.toContain('Preview — published post');
  });

  it('renders a gallery fence as a grid, using the images map for alt/caption', async () => {
    const p = pair();
    const a = `${ORIGIN}/trips/bukarest/a-1a2b3c4d`;
    p.de.bodyMarkdown = `\`\`\`gallery\n${a}\n\`\`\``;
    p.de.images = { [a]: { width: 3000, height: 2000, alt: 'Altstadt bei Nacht', caption: 'Tag 2' } };
    const html = await renderPreviewHtml(p, 'de', ORIGIN);
    expect(html).toContain('class="jgal jgal--column not-prose"');
    expect(html).toContain('alt="Altstadt bei Nacht"');
    expect(html).toContain('Tag 2');
  });

  it('rejects a gallery URL from another origin (the allow-list is origin equality)', async () => {
    const p = pair();
    const evil = 'https://img.example.com.evil.com/x';
    p.de.bodyMarkdown = `\`\`\`gallery\n${evil}\n\`\`\``;
    p.de.images = { [evil]: { width: 800, height: 600, alt: 'x' } };
    const html = await renderPreviewHtml(p, 'de', ORIGIN);
    // (`jgal` alone would match the STYLE block, which always ships.)
    expect(html).not.toContain('class="jgal');
    expect(html).not.toContain('href="https://img.example.com.evil.com');
  });

  it('hides outstanding coordinates by the shared rule and shows authored ones, 0/0 included (#705)', async () => {
    const withCoords = await renderPreviewHtml(pair(), 'de', ORIGIN);
    expect(withCoords).toContain('44.4268° N · 26.1025° E');
    const marked = pair();
    marked.shared.coordinates = { lat: 0, lng: 0, generated: { v: 1, details: ['coordinates'] } };
    expect(await renderPreviewHtml(marked, 'de', ORIGIN)).not.toContain('0.0000° N');
    const markedReal = pair();
    markedReal.shared.coordinates = { lat: 44.4268, lng: 26.1025, generated: { v: 1, details: ['region', 'coordinates'] } };
    expect(await renderPreviewHtml(markedReal, 'de', ORIGIN)).not.toContain('44.4268° N');
    const preChange = pair();
    preChange.shared = { ...preChange.shared, countryCode: 'xX', coordinates: { lat: 0, lng: 0 } };
    expect(await renderPreviewHtml(preChange, 'de', ORIGIN)).not.toContain('0.0000° N');
    const authoredZero = pair();
    authoredZero.shared.coordinates = { lat: 0, lng: 0 };
    expect(await renderPreviewHtml(authoredZero, 'de', ORIGIN)).toContain('0.0000° N');
  });

  // Issue #124: the schema allows no `style`, so a preview's code block only
  // stays coloured if the page ships the class palette the build uses.
  it('highlights a code block through classes and ships their stylesheet', async () => {
    const html = await renderPreviewHtml(pair({
      de: { ...pair().de, bodyMarkdown: '```js\nconst a = 1;\n```\n\n<p style="position:fixed">x</p>' },
    }), 'de', ORIGIN);
    expect(html).toContain(SHIKI_CSS);
    expect(html).toContain('<span class="sh-c-f97583">const</span>');
    expect(html).not.toContain('style=');
  });
});

describe('previewCsp', () => {
  it('denies everything but self/base-origin images, self fonts and the inline styles the page needs', () => {
    const csp = previewCsp('https://img.example.com/');
    expect(csp).toBe(
      "default-src 'none'; img-src 'self' https://img.example.com; font-src 'self'; style-src 'unsafe-inline'; " +
        "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
  });

  it('reduces a base URL with a path to its origin', () => {
    expect(previewCsp('http://localhost:3000/images')).toContain("img-src 'self' http://localhost:3000;");
  });
});

describe('preview stylesheet mirrors the site stylesheet', () => {
  // preview.ts is standalone: it inlines its own STYLE and links no site CSS,
  // so the tokens and gallery rules have to be hand-copied. These are the
  // anti-drift guards — if global.css changes a token or .jgal selector and
  // STYLE doesn't, draft previews silently diverge from the live article.
  const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

  it('declares every .jgal selector that global.css does', async () => {
    const globalCss = read('../../site/src/styles/global.css');
    const previewSrc = read('../src/preview.ts');
    // Leading whitespace is allowed so rules nested inside @container blocks
    // are scraped too — #66 put the stacking and slides-per-view breakpoints
    // there, and an unindented-only scrape would have let exactly those drift.
    const selectors = [...globalCss.matchAll(/^\s*\.jgal[^{]*/gm)].map((m) => m[0].trim());
    expect(selectors.length).toBeGreaterThan(0);
    for (const selector of selectors) expect(previewSrc).toContain(selector);
  });

  it('mirrors the site design tokens from global.css', () => {
    const globalCss = read('../../site/src/styles/global.css');
    const previewSrc = read('../src/preview.ts');
    const tokens = [
      '--color-paper',
      '--color-canvas',
      '--color-navy',
      '--color-heading',
      '--color-ink',
      '--color-brand-red',
      '--color-brand-red-light',
      '--color-accent',
      '--tracking-log',
      '--container-story-wide',
      '--container-story-rail',
      '--container-story-column',
    ];
    for (const token of tokens) {
      const match = new RegExp(`^\\s*(${token}:\\s*[^;]+;)`, 'm').exec(globalCss);
      expect(match, `missing ${token} in global.css`).not.toBeNull();
      expect(previewSrc).toContain(match![1]);
    }
  });
});
