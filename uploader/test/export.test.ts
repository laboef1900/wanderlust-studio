import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { exportAll, exportPost, renderPostToMdx } from '../src/export.js';
import { normalizeBodyImages, type PostPair } from '../src/posts.js';
import { escapeMeta } from '../public/gallery-photo-line.js';
import * as bodyContent from '../src/body-content.js';
import { DEFAULT_LANGUAGE, type LanguageConfig } from '../src/language.js';
import { publishedTrackOf, type PublishedTrackRow } from '../src/published-track.js';

const NO_TRACK = { language: DEFAULT_LANGUAGE, locales: [] };

const pair: PostPair = {
  translationKey: 'k1', status: 'published',
  shared: { date: '2024-10-03', countryCode: 'RO', region: 'europe', coordinates: { lat: 44.4, lng: 26.1 }, stops: [{ name: 'Bukarest', lat: 44.43, lng: 26.1 }] },
  de: { locale: 'de', slug: 'bukarest', title: 'Bukarest', excerpt: 'E', country: 'Rumänien', heroImage: { src: 'https://img/h', width: 768, height: 512, alt: 'Alt' }, bodyMarkdown: 'Intro\n\n![Gasse](https://img/x/y)\n', images: { 'https://img/x/y': { width: 1600, height: 1067 } }, keyFacts: { Einwohner: '19M' } },
  en: { locale: 'en', slug: 'bucharest', title: 'Bucharest', excerpt: 'E', country: 'Romania', heroImage: { src: 'https://img/h', width: 768, height: 512, alt: 'Alt' }, bodyMarkdown: 'Intro', images: {}, keyFacts: { Population: '19M' } },
};

describe('renderPostToMdx', () => {
  it('renders frontmatter + body and reconstructs <BodyImage> from the images map', async () => {
    const mdx = (await renderPostToMdx(pair, 'de'));
    expect(mdx).toContain("title: 'Bukarest'");
    expect(mdx).toContain('translationKey: \'k1\'');
    expect(mdx).toContain("country: 'Rumänien'");
    expect(mdx).toContain('countryCode: \'RO\'');
    expect(mdx).toContain('src: \'https://img/h\'');
    expect(mdx).toContain('coordinates: { lat: 44.4, lng: 26.1 }');
    expect(mdx).toContain('stops: [{"name":"Bukarest","lat":44.43,"lng":26.1}]');
    expect(mdx).toContain('<BodyImage src="https://img/x/y" width={1600} height={1067} alt="Gasse" />');
    expect(mdx).not.toContain('![Gasse]');
  });

  it('exports JPEG-only hero and body references without losing their format', async () => {
    const jpegPair: PostPair = {
      ...pair,
      de: {
        ...pair.de,
        heroImage: { ...pair.de.heroImage, format: 'jpeg' },
        images: { 'https://img/x/y': { width: 1600, height: 1067, format: 'jpeg' } },
      },
    };
    const mdx = (await renderPostToMdx(jpegPair, 'de'));
    expect(mdx).toContain('\n  format: jpeg\n');
    expect(mdx).toContain('alt="Gasse" format="jpeg"');
    const body = mdx.slice(mdx.indexOf('Intro'));
    expect((await normalizeBodyImages(body, {})).images['https://img/x/y']).toEqual({
      width: 1600,
      height: 1067,
      format: 'jpeg',
    });
  });

  // Regression for issue #87: country and keyFacts are per-locale prose, not
  // shared trip metadata — each locale's export must carry its OWN values,
  // not the other locale's.
  it('renders each locale\'s own country and key facts, not the other locale\'s', async () => {
    const deMdx = (await renderPostToMdx(pair, 'de'));
    const enMdx = (await renderPostToMdx(pair, 'en'));
    expect(deMdx).toContain("country: 'Rumänien'");
    expect(deMdx).toContain("'Einwohner': '19M'");
    expect(deMdx).not.toContain('Romania');
    expect(deMdx).not.toContain('Population');
    expect(enMdx).toContain("country: 'Romania'");
    expect(enMdx).toContain("'Population': '19M'");
    expect(enMdx).not.toContain('Rumänien');
    expect(enMdx).not.toContain('Einwohner');
  });

  it('escapes single-quotes in YAML frontmatter by doubling them (valid YAML)', async () => {
    const pairWithApostrophe: PostPair = {
      translationKey: 'k1', status: 'published',
      shared: { date: '2024-10-03', countryCode: 'CI', region: 'europe', coordinates: { lat: 0, lng: 0 } },
      de: { locale: 'de', slug: 'test', title: "Simon's Reise", excerpt: 'E', country: "Côte d'Ivoire", heroImage: { src: 'https://img/h', width: 768, height: 512, alt: 'Alt' }, bodyMarkdown: 'Intro', images: {} },
      en: { locale: 'en', slug: 'test', title: 'Test', excerpt: 'E', country: "Côte d'Ivoire", heroImage: { src: 'https://img/h', width: 768, height: 512, alt: 'Alt' }, bodyMarkdown: 'Intro', images: {} },
    };
    const mdx = (await renderPostToMdx(pairWithApostrophe, 'de'));
    // YAML single-quoted strings escape a quote by doubling it, never with a backslash.
    expect(mdx).toContain("title: 'Simon''s Reise'");
    expect(mdx).toContain("country: 'Côte d''Ivoire'");
    expect(mdx).not.toContain("\\'");
  });

  it('escapes double-quotes in body image alt text', async () => {
    const pairWithQuote: PostPair = {
      translationKey: 'k1', status: 'published',
      shared: { date: '2024-10-03', countryCode: 'XX', region: 'europe', coordinates: { lat: 0, lng: 0 } },
      de: { locale: 'de', slug: 'test', title: 'Test', excerpt: 'E', country: 'Test', heroImage: { src: 'https://img/h', width: 768, height: 512, alt: 'Alt' }, bodyMarkdown: 'Intro\n\n![He said "hi"](https://img/x/y)\n', images: { 'https://img/x/y': { width: 1600, height: 1067 } }, keyFacts: {} },
      en: { locale: 'en', slug: 'test', title: 'Test', excerpt: 'E', country: 'Test', heroImage: { src: 'https://img/h', width: 768, height: 512, alt: 'Alt' }, bodyMarkdown: 'Intro', images: {} },
    };
    const mdx = (await renderPostToMdx(pairWithQuote, 'de'));
    expect(mdx).toContain('alt="He said &quot;hi&quot;"');
    expect(mdx).not.toContain('alt="He said "hi""');
  });

  it('escapes &, < and > in body image alt text (so paste-back normalization can invert it)', async () => {
    const pairWithAngles: PostPair = {
      translationKey: 'k1', status: 'published',
      shared: { date: '2024-10-03', countryCode: 'XX', region: 'europe', coordinates: { lat: 0, lng: 0 } },
      de: { locale: 'de', slug: 'test', title: 'Test', excerpt: 'E', country: 'Test', heroImage: { src: 'https://img/h', width: 768, height: 512, alt: 'Alt' }, bodyMarkdown: '![Blick <nach> Westen & zurück](https://img/x/y)', images: { 'https://img/x/y': { width: 1600, height: 1067 } } },
      en: { locale: 'en', slug: 'test', title: 'Test', excerpt: 'E', country: 'Test', heroImage: { src: 'https://img/h', width: 768, height: 512, alt: 'Alt' }, bodyMarkdown: 'Intro', images: {} },
    };
    const mdx = (await renderPostToMdx(pairWithAngles, 'de'));
    expect(mdx).toContain('alt="Blick &lt;nach&gt; Westen &amp; zurück"');
    expect(mdx).not.toContain('alt="Blick <nach>');
  });

  it('round-trips a gallery: dimensions, alt and caption survive export → normalize', async () => {
    // Without this an "Export all" backup keeps the fence text but loses every
    // gallery photo's metadata, and re-importing yields a gallery the renderer
    // skips entirely.
    const a = 'https://img/g/a-1a2b3c4d';
    const b = 'https://img/g/b-9f8e7d6c';
    const images = {
      [a]: { width: 3000, height: 2000, format: 'jpeg' as const, alt: 'Sunrise | dawn', caption: 'Day "3"' },
      [b]: { width: 2000, height: 3000 },
    };
    const withGallery: PostPair = {
      translationKey: 'k1', status: 'published',
      shared: { date: '2024-10-03', countryCode: 'XX', region: 'europe', coordinates: { lat: 0, lng: 0 } },
      de: {
        locale: 'de', slug: 'test', title: 'Test', excerpt: 'E', country: 'Test',
        heroImage: { src: 'https://img/h', width: 768, height: 512, alt: 'Alt' },
        bodyMarkdown: `Intro\n\n\`\`\`gallery\n${a}\n${b}\n\`\`\`\n`,
        images,
      },
      en: { locale: 'en', slug: 'test', title: 'Test', excerpt: 'E', country: 'Test', heroImage: { src: 'https://img/h', width: 768, height: 512, alt: 'Alt' }, bodyMarkdown: 'Intro', images: {} },
    };
    const mdx = (await renderPostToMdx(withGallery, 'de'));
    expect(mdx).toContain(`${a} | 3000x2000 | format="jpeg" | alt="Sunrise &#124; dawn" | caption="Day &quot;3&quot;"`);
    expect(mdx).toContain(`${b} | 2000x3000`);

    // The exact inverse: pasting the exported body back reproduces the map.
    const body = mdx.slice(mdx.indexOf('Intro'));
    expect((await normalizeBodyImages(body, {})).images).toEqual(images);
  });

  it('exports a legacy stored null alt/caption as absent and re-imports to the canonical map (#726)', async () => {
    const a = 'https://img/g/a-1a2b3c4d';
    const b = 'https://img/g/b-9f8e7d6c';
    // Rows saved before #726 may hold `null` for absent photo text; they are not migrated.
    const legacy = JSON.parse(JSON.stringify({
      [a]: { width: 3000, height: 2000, format: 'jpeg', alt: null, caption: '' },
      [b]: { width: 2000, height: 3000, alt: 'Berg', caption: null },
    })) as PostPair['de']['images'];
    const stored: PostPair = { ...pair, de: { ...pair.de, bodyMarkdown: `Intro\n\n\`\`\`gallery\n${a}\n${b}\n\`\`\`\n`, images: legacy } };
    const mdx = await renderPostToMdx(stored, 'de');
    expect(mdx).toContain(`${a} | 3000x2000 | format="jpeg" | caption=""\n${b} | 2000x3000 | alt="Berg"\n`);
    expect(mdx).not.toContain('null');
    const reimported = await normalizeBodyImages(mdx.slice(mdx.indexOf('Intro')), {});
    expect(reimported.images).toStrictEqual({
      [a]: { width: 3000, height: 2000, format: 'jpeg', caption: '' },
      [b]: { width: 2000, height: 3000, alt: 'Berg' },
    });
  });

  // Gallery-local captions (2026-10-19): the backup must carry a caption
  // override's exact text, even when that text reads like an inline image of
  // a photo the post hosts — the inline pass would otherwise turn it into a
  // <BodyImage> tag whose quotes break the field, and re-import would drop it.
  it('round-trips gallery-local captions and image-like gallery text through export → normalize', async () => {
    const a = 'https://img/g/a-1a2b3c4d';
    const b = 'https://img/g/b-9f8e7d6c';
    const override = `Wie ![Gasse](${a}) und <BodyImage src={${a}} width={1} height={1} /> | "zitiert"`;
    const alt = `Alt ![Gasse](${a})`;
    const images = {
      [a]: { width: 3000, height: 2000, alt },
      [b]: { width: 2000, height: 3000, caption: 'Library fallback' },
    };
    const stored = `Intro\n\n![Gasse](${a})\n\n\`\`\`gallery\n#captions: hidden\n`
      + `${a} | caption-override="${escapeMeta(override)}"\n${b} | caption-override=""\n${b}\n\`\`\`\n`;
    const withOverrides: PostPair = { ...pair, de: { ...pair.de, bodyMarkdown: stored, images } };
    const mdx = (await renderPostToMdx(withOverrides, 'de'));
    // The inline image outside the fence still becomes a tag…
    expect(mdx).toContain(`<BodyImage src="${a}" width={3000} height={2000} alt="Gasse" />`);
    // …while every gallery line keeps its text, override last.
    expect(mdx).toContain([
      '```gallery',
      '#captions: hidden',
      `${a} | 3000x2000 | alt="${escapeMeta(alt)}" | caption-override="${escapeMeta(override)}"`,
      `${b} | 2000x3000 | caption="Library fallback" | caption-override=""`,
      `${b} | 2000x3000 | caption="Library fallback"`,
      '```',
    ].join('\n'));
    expect(mdx.match(/<BodyImage/g)).toHaveLength(1);

    const back = (await normalizeBodyImages(mdx.slice(mdx.indexOf('Intro')), {}));
    expect(back.bodyMarkdown).toBe(stored);
    expect(back.images).toEqual(images);
  });

  it('exports and pastes malformed gallery source without interpreting image-like metadata', async () => {
    const src = 'https://img/x/y';
    const line = `  ${src} | 800x600 | alt="ignored" | capton="![not an image](${src}) <BodyImage src=&quot;${src}&quot; width={99} height={88} />"  `;
    const body = `Intro\r\n\r\n~~~gallery extra\r\n${line}\r\n~~~\r\n`;
    const images = { [src]: { width: 1600, height: 1067, caption: 'Retained' } };
    const saved = await normalizeBodyImages(body, images);
    expect(saved.bodyMarkdown).toBe(body);
    expect(saved.images).toEqual(images);
    const mdx = await renderPostToMdx({ ...pair, de: { ...pair.de, bodyMarkdown: saved.bodyMarkdown, images: saved.images } }, 'de');
    const exportedBody = mdx.slice(mdx.indexOf('Intro'));
    expect(exportedBody).toBe(body);
    const pasted = await normalizeBodyImages(exportedBody, images);
    expect(pasted).toEqual(saved);
    expect(Object.keys(pasted.images)).toEqual([src]);
  });

  it('does not trim retained invalid metadata at an unterminated gallery EOF', async () => {
    const raw = 'https://img/x/y | 30x20 | alt = "Keep trailing spaces"   ';
    const body = 'Intro\n\n```gallery\n' + raw;
    const mdx = await renderPostToMdx({ ...pair, de: { ...pair.de, bodyMarkdown: body } }, 'de');
    expect(mdx.slice(mdx.indexOf('Intro'))).toBe(body);
    expect((await normalizeBodyImages(mdx.slice(mdx.indexOf('Intro')), pair.de.images)).bodyMarkdown).toBe(body);
  });

  it('round-trips a bracketed alt: escaped in the body, plain in the tag, escaped again on paste-back (#140)', async () => {
    const src = 'https://img/x/y';
    // `$&` would be a replacement token if the tag were passed as a string.
    const body = 'Intro\n\n![Blick vom Gipfel \\[Norwegen\\] \\\\ hoch $& $1](https://img/x/y)\n';
    const withBrackets: PostPair = {
      ...pair,
      de: { ...pair.de, bodyMarkdown: body, images: { [src]: { width: 1600, height: 1067 } } },
    };
    const mdx = (await renderPostToMdx(withBrackets, 'de'));
    expect(mdx).toContain('<BodyImage src="https://img/x/y" width={1600} height={1067} alt="Blick vom Gipfel [Norwegen] \\ hoch $&amp; $1" />');
    const back = (await normalizeBodyImages(mdx.slice(mdx.indexOf('Intro')), {}));
    expect(back.bodyMarkdown).toBe(body);
    expect(back.images).toEqual({ [src]: { width: 1600, height: 1067 } });
  });

  // The MDX files are the recovery path, so the cover choice has to survive
  // them — but the Zod field is `z.boolean().optional()` with no default, so
  // an unflagged post must export exactly as it did before the flag existed.
  it('emits `featured: true` only when the flag is set, in both locales', async () => {
    expect((await renderPostToMdx(pair, 'de'))).not.toContain('featured');
    const flagged: PostPair = { ...pair, shared: { ...pair.shared, featured: true } };
    expect((await renderPostToMdx(flagged, 'de'))).toContain('\nfeatured: true\n');
    // Shared, not per-locale: the EN backup carries it too.
    expect((await renderPostToMdx(flagged, 'en'))).toContain('\nfeatured: true\n');
    const unflagged: PostPair = { ...pair, shared: { ...pair.shared, featured: false } };
    expect((await renderPostToMdx(unflagged, 'de'))).toBe((await renderPostToMdx(pair, 'de')));
  });
});

describe('exportPost', () => {
  const dirs: string[] = [];
  afterAll(async () => { for (const d of dirs) await rm(d, { recursive: true, force: true }); });

  it('writes neither locale when analysis of the second locale fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sw-export-'));
    dirs.push(dir);
    const render = bodyContent.galleryFencesToMdx;
    const analysis = vi.spyOn(bodyContent, 'galleryFencesToMdx').mockImplementation((body, images) => {
      if (body === pair.en.bodyMarkdown) return Promise.reject(new Error('source mapping unavailable'));
      return render(body, images);
    });
    try {
      await expect(exportPost(pair, dir, NO_TRACK)).rejects.toThrow('source mapping unavailable');
      expect(await readdir(dir)).toEqual([]);
    } finally { analysis.mockRestore(); }
  });

  it.each([250, 251])('writes both %i-byte slug filenames unchanged', async (length) => {
    const dir = await mkdtemp(join(tmpdir(), 'sw-export-'));
    dirs.push(dir);
    const input = structuredClone(pair);
    input.de.slug = 'd'.repeat(length);
    input.en.slug = 'e'.repeat(length);
    const written = await exportPost(input, dir, NO_TRACK);
    expect(written).toEqual(['de', 'en'].map(locale => join(dir, 'trips', locale, `${input[locale as 'de' | 'en'].slug}.mdx`)));
    for (const locale of ['de', 'en'] as const) {
      expect(await readFile(join(dir, 'trips', locale, `${input[locale as 'de' | 'en'].slug}.mdx`), 'utf8')).toBe(await renderPostToMdx(input, locale));
    }
  });

  it.each(['de', 'en'] as const)('refuses a legacy invalid %s filename before any directory or paired file mutation', async (locale) => {
    for (const slug of ['a'.repeat(252), 'a'.repeat(8192), '../escape']) {
      const dir = await mkdtemp(join(tmpdir(), 'sw-export-'));
      dirs.push(dir);
      const input = structuredClone(pair);
      input[locale].slug = slug;
      await expect(exportPost(input, dir, NO_TRACK)).rejects.toThrow(`${locale}.slug`);
      expect(await readdir(dir)).toEqual([]);
      const existing = await exportPost(pair, dir, NO_TRACK);
      input.de.bodyMarkdown = 'Must not overwrite the existing DE file';
      await expect(exportPost(input, dir, NO_TRACK)).rejects.toThrow(`${locale}.slug`);
      for (const [index, language] of (['de', 'en'] as const).entries()) {
        expect(await readFile(existing[index]!, 'utf8')).toBe(await renderPostToMdx(pair, language));
      }
    }
  });

  // Issue #119: a DE-first draft has en.slug '' — that is "no EN yet", not a
  // file called `.mdx`.
  it('skips the locale whose slug is unset instead of writing trips/en/.mdx', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sw-export-'));
    dirs.push(dir);
    const deOnly: PostPair = { ...pair, en: { ...pair.en, slug: '', title: '', bodyMarkdown: '' } };
    const written = await exportPost(deOnly, dir, { language: DEFAULT_LANGUAGE, locales: [] });
    expect(written).toEqual([join(dir, 'trips', 'de', 'bukarest.mdx')]);
    expect(await readdir(join(dir, 'trips'))).toEqual(['de']);
  });

  it.each<LanguageConfig>([
    { primary: 'de', locales: ['de'] }, { primary: 'en', locales: ['en'] },
    { primary: 'de', locales: ['de', 'en'] }, { primary: 'en', locales: ['en', 'de'] },
  ])('exports only working coverage, with tracks only on snapshot-bearing rows: $primary/$locales', async language => {
    const dir = await mkdtemp(join(tmpdir(), 'sw-export-mode-'));
    dirs.push(dir);
    const secondary = language.primary === 'de' ? 'en' : 'de';
    const track = { version: 1, type: 'MultiLineString', coordinates: [[[1, 2], [3, 4]]] };
    const rows: PublishedTrackRow[] = (['de', 'en'] as const).map(locale => ({
      locale, status: locale === language.primary ? 'published' : 'draft', omitted: locale === secondary,
      published_at: locale === language.primary ? new Date() : null,
      published_snapshot: locale === language.primary ? { track } : null,
    }));
    const projection = publishedTrackOf(rows, language);
    const omitted = structuredClone(pair);
    omitted[secondary].omitted = true;
    let files = await exportPost(omitted, dir, projection);
    expect(files).toEqual([join(dir, 'trips', language.primary, `${pair[language.primary].slug}.mdx`)]);
    expect(await readFile(files[0]!, 'utf8')).toContain('\ntrack: ');
    // Saved translation is eligible for working backup but not the last-published track.
    omitted[secondary].omitted = false;
    rows.find(row => row.locale === secondary)!.omitted = false;
    files = await exportAll([omitted], dir, async () => publishedTrackOf(rows, language));
    expect(files).toHaveLength(language.locales.length);
    if (language.locales.includes(secondary)) {
      expect(await readFile(join(dir, 'trips', secondary, `${pair[secondary].slug}.mdx`), 'utf8')).not.toContain('\ntrack: ');
    }
  });

  it('refuses a corrupt counterpart before writing either locale', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sw-export-refused-'));
    dirs.push(dir);
    const rows: PublishedTrackRow[] = (['de', 'en'] as const).map(locale => ({
      locale, status: 'draft', omitted: false, published_at: new Date(),
      published_snapshot: locale === 'de' ? { track: { version: 1, type: 'MultiLineString', coordinates: [[[1, 2], [3, 4]]] } } : {},
    }));
    await expect(exportAll([pair], dir, async () => publishedTrackOf(rows, DEFAULT_LANGUAGE))).rejects.toThrow('invalid_published_track');
    expect(await readdir(dir)).toEqual([]);
  });
});

// The delimiter reader: first line `---`, front matter up to the next line that is exactly `---`.
function splitFrontMatter(mdx: string): { data: Record<string, unknown>; rest: string; block: string } {
  const lines = mdx.split('\n');
  expect(lines[0]).toBe('---');
  const end = lines.indexOf('---', 1);
  expect(end).toBeGreaterThan(0);
  const block = lines.slice(1, end).join('\n');
  return { data: parse(block) as Record<string, unknown>, rest: lines.slice(end + 1).join('\n'), block };
}

describe('renderPostToMdx front matter is YAML-safe', () => {
  const nasty = [
    'line one\nline two',
    'a\n\nb',
    "it's \"quoted\" \\ back",
    'literal \\n stays',
    'before\n---\ntitle: injected',
    'before\n...\nafter',
    'crlf\r\nnext',
    'nel\u0085x',
    'ls\u2028x ps\u2029y',
    'ctl\u0001\u007f\u009f\ufeff',
    'lone\ud800surrogate',
  ];
  const bodies = ['Intro\n\n---\n\ntitle: not front matter\n\n---\nend', 'Intro'];

  for (const locale of ['de', 'en'] as const) {
    for (const value of nasty) {
      for (const body of bodies) {
        it(`${locale}: round-trips ${JSON.stringify(value)} with body ${JSON.stringify(body.slice(0, 12))}`, async () => {
          const src: PostPair = {
            ...pair,
            de: { ...pair.de, excerpt: value, title: value, bodyMarkdown: body, keyFacts: { [value]: value } },
            en: { ...pair.en, excerpt: value, title: value, bodyMarkdown: body, keyFacts: { [value]: value } },
          };
          const { data, rest } = splitFrontMatter(await renderPostToMdx(src, locale));
          expect(data.title).toBe(value);
          expect(data.excerpt).toBe(value);
          expect(data.country).toBe(src[locale].country);
          expect(data.translationKey).toBe('k1');
          expect(data.keyFacts).toEqual({ [value]: value });
          expect(rest).toBe(`\n${body}\n`);
        });
      }
    }
  }

  it('keeps a multiline hero alt and image src lossless and the next field intact', async () => {
    const alt = 'two\nlines\n---\nx: y';
    const src: PostPair = { ...pair, de: { ...pair.de, heroImage: { ...pair.de.heroImage, alt }, titleImage: { src: 'https://img/t', width: 1, height: 1, alt: 'T\u2028U' } } };
    const { data } = splitFrontMatter(await renderPostToMdx(src, 'de'));
    expect(data.heroImage).toMatchObject({ alt, width: 768, height: 512 });
    expect(data.titleImage).toMatchObject({ alt: 'T\u2028U' });
    expect(data.coordinates).toEqual({ lat: 44.4, lng: 26.1 });
  });

  it('escapes a line separator in a stop name and keeps the stops line single-line', async () => {
    const stops = [{ name: 'A\u2028B\u0085C\u2029D', lat: 1, lng: 2 }];
    const src: PostPair = { ...pair, shared: { ...pair.shared, stops, route: 'r\nx' } };
    const mdx = await renderPostToMdx(src, 'de');
    const { data, block } = splitFrontMatter(mdx);
    expect(data.stops).toEqual(stops);
    expect(data.route).toBe('r\nx');
    expect(block).not.toMatch(/[\u0085\u2028\u2029]/);
    expect(block).toContain('\\u2028');
  });

  it('escapes every character q() escapes inside the JSON-valued stops line', async () => {
    const name = 'del\u007F c1\u0080\u009F bom\uFEFF non\uFFFE\uFFFF tab\t nl\n lone\uD800 pair\u{1F600}';
    const stops = [{ name, lat: 1, lng: 2 }];
    const mdx = await renderPostToMdx({ ...pair, shared: { ...pair.shared, stops } }, 'de');
    const { data, block } = splitFrontMatter(mdx);
    expect(data.stops).toEqual(stops);
    const line = block.split('\n').find((l) => l.startsWith('stops: '))!;
    expect(line).not.toMatch(/[\u0000-\u001F\u007F-\u009F\u2028\u2029\uFEFF\uFFFE\uFFFF]/);
    expect(line).toContain('\\u007F');
    expect(line).toContain('\\uFEFF');
    expect(line).toContain('\u{1F600}');
  });

  describe('key-fact labels at the 1024-character emitted-key boundary', () => {
    const labelOf = (emitted: number) => 'a'.repeat(emitted - 2); // plain label: quotes add 2
    for (const emitted of [1023, 1024, 1025, 1026]) {
      it(`emitted key of ${emitted} characters parses`, async () => {
        const label = labelOf(emitted);
        const src: PostPair = { ...pair, de: { ...pair.de, keyFacts: { [label]: 'v', next: 'n' } } };
        const mdx = await renderPostToMdx(src, 'de');
        const { data } = splitFrontMatter(mdx);
        expect(data.keyFacts).toEqual({ [label]: 'v', next: 'n' });
        expect(mdx.includes(`\n  ? '${label}'\n  : 'v'\n`)).toBe(emitted > 1024);
      });
    }

    it('600 apostrophes (1202 emitted characters) use explicit-key syntax', async () => {
      const label = "'".repeat(600);
      const src: PostPair = { ...pair, de: { ...pair.de, keyFacts: { [label]: "it's", next: 'n' } } };
      const { data } = splitFrontMatter(await renderPostToMdx(src, 'de'));
      expect(data.keyFacts).toEqual({ [label]: "it's", next: 'n' });
    });

    it('a long multiline label is escaped and the boundary counts the escaped text', async () => {
      const label = `${'x'.repeat(1010)}\n${'y'.repeat(20)}`;
      const src: PostPair = { ...pair, de: { ...pair.de, keyFacts: { [label]: 'v\nw', next: 'n' } } };
      const mdx = await renderPostToMdx(src, 'de');
      expect(splitFrontMatter(mdx).data.keyFacts).toEqual({ [label]: 'v\nw', next: 'n' });
      expect(mdx).toContain('\n  ? "');
    });
  });

  it('keeps single-line output byte-identical to the historical encoding', async () => {
    const src: PostPair = {
      ...pair,
      shared: { ...pair.shared, route: "Ro's \\route\ttab" },
      de: { ...pair.de, title: "Bukarest's \"Tor\" \\ ä\t€", keyFacts: { "Ein'wohner": "19'M" } },
    };
    const mdx = await renderPostToMdx(src, 'de');
    expect(mdx).toContain("title: 'Bukarest''s \"Tor\" \\ ä\t€'\n");
    expect(mdx).toContain("route: 'Ro''s \\route\ttab'\n");
    expect(mdx).toContain("keyFacts:\n  'Ein''wohner': '19''M'\n---\n");
  });

  it('keeps an invalid-gallery body byte-for-byte after the closing delimiter', async () => {
    const body = '```gallery\nhttps://img/a | not-a-size  \n';
    const src: PostPair = { ...pair, de: { ...pair.de, excerpt: 'a\nb', bodyMarkdown: body } };
    const mdx = await renderPostToMdx(src, 'de');
    const { data, rest } = splitFrontMatter(mdx);
    expect(data.excerpt).toBe('a\nb');
    expect(rest).toBe(`\n${body}`);
  });
});
