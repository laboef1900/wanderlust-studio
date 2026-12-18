import { describe, expect, it, vi } from 'vitest';
import { memoryPageStore, validatePagePair, isSafePageKey, PageError, type PagePair } from '../src/pages.js';
import { REVISION_CAP } from '../src/posts.js';
import * as bodyContent from '../src/body-content.js';
import type { ImageMeta } from '../src/body-content.js';
import { memoryLanguageStore } from '../src/language.js';

const pair = (key = 'about'): PagePair => ({
  key,
  de: { locale: 'de', title: 'Über mich', bodyMarkdown: 'Hallo', images: {} },
  en: { locale: 'en', title: 'About me', bodyMarkdown: 'Hi', images: {} },
});

describe('page key validation', () => {
  it('accepts safe keys, rejects unsafe', () => {
    expect(isSafePageKey('about')).toBe(true);
    expect(isSafePageKey('privacy-policy')).toBe(true);
    expect(isSafePageKey('../etc')).toBe(false);
    expect(isSafePageKey('About')).toBe(false);
  });
  it('validatePagePair throws PageError on a bad key', () => {
    expect(() => validatePagePair({ ...pair(), key: 'bad key' })).toThrow(PageError);
  });
});

describe('page images-map validation', () => {
  // PUT /pages/:key casts the request body's `images` straight to a typed
  // record, so this is the only thing standing between author JSON and the
  // gallery render boundary — same control posts get in draftWithDefaults.
  const withImages = (images: unknown): PagePair => {
    const p = pair();
    p.de.images = images as PagePair['de']['images'];
    return p;
  };

  it('rejects a node-shaped caption', () => {
    expect(() => validatePagePair(withImages({ 'https://img/x': { width: 8, height: 6, caption: { type: 'raw', value: '<script>' } } })))
      .toThrow(/de: images.*caption must be a string/);
  });

  it('rejects non-positive-integer dimensions', () => {
    expect(() => validatePagePair(withImages({ 'https://img/x': { width: 0, height: 6 } })))
      .toThrow(/positive integer/);
  });

  it('accepts a well-formed map', () => {
    expect(() => validatePagePair(withImages({ 'https://img/x': { width: 8, height: 6, alt: 'a' } }))).not.toThrow();
  });
});

describe('page gallery normalization', () => {
  const a = 'https://img/g/a-1a2b3c4d';

  it.each([false, true])('preserves malformed metadata in both locales with existing images=%s', async (existingImages) => {
    // About is always published (#288), so its images must be hosted on the image origin.
    const store = memoryPageStore(undefined, { imageOrigin: 'https://img' });
    const input = pair();
    const fields = [
      String.raw`caption="The \"Old\" Bridge"`, 'caption="Rom | Tag 2"',
      'capton="Tippfehler"', 'alt = "Blick mit Leerzeichen"', "alt='Blick'",
      'caption-override="broken',
    ];
    const lines = fields.map((field, index) => `> ${a}-${index} | 3000x2000 | alt="😀" | ${field}  `);
    for (const locale of ['de', 'en'] as const) {
      input[locale].bodyMarkdown = ['> ~~~gallery extra', ...lines, '> ~~~'].join('\r\n');
      input[locale].images = existingImages
        ? Object.fromEntries(fields.map((_, index) => [`${a}-${index}`, { width: 8, height: 6, caption: 'Keep' }]))
        : {};
    }
    const saved = await store.save(input);
    // #288 adds the stored slug and About's publication time beside the submitted content.
    expect(saved.de).toMatchObject(input.de);
    expect(saved.en).toMatchObject(input.en);
    expect(saved.galleryWarnings).toHaveLength(fields.length * 2);
    for (const locale of ['de', 'en'] as const) {
      expect(saved.galleryWarnings.filter((warning) => warning.locale === locale).map((warning) => warning.line))
        .toEqual(fields.map((_, index) => index + 2));
    }
    expect(saved.galleryWarnings[0]).toEqual({
      code: 'invalid_gallery_metadata', locale: 'de', line: 2,
      column: lines[0]!.indexOf('caption=') + 1, field: 'caption', reason: 'malformed_field',
    });
    expect(await store.get(input.key)).not.toHaveProperty('galleryWarnings');
    const again = await store.save(saved);
    expect(again.galleryWarnings).toEqual(saved.galleryWarnings);
    const before = await store.get(input.key);
    expect(before).not.toHaveProperty('galleryWarnings');
    await expect(store.save(saved, new Date(0))).rejects.toMatchObject({ code: 'conflict' });
    expect(await store.get(input.key)).toEqual(before);
    const [revision] = await store.listRevisions(input.key);
    expect((await store.getRevision(input.key, revision!.id))!.snapshot).not.toHaveProperty('galleryWarnings');
    const repaired = await store.save({ ...again, de: { ...again.de, bodyMarkdown: 'Fixed' }, en: { ...again.en, bodyMarkdown: 'Fixed' } });
    expect(repaired.galleryWarnings).toEqual([]);
  });

  it('normalizes nested and raw gallery nodes through direct saves in both locales', async () => {
    const store = memoryPageStore(undefined, { imageOrigin: 'https://img' });
    const input = pair();
    input.de.bodyMarkdown = `- ~~~gallery extra\n  ${a} | 30x20 | alt="Blick"\n  ~~~`;
    input.en.bodyMarkdown = `<pre><code class="language-gallery">${a} | 30x20 | alt="View"\n</code></pre>`;
    const saved = await store.save(input);
    expect(saved.de.bodyMarkdown).toBe(`- ~~~gallery extra\n  ${a}\n  ~~~`);
    expect(saved.en.bodyMarkdown).toBe(`<pre><code class="language-gallery">${a}\n</code></pre>`);
    expect(saved.de.images[a]).toEqual({ width: 30, height: 20, alt: 'Blick' });
    expect(saved.en.images[a]).toEqual({ width: 30, height: 20, alt: 'View' });
  });

  it('leaves both locales, timestamp and revisions untouched after later locale analysis fails', async () => {
    const store = memoryPageStore();
    const saved = await store.save(pair());
    const input = { ...saved, de: { ...saved.de, bodyMarkdown: `~~~gallery\n${a} | 30x20\n~~~` }, en: { ...saved.en, bodyMarkdown: 'EN analysis failure' } };
    const normalize = bodyContent.normalizeGalleryFences;
    const analysis = vi.spyOn(bodyContent, 'normalizeGalleryFences').mockImplementation((body, images) => {
      if (body === input.en.bodyMarkdown) return Promise.reject(new Error('source mapping unavailable'));
      return normalize(body, images);
    });
    try {
      await expect(store.save(input)).rejects.toThrow('source mapping unavailable');
      const { galleryWarnings, ...stored } = saved;
      expect(galleryWarnings).toEqual([]);
      expect(await store.get(saved.key)).toEqual(stored);
      expect(await store.listRevisions(saved.key)).toEqual([]);
      expect(input.de.images).toEqual({});
    } finally { analysis.mockRestore(); }
  });

  it('lifts per-line gallery metadata into the images map on save', async () => {
    const s = memoryPageStore();
    s.configureImageOrigin('https://img');
    const p = pair();
    p.de.bodyMarkdown = `\`\`\`gallery\n${a} | 3000x2000 | alt="Blick" | caption="Tag 1"\n\`\`\``;
    await s.save(p);
    const saved = await s.get('about');
    expect(saved.de.bodyMarkdown).toBe(`\`\`\`gallery\n${a}\n\`\`\``);
    expect(saved.de.images[a]).toEqual({ width: 3000, height: 2000, alt: 'Blick', caption: 'Tag 1' });
  });

  it.each(['null', 'absent'] as const)('saves null photo text as absent keys beside a %s map in the other locale (#726)', async (other) => {
    const s = memoryPageStore();
    s.configureImageOrigin('https://img');
    const b = 'https://img/g/b-9f8e7d6c';
    const p = pair();
    p.de.bodyMarkdown = `\`\`\`gallery\n${a}\n${b} | 2000x3000\n\`\`\``;
    // Legacy request JSON: `imagesMapError` accepts null text and a null map.
    p.de.images = JSON.parse(JSON.stringify({
      [a]: { width: 3000, height: 2000, format: 'jpeg', alt: null, caption: '' },
      [b]: { width: 2000, height: 3000, alt: 'Berg', caption: null },
    })) as PagePair['de']['images'];
    if (other === 'null') p.en.images = null as unknown as PagePair['en']['images'];
    else delete (p.en as Partial<PagePair['en']>).images;
    const submitted = structuredClone(p);
    const saved = await s.save(p);
    expect(p).toEqual(submitted);
    for (const read of [saved, await s.get('about')]) {
      expect(read.de.images).toStrictEqual({
        [a]: { width: 3000, height: 2000, format: 'jpeg', caption: '' },
        [b]: { width: 2000, height: 3000, alt: 'Berg' },
      });
      expect(read.de.bodyMarkdown).toBe(`\`\`\`gallery\n${a}\n${b}\n\`\`\``);
      expect(read.en.images).toStrictEqual({});
    }
  });
});

describe('memoryPageStore', () => {
  it('returns an empty-but-valid pair with no updatedAt before any save', async () => {
    const s = memoryPageStore();
    const p = await s.get('about');
    expect(p).toEqual({
      key: 'about',
      status: 'published',
      de: { locale: 'de', title: '', bodyMarkdown: '', images: {}, slug: '', publishedAt: null },
      en: { locale: 'en', title: '', bodyMarkdown: '', images: {}, slug: '', publishedAt: null },
      updatedAt: null,
    });
  });
  it('round-trips a saved pair', async () => {
    const s = memoryPageStore();
    await s.save(pair());
    const p = await s.get('about');
    expect(p.de.title).toBe('Über mich');
    expect(p.en.bodyMarkdown).toBe('Hi');
  });
  it('keys() lists saved page keys once each, sorted', async () => {
    const s = memoryPageStore();
    expect(await s.keys()).toEqual([]);
    await s.save(pair('legal'));
    await s.save(pair('about'));
    await s.save(pair('about'));
    expect(await s.keys()).toEqual(['about', 'legal']);
  });

  it('refuses a save whose updatedAt echo predates the stored pair (conflict), and advances updatedAt on every save (#141)', async () => {
    const s = memoryPageStore();
    const v1 = await s.save(pair());
    expect(v1.updatedAt).toBeInstanceOf(Date);
    // No echo → no check (first save of a key, scripted callers).
    const v2 = await s.save({ ...pair(), de: { ...pair().de, title: 'v2' } });
    expect(v2.updatedAt!.getTime()).toBeGreaterThan(v1.updatedAt!.getTime());
    // Current echo → accepted; stale echo → conflict and nothing written.
    const v3 = await s.save({ ...pair(), de: { ...pair().de, title: 'v3' } }, v2.updatedAt!);
    await expect(s.save({ ...pair(), de: { ...pair().de, title: 'lost' } }, v1.updatedAt!)).rejects.toMatchObject({ code: 'conflict' });
    expect((await s.get('about')).de.title).toBe('v3');
    expect((await s.get('about')).updatedAt).toEqual(v3.updatedAt);
  });

  it('overlapping saves from one updatedAt: exactly one is accepted, the other conflicts and writes nothing (#344)', async () => {
    const s = memoryPageStore();
    const base = await s.save(pair());
    const edit = (title: string): PagePair => ({ ...pair(), de: { ...pair().de, title } });
    // Both calls start before either settles — two tabs saving at once.
    const [a, b] = await Promise.allSettled([s.save(edit('tab-a'), base.updatedAt!), s.save(edit('tab-b'), base.updatedAt!)]);
    expect(b).toMatchObject({ status: 'rejected', reason: { code: 'conflict' } });
    if (a.status !== 'fulfilled') throw new Error('first save was refused');
    const stored = await s.get('about');
    expect(stored.de.title).toBe('tab-a');
    expect(a.value).toEqual({ ...stored, galleryWarnings: [] });
    expect(a.value.updatedAt!.getTime()).toBeGreaterThan(base.updatedAt!.getTime());
    // One revision: the true predecessor, taken once.
    expect((await s.listRevisions('about')).map((r) => r.title)).toEqual(['Über mich']);
  });

  it('overlapping token-less saves are both accepted in order, and the overwritten one is a revision (#344)', async () => {
    const s = memoryPageStore();
    // A never-saved page kind (#288 accepts only known kinds; contact starts absent).
    const edit = (title: string): PagePair => ({ ...pair('contact'), de: { ...pair('contact').de, title } });
    const [a, b] = await Promise.all([s.save(edit('first')), s.save(edit('second'))]);
    expect(a.de.title).toBe('first');
    expect(b.de.title).toBe('second');
    expect(b.updatedAt!.getTime()).toBeGreaterThan(a.updatedAt!.getTime());
    expect({ ...await s.get('contact'), galleryWarnings: [] }).toEqual(b);
    const revs = await s.listRevisions('contact');
    expect(revs.map((r) => r.title)).toEqual(['first']);
    expect((await s.getRevision('contact', revs[0]!.id))!.snapshot.de.title).toBe('first');
  });

  it('snapshots the pre-save pair as a revision, newest first, capped at REVISION_CAP (#141)', async () => {
    const s = memoryPageStore();
    await s.save(pair());
    expect(await s.listRevisions('about')).toEqual([]); // creating a key is not an overwrite
    for (let i = 1; i <= REVISION_CAP + 2; i++) {
      await s.save({ ...pair(), de: { ...pair().de, title: `v${i}`, bodyMarkdown: `body ${i}` } });
    }
    const revs = await s.listRevisions('about');
    expect(revs).toHaveLength(REVISION_CAP);
    // The newest revision is the state the LAST save overwrote (v21), the
    // oldest survivors dropped the seed and v1.
    expect(revs[0]!.title).toBe(`v${REVISION_CAP + 1}`);
    expect(revs[REVISION_CAP - 1]!.title).toBe('v2');
    const full = await s.getRevision('about', revs[0]!.id);
    expect(full!.snapshot).toMatchObject({ de: { ...pair().de, title: `v${REVISION_CAP + 1}`, bodyMarkdown: `body ${REVISION_CAP + 1}` }, en: pair().en });
    expect(full!.snapshot.de.publishedAt).toBeInstanceOf(Date);
    expect(await s.getRevision('about', 'nope')).toBeNull();
    expect(await s.getRevision('other', revs[0]!.id)).toBeNull();
  });
});

describe('rows a page save does not write keep their stored images (#726 review)', () => {
  const photo = 'https://img/g/override';
  // The retained occurrence override sends this already canonical line down the field-merge path.
  const body = `~~~gallery\n${photo} | caption-override=""\n~~~`;
  const legacy = JSON.parse(JSON.stringify({ [photo]: { width: 30, height: 20, alt: null, caption: null } })) as PagePair['de']['images'];
  const canonical = { [photo]: { width: 30, height: 20 } };

  /** Simulates rows persisted before #726: both normalizers are bypassed for the seed save only. */
  async function seeded(language = memoryLanguageStore()) {
    const store = memoryPageStore(language, { imageOrigin: 'https://img' });
    const canonicalize = vi.spyOn(bodyContent, 'canonicalImagesMap').mockImplementation((images) => images as Record<string, ImageMeta>);
    const gallery = vi.spyOn(bodyContent, 'normalizeGalleryFences').mockImplementation(async (bodyMarkdown, images) => ({ bodyMarkdown, images, galleryWarnings: [] }));
    try {
      await store.save({ key: 'contact',
        de: { locale: 'de', title: 'Kontakt', bodyMarkdown: body, images: legacy },
        en: { locale: 'en', title: 'Contact', bodyMarkdown: body, images: legacy } });
    } finally { canonicalize.mockRestore(); gallery.mockRestore(); }
    const stored = await store.get('contact');
    expect(stored.en.images).toStrictEqual(legacy);
    return { store, stored };
  }

  it.each(['disabled', 'omitted'] as const)('keeps a %s locale exactly as stored and converges it on its own save', async (scenario) => {
    const language = memoryLanguageStore();
    const { store, stored } = await seeded(language);
    if (scenario === 'disabled') await language.update({ primary: 'de', locales: ['de'] });
    await store.save({ key: 'contact', de: { ...stored.de, title: 'Kontakt 2' } }, stored.updatedAt ?? undefined);
    const after = await store.get('contact');
    expect(after.de.images).toStrictEqual(canonical);
    expect(after.de.bodyMarkdown).toBe(body);
    expect(after.en).toStrictEqual(stored.en);
    if (scenario === 'disabled') await language.update({ primary: 'de', locales: ['de', 'en'] });
    await store.save({ key: 'contact', en: { ...after.en, title: 'Contact 2' } }, after.updatedAt ?? undefined);
    const converged = await store.get('contact');
    expect(converged.en.images).toStrictEqual(canonical);
    expect(converged.en.bodyMarkdown).toBe(body);
    expect(converged.de).toStrictEqual(after.de);
  });
});
