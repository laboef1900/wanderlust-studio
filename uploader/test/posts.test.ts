import { publishTokens } from './publish-tokens.js';
import { describe, expect, it, vi } from 'vitest';
import { memoryPostStore, normalizeBodyImages, PostError, REVISION_CAP, MAX_SLUG_BYTES, isSafeSlug, snapshotDraftDiffers, validateDraft, validateForPublish, type PostPair } from '../src/posts.js';
import { isCalendarDate } from '../src/calendar-date.js';
import { renderPostToMdx } from '../src/export.js';
import * as bodyContent from '../src/body-content.js';
import { imageUsage } from '../src/media-files.js';
import { REGIONS } from '../src/db.js';
import { regions as siteRegions } from '../../site/src/lib/paths.js';

function pair(overrides: Partial<PostPair> = {}): PostPair {
  const loc = (locale: 'de' | 'en', slug: string, title: string, country: string) => ({
    locale, slug, title, excerpt: 'x', country,
    heroImage: { src: 'https://img/h', width: 768, height: 512, alt: 'a' },
    bodyMarkdown: '## Hi', images: {},
  });
  return {
    translationKey: '', status: 'draft',
    shared: { date: '2024-10-03', countryCode: 'RO', region: 'europe', coordinates: { lat: 44.4, lng: 26.1 } },
    de: loc('de', 'bukarest', 'Bukarest', 'Rumänien'), en: loc('en', 'bucharest', 'Bucharest', 'Romania'),
    ...overrides,
  };
}

describe('Google titles', () => {
  it.each(['de', 'en'] as const)('trims, exports and clears only %s, counting Unicode code points', async (locale) => {
    const store = memoryPostStore();
    const other = locale === 'de' ? 'en' : 'de';
    const input = pair();
    const title = '𐐀'.repeat(120);
    input[locale].seoTitle = `  ${title}  `;
    const saved = await store.upsertDraft(input);
    expect(saved[locale].seoTitle).toBe(title);
    expect(saved[other].seoTitle).toBeUndefined();
    expect(await renderPostToMdx(saved, locale)).toContain(`seoTitle: '${title}'`);
    expect(await renderPostToMdx(saved, other)).not.toContain('seoTitle:');
    expect(await store.titleCandidates(locale)).toContainEqual({ translationKey: saved.translationKey, title: input[locale].title, seoTitle: title });
    saved[locale].seoTitle = '  ';
    const cleared = await store.upsertDraft(saved);
    expect(cleared[locale].seoTitle).toBeUndefined();
    expect(await renderPostToMdx(cleared, locale)).not.toContain('seoTitle:');
  });

  it.each([null, 3, {}, 'x'.repeat(121), 'a\nb', 'a\rb', 'a\u2028b', 'a\u0000b'])('rejects invalid title %j', (seoTitle) => {
    expect(() => validateDraft({ ...pair(), en: { ...pair().en, seoTitle } })).toThrow(/en.seoTitle/);
  });
});

describe('routingCountries', () => {
  it('lists each country with a story of two or more stops once, uppercased, never the placeholder', async () => {
    const store = memoryPostStore();
    const stops = [{ name: 'A', lat: 1, lng: 1 }, { name: 'B', lat: 2, lng: 2 }];
    const save = (key: string, countryCode: string, storyStops?: typeof stops) => store.upsertDraft(pair({
      shared: { date: '2024-10-03', countryCode, region: 'europe', coordinates: { lat: 1, lng: 1 }, ...(storyStops ? { stops: storyStops } : {}) },
      de: { ...pair().de, slug: `de-${key}` }, en: { ...pair().en, slug: `en-${key}` },
    }));
    await save('a', 'mx', stops);
    await save('b', 'CR', stops);
    await save('c', 'CR', stops);
    await save('d', 'DK', stops.slice(0, 1));
    await save('e', 'NL');
    await save('f', 'XX', stops);
    // #705: the placeholder in any letter case, as the pg store compares it.
    await save('g', 'xx', stops);
    expect(await store.routingCountries()).toEqual(['CR', 'MX']);
  });
});

describe('story slug byte bound (#353)', () => {
  it.each(['de', 'en'] as const)('%s accepts 250/251 bytes unchanged and refuses 252/multi-kilobyte input at every save boundary', async (locale) => {
    expect(MAX_SLUG_BYTES).toBe(251);
    for (const length of [250, 251, 252, 8192]) {
      const store = memoryPostStore();
      const input = pair();
      input[locale].slug = 'a'.repeat(length);
      if (length <= MAX_SLUG_BYTES) {
        expect(isSafeSlug(input[locale].slug)).toBe(true);
        expect(() => validateDraft(input)).not.toThrow();
        expect(() => validateForPublish(input)).not.toThrow();
        const saved = await store.upsertDraft(input);
        expect(saved[locale].slug).toBe(input[locale].slug);
        await store.publish(saved.translationKey, await publishTokens(store, saved.translationKey));
        expect((await store.get(saved.translationKey))?.[locale].slug).toBe(input[locale].slug);
      } else {
        const message = `${locale}.slug must be at most 251 ASCII bytes (received ${length})`;
        expect(isSafeSlug(input[locale].slug)).toBe(false);
        expect(() => validateDraft(input)).toThrow(message);
        expect(() => validateForPublish(input)).toThrow(message);
        await expect(store.upsertDraft(input)).rejects.toThrow(message);
        expect(await store.list()).toEqual([]);
        const saved = await store.upsertDraft(pair());
        const revisions = await store.listRevisions(saved.translationKey);
        await expect(store.upsertDraft({ ...input, translationKey: saved.translationKey })).rejects.toThrow(message);
        expect({ ...await store.get(saved.translationKey), galleryWarnings: [] }).toEqual(saved);
        expect(await store.listRevisions(saved.translationKey)).toEqual(revisions);
      }
    }
  });

  it.each(['de', 'en'] as const)('%s keeps the unset draft sentinel but never publishes it', async (locale) => {
    const input = pair();
    input[locale].slug = '';
    expect(() => validateDraft(input)).not.toThrow();
    expect((await memoryPostStore().upsertDraft(input))[locale].slug).toBe('');
    expect(() => validateForPublish(input)).toThrow(`${locale}.slug`);
  });
});

describe('memoryPostStore', () => {
  it('projects committed locales from the snapshot, not the working row', async () => {
    const store = memoryPostStore();
    const saved = await store.upsertDraft(pair());
    const tk = saved.translationKey;
    expect((await store.list()).find((row) => row.translationKey === tk)!.publishedLocales).toEqual({ de: null, en: null });
    await store.publish(tk, await publishTokens(store, tk));
    const published = (await store.list()).find((row) => row.translationKey === tk)!;
    expect(published.publishedLocales.de).toEqual({ slug: 'bukarest', title: 'Bukarest', region: 'europe' });
    expect(published.publishedLocales.en).toEqual({ slug: 'bucharest', title: 'Bucharest', region: 'europe' });
    await store.unpublish(tk);
    expect((await store.list()).find((row) => row.translationKey === tk)!.publishedLocales).toEqual({ de: null, en: null });
  });

  it('compares content, not save timestamps; no-op saves and reverted edits have no pending draft', async () => {
    const store = memoryPostStore();
    const saved = await store.upsertDraft(pair());
    const tk = saved.translationKey;
    await store.publish(tk, await publishTokens(store, tk));
    const original = (await store.get(tk))!;
    const originalFacts = (await store.publicationFacts())[0]!;
    const noOp = await store.upsertDraft(original);
    expect(noOp.updatedAt.getTime()).toBeGreaterThan(original.updatedAt.getTime());
    expect(await store.listRevisions(tk)).toHaveLength(1);
    expect(noOp.publication).toEqual({
      availability: 'available', status: 'published', requestedLocales: ['de', 'en'],
      committedLocales: ['de', 'en'], draftDiffers: false, live: { de: 'unknown', en: 'unknown' },
    });
    const edits: PostPair[] = [
      { ...original, de: { ...original.de, bodyMarkdown: 'Changed body' } },
      { ...original, en: { ...original.en, title: 'Changed title' } },
      { ...original, de: { ...original.de, seoTitle: 'Only the search title changed' } },
      { ...original, shared: { ...original.shared, featured: true } },
      { ...original, shared: { ...original.shared, tags: ['changed'] } },
      { ...original, shared: { ...original.shared, categories: ['changed'] } },
      { ...original, shared: { ...original.shared, scheduledAt: '2027-01-01T00:00:00Z' } },
      { ...original, shared: { ...original.shared, route: 'Changed route' } },
      { ...original, de: { ...original.de, titleImage: original.de.heroImage } },
    ];
    for (const edit of edits) {
      expect((await store.upsertDraft(edit)).publication).toMatchObject({ draftDiffers: true });
      expect((await store.list())[0]?.publication).toMatchObject({ draftDiffers: true });
      expect((await store.publicationFacts())[0]).toMatchObject({ draftDiffers: true, rowDigest: originalFacts.rowDigest });
      expect((await store.upsertDraft(original)).publication).toMatchObject({ draftDiffers: false });
      expect((await store.publicationFacts())[0]).toEqual(originalFacts);
    }
    // Comments are live configuration, not a published snapshot field.
    expect((await store.upsertDraft({ ...original, shared: { ...original.shared, commentsEnabled: false } })).publication)
      .toMatchObject({ draftDiffers: false });
    expect(originalFacts.rowDigest).toEqual({ de: expect.stringMatching(/^[a-f0-9]{64}$/), en: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(noOp).not.toHaveProperty('rowDigest');
    expect(noOp.publication).not.toHaveProperty('rowDigest');
  });

  it('uses JSON content identity and legacy absence defaults in the memory comparison', () => {
    const legacy = { title: 'Story', images: { photo: { width: 800, height: 600 } }, track: { version: 1 } };
    const current = { images: { photo: { height: 600, width: 800 } }, title: 'Story',
      title_image: null, seo_title: null, featured: false, categories: [], tags: [], scheduled_at: null };
    expect(snapshotDraftDiffers(legacy, current)).toBe(false);
    for (const delta of [{ seo_title: 'New title' }, { featured: true }, { title_image: { src: 'photo' } }, { categories: ['a'] }, { tags: ['b'] }, { scheduled_at: '2027-01-01' }]) {
      expect(snapshotDraftDiffers(legacy, { ...current, ...delta })).toBe(true);
    }
    expect(snapshotDraftDiffers({ ...current, featured: true }, current)).toBe(true);
  });

  it('compares replacing and removing the stored route content', async () => {
    const store = memoryPostStore();
    const input = pair(); input.shared.route = 'Original route';
    const saved = await store.upsertDraft(input);
    await store.publish(saved.translationKey, await publishTokens(store, saved.translationKey));
    for (const route of ['Replacement route', undefined]) {
      expect((await store.upsertDraft({ ...saved, shared: { ...saved.shared, route } })).publication).toMatchObject({ draftDiffers: true });
    }
    await store.publish(saved.translationKey, await publishTokens(store, saved.translationKey));
    expect((await store.publicationFacts())[0]?.draftDiffers).toBe(false);
  });

  it('keeps title images independent and protects the published banner after a draft removal', async () => {
    const store = memoryPostStore();
    const input = pair();
    const titleImage = { src: 'https://img/title', width: 2400, height: 800, alt: 'Panorama',
      format: 'jpeg' as const, focus: { x: 30, y: 70 } };
    input.de.titleImage = titleImage;
    const saved = await store.upsertDraft(input);
    expect((await store.get(saved.translationKey))?.de.titleImage).toEqual(titleImage);
    expect(saved.en.titleImage).toBeUndefined();
    expect(saved.de.heroImage).toEqual(input.de.heroImage);
    expect((await renderPostToMdx(saved, 'de'))).toContain("titleImage:\n  src: 'https://img/title'\n  width: 2400\n  height: 800\n  alt: 'Panorama'\n  format: jpeg\n  focus: { x: 30, y: 70 }");
    await store.publish(saved.translationKey, await publishTokens(store, saved.translationKey));
    delete saved.de.titleImage;
    await store.upsertDraft(saved);
    expect((await store.get(saved.translationKey))?.de.titleImage).toBeUndefined();
    expect(imageUsage(titleImage.src, await store.usageRows(), [])).toMatchObject([
      { key: saved.translationKey, working: false, published: true },
    ]);
    const revisions = await store.listRevisions(saved.translationKey);
    if (!revisions[0]) throw new Error('missing revision for overwritten title image');
    expect((await store.getRevision(saved.translationKey, revisions[0].id))?.snapshot.de.titleImage).toEqual(titleImage);
    await store.publish(saved.translationKey, await publishTokens(store, saved.translationKey));
    expect(imageUsage(titleImage.src, await store.usageRows(), [])).toEqual([]);
  });

  it.each([
    { width: 0 }, { height: -1 }, { src: 'javascript:alert(1)' },
    { src: 'https://user:pass@example.com/title' }, { format: 'gif' },
    { focus: { x: 101, y: 50 } }, { alt: 12 },
  ])('rejects malformed selected title images at the store boundary: %j', async (invalid) => {
    const input = pair();
    input.de.titleImage = { src: 'https://img/title', width: 2000, height: 700, alt: 'View', ...invalid } as never;
    await expect(memoryPostStore().upsertDraft(input)).rejects.toThrow(/titleImage/);
  });

  it('allows drafting banner alt text but refuses publishing until it is supplied', async () => {
    const input = pair();
    input.de.titleImage = { src: 'https://img/title', width: 2000, height: 700, alt: '' };
    const saved = await memoryPostStore().upsertDraft(input);
    expect(() => validateForPublish(saved)).toThrow(/titleImage.alt/);
    saved.de.titleImage!.alt = 'Mountain panorama';
    expect(() => validateForPublish(saved)).not.toThrow();
  });

  it('creates a pair with a generated translationKey and lists it', async () => {
    const s = memoryPostStore();
    const created = await s.upsertDraft(pair());
    expect(created.translationKey).toMatch(/.+/);
    const list = await s.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ title: 'Bukarest', slugs: { de: 'bukarest', en: 'bucharest' }, status: 'draft' });
  });

  it('list summaries carry the hero, trip date, country and region for the list UI', async () => {
    const s = memoryPostStore();
    const created = await s.upsertDraft(pair());
    const [summary] = await s.list();
    expect(summary).toMatchObject({
      translationKey: created.translationKey,
      heroSrc: 'https://img/h', heroWidth: 768,
      date: '2024-10-03', country: 'Rumänien', region: 'europe',
    });
  });

  it('list summaries preserve a JPEG-only hero marker for admin thumbnails', async () => {
    const s = memoryPostStore();
    const p = pair();
    p.de.heroImage = { ...p.de.heroImage, format: 'jpeg' };
    await s.upsertDraft(p);
    expect((await s.list())[0]).toMatchObject({
      heroSrc: 'https://img/h',
      heroWidth: 768,
      heroFormat: 'jpeg',
    });
  });

  it('list falls back to the EN hero when the DE row still has the empty-src placeholder', async () => {
    const s = memoryPostStore();
    const p = pair();
    p.de.heroImage = { src: '', width: 0, height: 0, alt: '' };
    p.en.heroImage = { src: 'https://img/en-hero', width: 800, height: 600, alt: 'a' };
    await s.upsertDraft(p);
    expect((await s.list())[0]).toMatchObject({ heroSrc: 'https://img/en-hero', heroWidth: 800 });
  });

  it('get returns the full pair; update preserves the key', async () => {
    const s = memoryPostStore();
    const created = await s.upsertDraft(pair());
    const updated = await s.upsertDraft({ ...created, de: { ...created.de, title: 'Bukarest 2' } });
    expect(updated.translationKey).toBe(created.translationKey);
    expect((await s.get(created.translationKey))?.de.title).toBe('Bukarest 2');
  });

  it('publish flips both rows to published', async () => {
    const s = memoryPostStore();
    const c = await s.upsertDraft(pair());
    await s.publish(c.translationKey, await publishTokens(s, c.translationKey));
    expect((await s.get(c.translationKey))?.status).toBe('published');
  });

  // Issue #119: the write-DE-first workflow saves with en.slug '' — the second
  // such draft used to fail with duplicate_slug because '' counted as taken.
  it('two DE-first drafts with an unset EN slug coexist; a real EN slug is still unique', async () => {
    const s = memoryPostStore();
    const enUnset = (title: string, deSlug: string) => pair({
      de: { ...pair().de, slug: deSlug, title }, en: { ...pair().en, slug: '', title: '', bodyMarkdown: '' },
    });
    const a = await s.upsertDraft(enUnset('A', 'a'));
    const b = await s.upsertDraft(enUnset('B', 'b'));
    expect(a.translationKey).not.toBe(b.translationKey);
    expect((await s.list()).map((p) => p.slugs.en)).toEqual(['', '']);
    // filling in the EN slug on one draft still collides with an existing real slug
    await s.upsertDraft({ ...a, en: { ...a.en, slug: 'shared' } });
    await expect(s.upsertDraft({ ...b, en: { ...b.en, slug: 'shared' } })).rejects.toMatchObject({ code: 'duplicate_slug' });
    // publishing a draft whose EN slug is still unset is refused
    expect(() => validateForPublish(enUnset('C', 'c'))).toThrow(PostError);
  });

  it('a new draft and a fresh publish report no unpublished changes', async () => {
    const s = memoryPostStore();
    const c = await s.upsertDraft(pair());
    expect(c.publication).toMatchObject({ availability: 'available', draftDiffers: false });
    expect((await s.list())[0]?.publication).toMatchObject({ availability: 'available', draftDiffers: false });
    await s.publish(c.translationKey, await publishTokens(s, c.translationKey));
    expect((await s.get(c.translationKey))?.publication).toMatchObject({ availability: 'available', draftDiffers: false });
    expect((await s.list())[0]?.publication).toMatchObject({ availability: 'available', draftDiffers: false });
  });

  it('a draft save over a published post keeps it published but flags unpublished changes', async () => {
    const s = memoryPostStore();
    const c = await s.upsertDraft(pair());
    await s.publish(c.translationKey, await publishTokens(s, c.translationKey));
    const saved = await s.upsertDraft({ ...c, de: { ...c.de, bodyMarkdown: '## edited' } });
    expect(saved.status).toBe('published');
    expect(saved.publication).toMatchObject({ availability: 'available', draftDiffers: true });
    const got = await s.get(c.translationKey);
    expect(got?.de.bodyMarkdown).toBe('## edited'); // editor sees the working copy
    expect(got?.publication).toMatchObject({ availability: 'available', draftDiffers: true });
    expect((await s.list())[0]?.publication).toMatchObject({ availability: 'available', draftDiffers: true });
  });

  it('re-publish picks up the newest working copy and clears the flag', async () => {
    const s = memoryPostStore();
    const c = await s.upsertDraft(pair());
    await s.publish(c.translationKey, await publishTokens(s, c.translationKey));
    await s.upsertDraft({ ...c, de: { ...c.de, bodyMarkdown: '## edited' } });
    await s.publish(c.translationKey, await publishTokens(s, c.translationKey));
    const got = await s.get(c.translationKey);
    expect(got?.de.bodyMarkdown).toBe('## edited');
    expect(got?.publication).toMatchObject({ availability: 'available', draftDiffers: false });
    expect((await s.list())[0]?.publication).toMatchObject({ availability: 'available', draftDiffers: false });
  });

  it('rejects changing a slug once published', async () => {
    const s = memoryPostStore();
    const c = await s.upsertDraft(pair());
    await s.publish(c.translationKey, await publishTokens(s, c.translationKey));
    await expect(s.upsertDraft({ ...c, status: 'published', de: { ...c.de, slug: 'renamed' } }))
      .rejects.toBeInstanceOf(PostError);
  });

  it('rejects a duplicate (locale, slug) across posts', async () => {
    const s = memoryPostStore();
    await s.upsertDraft(pair());
    await expect(s.upsertDraft(pair({ de: { ...pair().de, slug: 'bukarest' }, en: { ...pair().en, slug: 'other' } })))
      .rejects.toBeInstanceOf(PostError);
  });

  it('round-trips stops through upsertDraft and get', async () => {
    const s = memoryPostStore();
    const stops = [{ name: 'Athen', lat: 37.98, lng: 23.73 }, { name: 'Rhodos', lat: 36.43, lng: 28.22 }];
    const created = await s.upsertDraft(pair({ shared: { ...pair().shared, stops } }));
    expect((await s.get(created.translationKey))?.shared.stops).toEqual(stops);
  });

  it('a subsequent upsertDraft without stops removes them (full-replace contract)', async () => {
    // @ai-warning The store replaces shared wholesale — a client that loads a post
    // but omits stops on save wipes them (issue #25). The editor must round-trip stops.
    const s = memoryPostStore();
    const stops = [{ name: 'Athen', lat: 37.98, lng: 23.73 }];
    const created = await s.upsertDraft(pair({ shared: { ...pair().shared, stops } }));
    await s.upsertDraft({ ...created, shared: { ...pair().shared } });
    expect((await s.get(created.translationKey))?.shared.stops).toBeUndefined();
  });

  it('unpublish returns its new token for the next save without acknowledging later writes', async () => {
    const s = memoryPostStore();
    const c = await s.upsertDraft(pair());
    const published = await s.publish(c.translationKey, await publishTokens(s, c.translationKey));
    const unpublished = await s.unpublish(c.translationKey);
    expect(unpublished.previousUpdatedAt).toEqual(published.updatedAt);
    expect(unpublished.updatedAt.getTime()).toBeGreaterThan(published.updatedAt.getTime());
    expect(await s.get(c.translationKey)).toMatchObject({ status: 'draft', updatedAt: unpublished.updatedAt });
    const saved = await s.upsertDraft({ ...c, de: { ...c.de, title: 'After unpublish' } }, unpublished.updatedAt);
    expect(saved.de.title).toBe('After unpublish');
    expect(saved.updatedAt.getTime()).toBeGreaterThan(unpublished.updatedAt.getTime());
    await expect(s.upsertDraft(c, unpublished.updatedAt)).rejects.toMatchObject({ code: 'conflict' });
  });

  it('unpublish retains the per-row publication slug lock', async () => {
    const s = memoryPostStore();
    const c = await s.upsertDraft(pair());
    await s.publish(c.translationKey, await publishTokens(s, c.translationKey));
    await s.unpublish(c.translationKey);
    await expect(s.upsertDraft({ ...c, de: { ...c.de, slug: 'renamed' } })).rejects.toMatchObject({ code: 'slug_locked' });
    expect((await s.get(c.translationKey))?.de.slug).toBe(c.de.slug);
  });

  it('renaming a draft slug frees the old slug for another pair', async () => {
    const s = memoryPostStore();
    const c = await s.upsertDraft(pair());
    const renamed = await s.upsertDraft({ ...c, de: { ...c.de, slug: 'renamed-de' } });
    expect(renamed.de.slug).toBe('renamed-de');
    expect((await s.get(c.translationKey))?.de.slug).toBe('renamed-de');
    expect(await s.list()).toHaveLength(1);
    // the abandoned slug is no longer squatted by the renamed pair
    const other = await s.upsertDraft(pair({ en: { ...pair().en, slug: 'other-en' } }));
    expect(other.de.slug).toBe('bukarest');
    expect(other.translationKey).not.toBe(c.translationKey);
  });

  it('remove deletes the pair and frees its slugs for reuse', async () => {
    const s = memoryPostStore();
    const c = await s.upsertDraft(pair());
    await s.publish(c.translationKey, await publishTokens(s, c.translationKey));
    await expect(s.remove(c.translationKey)).resolves.toEqual({ wasPublished: true });
    expect(await s.get(c.translationKey)).toBeNull();
    expect(await s.list()).toHaveLength(0);
    // the slug-squatting fix: a fresh draft may take the freed slugs
    const reused = await s.upsertDraft(pair());
    expect(reused.de.slug).toBe('bukarest');
    expect(reused.translationKey).not.toBe(c.translationKey);
  });

  it('does not count a retained snapshot after unpublishing as a public deletion', async () => {
    const s = memoryPostStore();
    const { translationKey } = await s.upsertDraft(pair());
    await s.publish(translationKey, await publishTokens(s, translationKey));
    await s.unpublish(translationKey);
    await expect(s.remove(translationKey)).resolves.toEqual({ wasPublished: false });
  });

  it('remove and unpublish reject an unknown key with PostError', async () => {
    const s = memoryPostStore();
    await expect(s.remove('nope')).rejects.toBeInstanceOf(PostError);
    await expect(s.unpublish('nope')).rejects.toBeInstanceOf(PostError);
  });

  // #121: a post is a draft or published — nothing else exists, so the stats
  // carry exactly those two buckets (a "scheduled" count that can never be
  // non-zero is a lie to the dashboard).
  it('getCmsStats counts pairs as draft or published and nothing else', async () => {
    const s = memoryPostStore();
    const a = await s.upsertDraft(pair());
    await s.publish(a.translationKey, await publishTokens(s, a.translationKey));
    await s.upsertDraft(pair({ de: { ...pair().de, slug: 'b-de' }, en: { ...pair().en, slug: 'b-en' }, shared: { ...pair().shared, categories: ['City'], tags: ['x', 'y'] } }));
    expect(await s.getCmsStats!()).toEqual({ totalPosts: 2, draftPosts: 1, publishedPosts: 1, totalCategories: 1, totalTags: 2 });
  });

  it('list reports whether the secondary body has been started', async () => {
    const s = memoryPostStore();
    const withEn = await s.upsertDraft(pair());
    const withoutEn = await s.upsertDraft(pair({
      de: { ...pair().de, slug: 'other-de' },
      en: { ...pair().en, slug: 'other-en', bodyMarkdown: '   ' },
    }));
    const list = await s.list();
    expect(list.find((p) => p.translationKey === withEn.translationKey)?.secondaryStatus).toBe('started');
    expect(list.find((p) => p.translationKey === withoutEn.translationKey)?.secondaryStatus).toBe('empty');
  });

  it('usageRows returns one row per stored locale with the referencing fields', async () => {
    const s = memoryPostStore();
    const created = await s.upsertDraft(pair());
    const rows = await s.usageRows();
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.translationKey)).toEqual([created.translationKey, created.translationKey]);
    expect(rows[0]).toMatchObject({
      source: 'working',
      slug: 'bukarest',
      title: 'Bukarest',
      heroImage: { src: 'https://img/h' },
      bodyMarkdown: '## Hi',
      images: {},
    });
  });

  // #115: the published snapshot is what the blog serves, so it must count as
  // usage even after a draft save replaced the photo in the working copy.
  it('usageRows adds published-snapshot rows that keep referencing a swapped-out photo', async () => {
    const s = memoryPostStore();
    const created = await s.upsertDraft(pair());
    expect((await s.usageRows()).filter((r) => r.source === 'published')).toHaveLength(0);
    await s.publish(created.translationKey, await publishTokens(s, created.translationKey));
    await s.upsertDraft({
      ...pair(), translationKey: created.translationKey, status: 'published',
      de: { ...pair().de, heroImage: { src: 'https://img/new', width: 1, height: 1, alt: 'n' } },
    });
    const rows = await s.usageRows();
    expect(rows).toHaveLength(4);
    const de = rows.filter((r) => r.locale === 'de').map((r) => [r.source, r.slug, r.heroImage.src]);
    expect(de).toEqual([['working', 'bukarest', 'https://img/new'], ['published', 'bukarest', 'https://img/h']]);
    // Unpublishing drops the snapshot rows: nothing serves the post any more.
    await s.unpublish(created.translationKey);
    expect((await s.usageRows()).filter((r) => r.source === 'published')).toHaveLength(0);
  });
});

// Issue #87: country and keyFacts are per-locale prose (the DB column was
// always per-row), but the app layer used to funnel both through one
// PostShared.country/.keyFacts value — so the second writeLocale() call in
// upsertDraft silently overwrote the first locale's value with the second's,
// and a save always left both rows holding whichever locale saved last. This
// suite pins the fix: PostLocale carries its own country/keyFacts, and a save
// followed by a reload must return each locale's OWN value, not the other's.
describe('country and keyFacts are per-locale (issue #87)', () => {
  it('round-trips different DE and EN country through save and reload', async () => {
    const s = memoryPostStore();
    const created = await s.upsertDraft(pair({
      de: { ...pair().de, country: 'Rumänien' },
      en: { ...pair().en, country: 'Romania' },
    }));
    const reloaded = await s.get(created.translationKey);
    expect(reloaded?.de.country).toBe('Rumänien');
    expect(reloaded?.en.country).toBe('Romania');
  });

  it('round-trips different DE and EN key facts through save and reload', async () => {
    const s = memoryPostStore();
    const created = await s.upsertDraft(pair({
      de: { ...pair().de, keyFacts: { Einwohner: '19 Millionen' } },
      en: { ...pair().en, keyFacts: { Population: '19 million' } },
    }));
    const reloaded = await s.get(created.translationKey);
    expect(reloaded?.de.keyFacts).toEqual({ Einwohner: '19 Millionen' });
    expect(reloaded?.en.keyFacts).toEqual({ Population: '19 million' });
  });

  it('list summary prefers the DE country, falling back to EN when DE is blank', async () => {
    const s = memoryPostStore();
    const withDe = await s.upsertDraft(pair({
      de: { ...pair().de, country: 'Rumänien' }, en: { ...pair().en, country: 'Romania' },
    }));
    const deBlank = await s.upsertDraft(pair({
      de: { ...pair().de, slug: 'other-de', country: '' }, en: { ...pair().en, slug: 'other-en', country: 'Iceland' },
    }));
    const list = await s.list();
    expect(list.find((p) => p.translationKey === withDe.translationKey)?.country).toBe('Rumänien');
    expect(list.find((p) => p.translationKey === deBlank.translationKey)?.country).toBe('Iceland');
  });

  it('re-saving one locale does not clobber the other locale\'s country (the original bug)', async () => {
    const s = memoryPostStore();
    const created = await s.upsertDraft(pair({
      de: { ...pair().de, country: 'Rumänien' }, en: { ...pair().en, country: 'Romania' },
    }));
    // A second save that only touches the DE body must not disturb EN's country.
    const resaved = await s.upsertDraft({ ...created, de: { ...created.de, bodyMarkdown: '## edited' } });
    expect(resaved.de.country).toBe('Rumänien');
    expect(resaved.en.country).toBe('Romania');
  });
});

// The homepage cover flag is SHARED (not per-locale, #87's rule) and optional
// on the way in: the WXR importer and any pre-flag client send a `shared`
// without it. What the stores must agree on is the value a reader sees back —
// a real boolean, false when the payload omitted the key. The pg half of this
// contract (both locale rows, and the published snapshot) lives in
// pg.integration.test.ts, which skips without TEST_DATABASE_URL.
describe('featured: the homepage cover flag', () => {
  it('defaults to false when the payload omits it (the importer/older-client path)', async () => {
    const s = memoryPostStore();
    const p = pair();
    expect('featured' in p.shared).toBe(false);
    const created = await s.upsertDraft(p);
    expect(created.shared.featured).toBe(false);
    expect((await s.get(created.translationKey))?.shared.featured).toBe(false);
  });

  it('round-trips true and can be cleared again by a later save', async () => {
    const s = memoryPostStore();
    const created = await s.upsertDraft(pair({ shared: { ...pair().shared, featured: true } }));
    expect((await s.get(created.translationKey))?.shared.featured).toBe(true);
    const cleared = await s.upsertDraft({ ...created, shared: { ...created.shared, featured: false } });
    expect(cleared.shared.featured).toBe(false);
    expect((await s.get(created.translationKey))?.shared.featured).toBe(false);
  });

  it('flagging one post leaves another flagged post alone (no uniqueness, no cross-post write)', async () => {
    const s = memoryPostStore();
    const first = await s.upsertDraft(pair({ shared: { ...pair().shared, featured: true } }));
    const second = await s.upsertDraft(pair({
      de: { ...pair().de, slug: 'other-de' }, en: { ...pair().en, slug: 'other-en' },
      shared: { ...pair().shared, featured: true },
    }));
    expect((await s.get(first.translationKey))?.shared.featured).toBe(true);
    expect((await s.get(second.translationKey))?.shared.featured).toBe(true);
  });

  it('validateDraft rejects a non-boolean instead of coercing it', () => {
    const draft = { shared: { featured: 'true' }, de: { title: 'T' }, en: {} };
    expect(() => validateDraft(draft)).toThrow(/shared.featured must be a boolean/);
    expect(() => validateDraft({ ...draft, shared: { featured: true } })).not.toThrow();
    expect(() => validateDraft({ ...draft, shared: {} })).not.toThrow();
  });
});

describe('memoryPostStore optimistic concurrency', () => {
  it('get() and upsertDraft() return the stored updatedAt', async () => {
    const s = memoryPostStore();
    const created = await s.upsertDraft(pair());
    expect(created.updatedAt).toBeInstanceOf(Date);
    expect((await s.get(created.translationKey))?.updatedAt.getTime()).toBe(created.updatedAt.getTime());
  });

  it('accepts a save echoing the current updatedAt, and one without any', async () => {
    const s = memoryPostStore();
    const created = await s.upsertDraft(pair());
    const fresh = await s.get(created.translationKey);
    await expect(s.upsertDraft({ ...created, de: { ...created.de, title: 'A' } }, fresh!.updatedAt)).resolves.toBeTruthy();
    // No baseUpdatedAt → check skipped (POST-create and WP-importer back-compat).
    await expect(s.upsertDraft({ ...created, de: { ...created.de, title: 'B' } })).resolves.toBeTruthy();
  });

  it('rejects a stale save with PostError code "conflict" and stores nothing', async () => {
    const s = memoryPostStore();
    const created = await s.upsertDraft(pair());
    const stale = new Date(created.updatedAt.getTime() - 60_000);
    const attempt = () => s.upsertDraft({ ...created, de: { ...created.de, title: 'stale tab' } }, stale);
    await expect(attempt()).rejects.toBeInstanceOf(PostError);
    await expect(attempt()).rejects.toMatchObject({ code: 'conflict' });
    expect((await s.get(created.translationKey))?.de.title).toBe('Bukarest');
    // The check runs BEFORE the snapshot: a rejected save must record no revision.
    expect(await s.listRevisions(created.translationKey)).toHaveLength(0);
  });

  it('detects the two-tab scenario: B saves first, then stale A is rejected', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-07-05T10:00:00Z'));
      const s = memoryPostStore();
      const created = await s.upsertDraft(pair());
      const tabA = (await s.get(created.translationKey))!;
      vi.setSystemTime(new Date('2026-07-05T10:01:00Z'));
      // Tab B saves against a fresh copy — fine.
      await s.upsertDraft({ ...created, de: { ...created.de, title: 'Tab B' } }, tabA.updatedAt);
      // Tab A still holds the old updatedAt — its save must not clobber B's.
      await expect(s.upsertDraft({ ...created, de: { ...created.de, title: 'Tab A' } }, tabA.updatedAt))
        .rejects.toMatchObject({ code: 'conflict' });
      expect((await s.get(created.translationKey))?.de.title).toBe('Tab B');
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses a stale save after the pair has been deleted', async () => {
    const s = memoryPostStore();
    const saved = await s.upsertDraft(pair());
    await s.remove(saved.translationKey);
    await expect(s.upsertDraft(saved, saved.updatedAt)).rejects.toMatchObject({ code: 'not_found' });
    expect(await s.get(saved.translationKey)).toBeNull();
  });
});

describe('memoryPostStore revisions', () => {
  it('first create records no revision; an overwrite snapshots the pre-save state', async () => {
    const s = memoryPostStore();
    const created = await s.upsertDraft(pair());
    expect(await s.listRevisions(created.translationKey)).toHaveLength(0);
    await s.upsertDraft({ ...created, de: { ...created.de, title: 'Bukarest 2' } });
    const revs = await s.listRevisions(created.translationKey);
    expect(revs).toHaveLength(1);
    expect(revs[0]).toMatchObject({ title: 'Bukarest', status: 'draft' });
    expect(revs[0]!.savedAt).toBeInstanceOf(Date);
    const rev = await s.getRevision(created.translationKey, revs[0]!.id);
    expect(rev?.snapshot.de.title).toBe('Bukarest');
    expect(rev?.snapshot.en.slug).toBe('bucharest');
    expect(rev?.snapshot.shared.date).toBe('2024-10-03');
  });

  it('lists newest first and caps the history per post', async () => {
    const s = memoryPostStore();
    let cur = await s.upsertDraft({ ...pair(), de: { ...pair().de, title: 'v1' } });
    for (let i = 2; i <= REVISION_CAP + 6; i++) {
      cur = await s.upsertDraft({ ...cur, de: { ...cur.de, title: `v${i}` } });
    }
    const revs = await s.listRevisions(cur.translationKey);
    expect(revs).toHaveLength(REVISION_CAP);
    expect(revs[0]!.title).toBe(`v${REVISION_CAP + 5}`); // state before the last save
    expect(revs[REVISION_CAP - 1]!.title).toBe('v6');    // v1–v5 pruned
  });

  it('getRevision returns null for an unknown id', async () => {
    const s = memoryPostStore();
    const created = await s.upsertDraft(pair());
    expect(await s.getRevision(created.translationKey, 'nope')).toBeNull();
  });
});

describe('post validation', () => {
  it('draft requires only a DE title and valid slugs; an empty slug is unset, not invalid', () => {
    // Shown to the author by other clients: a sentence, not a lowercase code.
    expect(() => validateDraft(pair({ de: { ...pair().de, title: '' } }))).toThrow('A German title is required to start a draft.');
    expect(() => validateDraft(pair({ de: { ...pair().de, slug: 'Bad Slug' } }))).toThrow(PostError);
    expect(() => validateDraft(pair({ en: { ...pair().en, slug: ' ' } }))).toThrow(PostError);
    expect(() => validateDraft(pair({ en: { ...pair().en, slug: '' } }))).not.toThrow();
    expect(() => validateDraft(pair())).not.toThrow();
  });
  // Issue #120: validateDraft is the HTTP boundary; shape errors must be
  // PostErrors naming the field, not TypeErrors from dereferencing the body.
  it('draft validation rejects malformed shapes by field and accepts a title-only draft', () => {
    const bad: [unknown, RegExp][] = [
      [null, /must be an object/],
      [{ shared: {}, en: {} }, /^de must be an object/],
      [{ shared: {}, de: { title: ['x'] }, en: {} }, /de\.title must be a string/],
      [{ shared: {}, de: { title: 'T', keyFacts: { a: 1 } }, en: {} }, /de\.keyFacts/],
      [{ shared: {}, de: { title: 'T' }, en: { images: [] } }, /en\.images must be an object/],
      [{ shared: { tags: [1] }, de: { title: 'T' }, en: {} }, /shared\.tags/],
      [{ shared: { date: '2024-13-45' }, de: { title: 'T' }, en: {} }, /shared\.date/],
      [{ shared: { scheduledAt: 5 }, de: { title: 'T' }, en: {} }, /shared\.scheduledAt/],
    ];
    for (const [payload, msg] of bad) expect(() => validateDraft(payload), JSON.stringify(payload)).toThrow(msg);
    expect(() => validateDraft({ shared: {}, de: { title: 'T' }, en: {} })).not.toThrow();
    // blank shared fields (the editor omits or sends '') and a null scheduledAt are fine
    expect(() => validateDraft({ shared: { date: '', countryCode: '', region: '', scheduledAt: null }, de: { title: 'T' }, en: {} })).not.toThrow();
  });
  it('isCalendarDate is the proleptic Gregorian calendar over years 0001-9999, with no normalization', () => {
    for (const d of ['2024-02-29', '2000-02-29', '0004-02-29', '0001-01-01', '9999-12-31', '2026-04-30']) expect(isCalendarDate(d), d).toBe(true);
    for (const d of ['2025-02-29', '1900-02-29', '0100-02-29', '2026-02-30', '2026-04-31', '0000-01-01', '2026-00-10', '2026-13-01', '2026-01-00', '2026-1-01', ' 2026-01-01', '2026-01-01T00:00']) expect(isCalendarDate(d), d).toBe(false);
  });
  it('validateDraft names the impossible date and the malformed shape differently', () => {
    const draft = (shared: Record<string, unknown>) => ({ shared, de: { title: 'T' }, en: {} });
    expect(() => validateDraft(draft({ date: '2025-02-29' }))).toThrow('shared.date must be a real calendar date (YYYY-MM-DD)');
    expect(() => validateDraft(draft({ date: '3.10.2024' }))).toThrow('shared.date must be YYYY-MM-DD');
    expect(() => validateDraft(draft({ date: '2024-02-29' }))).not.toThrow();
  });
  it('validateDraft checks the YYYY-MM-DD prefix of scheduledAt only, leaving other accepted forms', () => {
    const draft = (scheduledAt: string) => ({ shared: { scheduledAt }, de: { title: 'T' }, en: {} });
    expect(() => validateDraft(draft('2026-02-30T10:00:00Z'))).toThrow(/shared\.scheduledAt/);
    expect(() => validateDraft(draft('2026-02-28T10:00:00Z'))).not.toThrow();
    expect(() => validateDraft(draft('Mar 3, 2027 10:00 UTC'))).not.toThrow();
  });
  it.each(['0001-01-01', '0004-02-29', '0099-12-31', '0100-01-01', '0999-06-15', '9999-12-31'])('memory store round-trips %s create to read to unchanged update', async (date) => {
    const store = memoryPostStore();
    const created = await store.upsertDraft(pair({ shared: { ...pair().shared, date } }));
    const loaded = await store.get(created.translationKey);
    expect(loaded?.shared.date).toBe(date);
    const resaved = await store.upsertDraft({ ...loaded!, translationKey: created.translationKey });
    expect(resaved.shared.date).toBe(date);
  });
  it('publish requires both locales complete and schema-valid', () => {
    expect(() => validateForPublish(pair())).not.toThrow();
    expect(() => validateForPublish(pair({ shared: { ...pair().shared, countryCode: 'ROU' } }))).toThrow(PostError);
    expect(() => validateForPublish(pair({ shared: { ...pair().shared, region: 'mars' as never } }))).toThrow(PostError);
    expect(() => validateForPublish(pair({ en: { ...pair().en, excerpt: '' } }))).toThrow(PostError);
    expect(() => validateForPublish(pair({ de: { ...pair().de, heroImage: { ...pair().de.heroImage, alt: '' } } }))).toThrow(PostError);
    // country is per-locale (issue #87) — each locale needs its own to publish.
    expect(() => validateForPublish(pair({ de: { ...pair().de, country: '' } }))).toThrow(/German: country required/);
    expect(() => validateForPublish(pair({ en: { ...pair().en, country: '' } }))).toThrow(/English: country required/);
  });
  // Spec 2026-10-19-new-regions-design.md: the four new keys are accepted at
  // both boundaries, an unknown one still is not.
  it('accepts every region key at draft and publish, and rejects an unknown one', () => {
    for (const region of ['asia', 'africa', 'oceania', 'antarctica']) {
      expect(() => validateDraft(pair({ shared: { ...pair().shared, region } })), region).not.toThrow();
      expect(() => validateForPublish(pair({ shared: { ...pair().shared, region } })), region).not.toThrow();
    }
    expect(() => validateDraft(pair({ shared: { ...pair().shared, region: 'atlantis' } }))).toThrow(/shared\.region must be one of/);
    expect(() => validateForPublish(pair({ shared: { ...pair().shared, region: 'atlantis' } }))).toThrow(/region must be one of/);
    // Case and spelling are exact: the site's Zod enum would fail the build.
    expect(() => validateForPublish(pair({ shared: { ...pair().shared, region: 'Asia' } }))).toThrow(PostError);
  });
  it('keeps the region set identical to the site, which derives its Zod enum from it', () => {
    // Separate tsconfigs, so the two lists are declared twice; a key only one
    // side knows either fails the build or is unpickable.
    expect([...REGIONS]).toEqual([...siteRegions]);
  });
  it('publish rejects out-of-range coordinates', () => {
    expect(() => validateForPublish(pair({ shared: { ...pair().shared, coordinates: { lat: 91, lng: 0 } } }))).toThrow(/lat/);
    expect(() => validateForPublish(pair({ shared: { ...pair().shared, coordinates: { lat: -91, lng: 0 } } }))).toThrow(/lat/);
    expect(() => validateForPublish(pair({ shared: { ...pair().shared, coordinates: { lat: 0, lng: 181 } } }))).toThrow(/lng/);
    expect(() => validateForPublish(pair({ shared: { ...pair().shared, coordinates: { lat: 0, lng: -181 } } }))).toThrow(/lng/);
    expect(() => validateForPublish(pair({ shared: { ...pair().shared, coordinates: { lat: NaN, lng: 0 } } }))).toThrow(PostError);
    // boundary values are valid
    expect(() => validateForPublish(pair({ shared: { ...pair().shared, coordinates: { lat: -90, lng: 180 } } }))).not.toThrow();
  });
  it('publish accepts valid stops and posts without stops', () => {
    const stops = [{ name: 'Athen', lat: 37.98, lng: 23.73 }, { name: 'Rhodos', lat: 36.43, lng: 28.22 }];
    expect(() => validateForPublish(pair({ shared: { ...pair().shared, stops } }))).not.toThrow();
    // boundary coordinates are valid
    expect(() => validateForPublish(pair({ shared: { ...pair().shared, stops: [{ name: 'Pole', lat: -90, lng: 180 }] } }))).not.toThrow();
    // no stops at all is fine (backward compat)
    expect(() => validateForPublish(pair())).not.toThrow();
  });

  it('publish rejects malformed stops with an index-bearing message', () => {
    const withStops = (stops: unknown) =>
      pair({ shared: { ...pair().shared, stops: stops as never } });
    expect(() => validateForPublish(withStops('nope'))).toThrow(/stops must be an array/);
    expect(() => validateForPublish(withStops([null]))).toThrow(/stops\[0\] must be an object/);
    expect(() => validateForPublish(withStops([{ name: '', lat: 0, lng: 0 }]))).toThrow(/stops\[0\]\.name/);
    expect(() => validateForPublish(withStops([{ name: 'A', lat: 0, lng: 0 }, { name: 'B', lat: 91, lng: 0 }]))).toThrow(/stops\[1\]\.lat/);
    expect(() => validateForPublish(withStops([{ name: 'A', lat: -91, lng: 0 }]))).toThrow(/stops\[0\]\.lat/);
    expect(() => validateForPublish(withStops([{ name: 'A', lat: 0, lng: 181 }]))).toThrow(/stops\[0\]\.lng/);
    expect(() => validateForPublish(withStops([{ name: 'A', lat: 0, lng: -181 }]))).toThrow(/stops\[0\]\.lng/);
    expect(() => validateForPublish(withStops([{ name: 'A', lat: NaN, lng: 0 }]))).toThrow(PostError);
    expect(() => validateForPublish(withStops([{ name: 'A', lat: '37.98', lng: 0 }]))).toThrow(/stops\[0\]\.lat/);
  });

  it('publish throws PostError (not TypeError) when heroImage is missing', () => {
    const noHero = pair({ de: { ...pair().de, heroImage: undefined as never } });
    expect(() => validateForPublish(noHero)).toThrow(PostError);
    expect(() => validateForPublish(noHero)).not.toThrow(TypeError);
  });
});

describe('images-map validation at the store chokepoint', () => {
  // @ai-warning: this MUST be enforced in upsertDraft (draftWithDefaults), not
  // in validateDraft — the WXR importer calls upsertDraft directly and never
  // runs validateDraft, so validation placed there alone leaves every imported
  // post's images map unchecked.
  it('rejects a node-shaped alt (the hastscript markup-injection vector)', async () => {
    const s = memoryPostStore();
    const p = pair();
    p.de.images = {
      'https://img/x/y': { width: 8, height: 6, alt: { type: 'raw', value: '<script>alert(1)</script>' } },
    } as unknown as PostPair['de']['images'];
    await expect(s.upsertDraft(p)).rejects.toThrow(PostError);
    await expect(s.upsertDraft(p)).rejects.toThrow(/de: images.*alt must be a string/);
  });

  it('rejects non-positive-integer dimensions', async () => {
    const s = memoryPostStore();
    const p = pair();
    p.en.images = { 'https://img/x/y': { width: '1;} html{}', height: 6 } } as unknown as PostPair['en']['images'];
    await expect(s.upsertDraft(p)).rejects.toThrow(/en: images.*positive integer/);
  });

  it('validateDraft itself stays untouched — the gate is the store', () => {
    const p = pair();
    p.de.images = { 'https://img/x/y': { width: 0, height: 0 } };
    expect(() => validateDraft(p)).not.toThrow();
  });

  it('accepts alt/caption strings and keeps them', async () => {
    const s = memoryPostStore();
    const p = pair();
    p.de.images = { 'https://img/x/y': { width: 8, height: 6, alt: 'a', caption: 'c' } };
    const saved = await s.upsertDraft(p);
    expect(saved.de.images['https://img/x/y']).toEqual({ width: 8, height: 6, alt: 'a', caption: 'c' });
  });

  it('caps the hero alt at the same chokepoint — a 2 kB suggestion is refused, not saved (#140)', async () => {
    const s = memoryPostStore();
    const p = pair();
    p.en.heroImage = { src: 'https://img/h', width: 800, height: 600, alt: 'x'.repeat(1001) };
    await expect(s.upsertDraft(p)).rejects.toThrow(/en: heroImage.alt must be at most 1000/);
    p.en.heroImage.alt = 'x'.repeat(1000);
    await expect(s.upsertDraft(p)).resolves.toBeTruthy();
  });

  it('rejects a node-shaped hero alt', async () => {
    const s = memoryPostStore();
    const p = pair();
    p.de.heroImage = { src: 'https://img/h', width: 1, height: 1, alt: { type: 'raw', value: '<script>' } } as unknown as PostPair['de']['heroImage'];
    await expect(s.upsertDraft(p)).rejects.toThrow(/de: heroImage.alt must be a string/);
  });
});

describe('gallery fences at the store chokepoint', () => {
  const a = 'https://img/g/a-1a2b3c4d';

  it.each([false, true])('preserves every malformed field atomically with existing images=%s', async (existingImages) => {
    const store = memoryPostStore();
    const fields = [
      String.raw`caption="The \"Old\" Bridge"`, 'caption="Rom | Tag 2"',
      'capton="Tippfehler"', 'alt = "Blick mit Leerzeichen"', "alt='Blick'",
      'caption-override="broken', 'caption-override="valid" | capton="unknown"',
    ];
    const input = pair();
    const lines = fields.map((field, index) => `${a}-${index} | 3000x2000 | alt="😀" | ${field}  `);
    input.de.bodyMarkdown = ['```gallery', ...lines, '```'].join('\r\n');
    input.de.images = existingImages
      ? Object.fromEntries(fields.map((_, index) => [`${a}-${index}`, { width: 8, height: 6, alt: 'Existing', caption: 'Keep' }]))
      : {};
    input.en.bodyMarkdown = `~~~gallery\n${a} | 30x20 | alt="View"\n~~~`;
    const saved = await store.upsertDraft(input);
    expect(saved.de.bodyMarkdown).toBe(input.de.bodyMarkdown);
    expect(saved.de.images).toEqual(input.de.images);
    expect(saved.en.bodyMarkdown).toBe(`~~~gallery\n${a}\n~~~`);
    expect(saved.en.images[a]).toEqual({ width: 30, height: 20, alt: 'View' });
    expect(saved.galleryWarnings).toHaveLength(fields.length);
    expect(saved.galleryWarnings.map(({ locale, line }) => ({ locale, line })))
      .toEqual(fields.map((_, index) => ({ locale: 'de', line: index + 2 })));
    expect(saved.galleryWarnings[0]).toEqual({
      code: 'invalid_gallery_metadata', locale: 'de', line: 2,
      column: lines[0]!.indexOf('caption=') + 1, field: 'caption', reason: 'malformed_field',
    });
    expect(await store.get(saved.translationKey)).not.toHaveProperty('galleryWarnings');
    const again = await store.upsertDraft(saved);
    expect(again.galleryWarnings).toEqual(saved.galleryWarnings);
    expect(await store.get(saved.translationKey)).not.toHaveProperty('galleryWarnings');
    const [revision] = await store.listRevisions(saved.translationKey);
    expect((await store.getRevision(saved.translationKey, revision!.id))!.snapshot).not.toHaveProperty('galleryWarnings');
    const repaired = await store.upsertDraft({ ...again, de: { ...again.de, bodyMarkdown: `~~~gallery\n${a} | 30x20 | caption="The &quot;Old&quot; Bridge"\n~~~` } });
    expect(repaired.galleryWarnings).toEqual([]);
    expect(repaired.de.images[a]?.caption).toBe('The "Old" Bridge');
  });

  it('reports submitted coordinates before multiline BodyImage conversion and retains conflict precedence', async () => {
    const store = memoryPostStore();
    const input = pair();
    const bad = `> ${a} | 30x20 | capton="Wrong"`;
    input.en.bodyMarkdown = `<BodyImage\n src="https://img/body"\n width={30} height={20} alt="View"\n/>\n\n> ~~~gallery extra\n${bad}\n> ~~~`;
    const saved = await store.upsertDraft(input);
    expect(saved.en.bodyMarkdown).toContain('![View](https://img/body)');
    expect(saved.galleryWarnings).toEqual([{
      code: 'invalid_gallery_metadata', locale: 'en', line: 7,
      column: bad.indexOf('capton=') + 1, field: 'unknown', reason: 'unknown_field',
    }]);
    const before = await store.get(saved.translationKey);
    await expect(store.upsertDraft(saved, new Date(0))).rejects.toMatchObject({ code: 'conflict' });
    expect(await store.get(saved.translationKey)).toEqual(before);
    expect(await store.listRevisions(saved.translationKey)).toEqual([]);
    await expect(store.upsertDraft({ ...input, translationKey: '' })).rejects.toMatchObject({ code: 'duplicate_slug' });
  });

  it('lifts per-line metadata into images and bares the fence line', async () => {
    const s = memoryPostStore();
    const p = pair();
    p.de.bodyMarkdown = `Intro\n\n\`\`\`gallery\n${a} | 3000x2000 | alt="Sonnenaufgang" | caption="Tag 3"\n\`\`\``;
    const saved = await s.upsertDraft(p);
    expect(saved.de.bodyMarkdown).toBe(`Intro\n\n\`\`\`gallery\n${a}\n\`\`\``);
    expect(saved.de.images[a]).toEqual({ width: 3000, height: 2000, alt: 'Sonnenaufgang', caption: 'Tag 3' });
  });

  it('is idempotent across a re-save', async () => {
    const s = memoryPostStore();
    const p = pair();
    p.de.bodyMarkdown = `\`\`\`gallery\n${a} | 800x600 | alt="x"\n\`\`\``;
    const first = await s.upsertDraft(p);
    const second = await s.upsertDraft(first);
    expect(second.de.bodyMarkdown).toBe(first.de.bodyMarkdown);
    expect(second.de.images).toEqual(first.de.images);
  });
});

describe('normalizeBodyImages', () => {
  it('normalizes direct-store nested and raw galleries in both locales and round-trips their metadata', async () => {
    const store = memoryPostStore();
    const input = pair();
    const src = 'https://img/gallery/direct';
    input.de.bodyMarkdown = `Intro 😀\r\n\r\n> ~~~gallery extra\r\n> #layout: slider\r\n> ${src} | 30x20 | alt="Blick" | caption=""\r\n> ~~~\r\n\r\nAfter`;
    input.en.bodyMarkdown = `<pre><code class="language-gallery">${src} | 30x20 | alt="" | caption="Day 1"\n</code></pre>`;
    input.de.images = { 'https://img/unrelated': { width: 5, height: 4, alt: 'Keep' } };
    const before = structuredClone(input);
    const saved = await store.upsertDraft(input);
    expect(input).toEqual(before);
    expect(saved.de.bodyMarkdown).toBe(`Intro 😀\r\n\r\n> ~~~gallery extra\r\n> #layout: slider\r\n> ${src}\r\n> ~~~\r\n\r\nAfter`);
    expect(saved.en.bodyMarkdown).toBe(`<pre><code class="language-gallery">${src}\n</code></pre>`);
    expect(saved.de.images[src]).toEqual({ width: 30, height: 20, alt: 'Blick', caption: '' });
    expect(saved.en.images[src]).toEqual({ width: 30, height: 20, alt: '', caption: 'Day 1' });
    expect(saved.de.images['https://img/unrelated']).toEqual(input.de.images['https://img/unrelated']);
    for (const locale of ['de', 'en'] as const) {
      const mdx = await renderPostToMdx(saved, locale);
      const body = mdx.slice(mdx.indexOf('\n---\n') + 6).trim();
      const back = await normalizeBodyImages(body, {});
      expect(back.bodyMarkdown).toBe(saved[locale].bodyMarkdown);
      expect(back.images[src]).toEqual(saved[locale].images[src]);
    }
    expect((await store.upsertDraft(saved)).de.images).toEqual(saved.de.images);
  });

  it('does not save either locale or a revision when later locale analysis fails', async () => {
    const store = memoryPostStore();
    const saved = await store.upsertDraft(pair());
    const input = { ...saved, de: { ...saved.de, bodyMarkdown: '~~~gallery\nhttps://img/new | 30x20\n~~~' }, en: { ...saved.en, bodyMarkdown: 'EN analysis failure' } };
    const before = structuredClone(input);
    const normalize = bodyContent.normalizeGalleryFences;
    const analysis = vi.spyOn(bodyContent, 'normalizeGalleryFences').mockImplementation((body, images) => {
      if (body === input.en.bodyMarkdown) return Promise.reject(new Error('source mapping unavailable'));
      return normalize(body, images);
    });
    try {
      await expect(store.upsertDraft(input)).rejects.toThrow('source mapping unavailable');
      expect(analysis).toHaveBeenCalledWith(input.de.bodyMarkdown, input.de.images);
      const { galleryWarnings, ...stored } = saved;
      expect(galleryWarnings).toEqual([]);
      expect(await store.get(saved.translationKey)).toEqual(stored);
      expect(await store.listRevisions(saved.translationKey)).toEqual([]);
      expect(input).toEqual(before);
    } finally { analysis.mockRestore(); }
  });

  it('converts a JSX-attr <BodyImage> tag to a markdown image and records its dims', async () => {
    const body = 'Intro\n\n<BodyImage src="https://img/x/y" width={1600} height={1067} alt="Gasse" />\n\nMore';
    const out = (await normalizeBodyImages(body, {}));
    expect(out.bodyMarkdown).toBe('Intro\n\n![Gasse](https://img/x/y)\n\nMore');
    expect(out.images).toEqual({ 'https://img/x/y': { width: 1600, height: 1067 } });
  });

  it('preserves JPEG format through BodyImage normalization', async () => {
    const src = 'https://img/x/jpeg';
    const body = `<BodyImage src="${src}" width={1600} height={1067} alt="Gasse" format="jpeg" />`;
    const out = (await normalizeBodyImages(body, {}));
    expect(out.bodyMarkdown).toBe(`![Gasse](${src})`);
    expect(out.images).toEqual({ [src]: { width: 1600, height: 1067, format: 'jpeg' } });
  });

  it('accepts quoted numeric attrs and decodes &quot; in alt (inverse of export escaping)', async () => {
    const body = '<BodyImage src="https://img/a/b" width="1600" height="1067" alt="Die &quot;Gasse&quot;" />';
    const out = (await normalizeBodyImages(body, {}));
    expect(out.bodyMarkdown).toBe('![Die "Gasse"](https://img/a/b)');
    expect(out.images).toEqual({ 'https://img/a/b': { width: 1600, height: 1067 } });
  });

  it('converts a tag without parsable dims but records no images entry', async () => {
    const out = (await normalizeBodyImages('<BodyImage src="https://img/no/dims" alt="x" />', {}));
    expect(out.bodyMarkdown).toBe('![x](https://img/no/dims)');
    expect(out.images).toEqual({});
  });

  it('leaves a src-less tag untouched', async () => {
    const body = 'a <BodyImage alt="broken" /> b';
    const out = (await normalizeBodyImages(body, {}));
    expect(out.bodyMarkdown).toBe(body);
    expect(out.images).toEqual({});
  });

  it('is idempotent: plain/already-normalized markdown passes through byte-identical, existing dims preserved', async () => {
    const existing = { 'https://img/x/y': { width: 800, height: 600 } };
    const body = '## Hi\n\n![Gasse](https://img/x/y)\n';
    const once = (await normalizeBodyImages(body, existing));
    expect(once.bodyMarkdown).toBe(body);
    expect(once.images).toEqual(existing);
    const twice = (await normalizeBodyImages(once.bodyMarkdown, once.images));
    expect(twice).toEqual(once);
  });

  it('normalizes on upsertDraft (store chokepoint) and merges into existing images', async () => {
    const s = memoryPostStore();
    const p = pair();
    p.de.images = { 'https://img/pre/existing': { width: 100, height: 50 } };
    p.de.bodyMarkdown = 'Vorher\n\n<BodyImage src="https://img/x/y" width={1600} height={1067} alt="Gasse" />';
    const saved = await s.upsertDraft(p);
    expect(saved.de.bodyMarkdown).not.toContain('<BodyImage');
    expect(saved.de.bodyMarkdown).toContain('![Gasse](https://img/x/y)');
    expect(saved.de.images).toEqual({
      'https://img/pre/existing': { width: 100, height: 50 },
      'https://img/x/y': { width: 1600, height: 1067 },
    });
    // en body had no tags — untouched
    expect(saved.en.bodyMarkdown).toBe('## Hi');
  });

  it('round-trips: MDX export reconstructs the <BodyImage> tag from the normalized pair', async () => {
    const s = memoryPostStore();
    const p = pair();
    p.de.bodyMarkdown = '<BodyImage src="https://img/x/y" width={1600} height={1067} alt="Gasse" />';
    const saved = await s.upsertDraft(p);
    const mdx = (await renderPostToMdx(saved, 'de'));
    expect(mdx).toContain('<BodyImage src="https://img/x/y" width={1600} height={1067} alt="Gasse" />');
  });

  it('escapes brackets when a pasted <BodyImage> alt becomes a Markdown label (#140)', async () => {
    const s = memoryPostStore();
    const p = pair();
    p.de.bodyMarkdown = '<BodyImage src="https://img/x/y" width={16} height={10} alt="Blick [Norwegen]" />';
    const saved = await s.upsertDraft(p);
    expect(saved.de.bodyMarkdown).toBe('![Blick \\[Norwegen\\]](https://img/x/y)');
    expect((await renderPostToMdx(saved, 'de'))).toContain('alt="Blick [Norwegen]"');
  });

  it('converts a tag whose quoted alt contains ">" (legacy exports escaped only quotes)', async () => {
    const body = '<BodyImage src="https://img/x/y" width={1600} height={1067} alt="Blick > Westen" />';
    const out = (await normalizeBodyImages(body, {}));
    expect(out.bodyMarkdown).toBe('![Blick > Westen](https://img/x/y)');
    expect(out.images).toEqual({ 'https://img/x/y': { width: 1600, height: 1067 } });
  });

  it('does not truncate the tag on "/>" inside a quoted alt', async () => {
    const body = 'a <BodyImage src="https://img/x/y" width={16} height={10} alt="x/>y" /> b';
    const out = (await normalizeBodyImages(body, {}));
    expect(out.bodyMarkdown).toBe('a ![x/>y](https://img/x/y) b');
    expect(out.images).toEqual({ 'https://img/x/y': { width: 16, height: 10 } });
  });

  it('decodes &lt; &gt; &amp; in alt and round-trips through the MDX export escaping', async () => {
    const s = memoryPostStore();
    const p = pair();
    const alt = 'Blick <über> das "Tor" & zurück';
    p.de.bodyMarkdown = `![${alt}](https://img/x/y)`;
    p.de.images = { 'https://img/x/y': { width: 1600, height: 1067 } };
    const saved = await s.upsertDraft(p);
    const mdx = (await renderPostToMdx(saved, 'de'));
    expect(mdx).toContain('alt="Blick &lt;über&gt; das &quot;Tor&quot; &amp; zurück"');
    const tag = mdx.match(/<BodyImage[^\n]*\/>/)?.[0] ?? '';
    const back = (await normalizeBodyImages(tag, {}));
    expect(back.bodyMarkdown).toBe(`![${alt}](https://img/x/y)`);
    expect(back.images).toEqual({ 'https://img/x/y': { width: 1600, height: 1067 } });
  });

  it('accepts a multiline tag and the braced src={…} attribute form', async () => {
    const multi = (await normalizeBodyImages('<BodyImage\n  src="https://img/m/l"\n  width={10}\n  height={20}\n  alt="ml"\n/>', {}));
    expect(multi.bodyMarkdown).toBe('![ml](https://img/m/l)');
    expect(multi.images).toEqual({ 'https://img/m/l': { width: 10, height: 20 } });
    const braced = (await normalizeBodyImages('<BodyImage src={https://img/b/r} width={10} height={20} alt="b" />', {}));
    expect(braced.bodyMarkdown).toBe('![b](https://img/b/r)');
    expect(braced.images).toEqual({ 'https://img/b/r': { width: 10, height: 20 } });
  });

  // Gallery-local captions (2026-10-19): a gallery line's text is content.
  // The <BodyImage> pass must not reach into a fence and rewrite a caption
  // that happens to read like a tag or an inline image.
  it('never rewrites image- or tag-like text inside a gallery caption override', async () => {
    const a = 'https://img/g/a';
    const c = 'https://img/g/c';
    const text = `![x](${a}) <BodyImage src={${a}} width={1} height={1} />`;
    const escaped = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    // `c` has no dimensions anywhere, so its line is kept exactly as typed — raw `<` included.
    const typed = `${c} | caption-override="<BodyImage src={${c}} width={5} height={5} />"`;
    const body = `<BodyImage src="${a}" width={10} height={20} alt="out" />\n\n\`\`\`gallery\n`
      + `${a} | 10x20 | caption-override="${text}"\n${typed}\n\`\`\``;
    const out = (await normalizeBodyImages(body, {}));
    expect(out.bodyMarkdown).toBe(`![out](${a})\n\n\`\`\`gallery\n${a} | caption-override="${escaped}"\n${typed}\n\`\`\``);
    expect(out.images).toEqual({ [a]: { width: 10, height: 20 } });
    expect((await normalizeBodyImages(out.bodyMarkdown, out.images))).toEqual(out);
  });

  it('leaves malformed tags untouched rather than truncating (pinned rejected shapes)', async () => {
    const nonSelfClosing = 'a <BodyImage src="https://img/x/y"></BodyImage> b';
    expect((await normalizeBodyImages(nonSelfClosing, {})).bodyMarkdown).toBe(nonSelfClosing);
    const unclosedQuote = 'a <BodyImage src="https://img/x/y" alt="oops /> b';
    expect((await normalizeBodyImages(unclosedQuote, {})).bodyMarkdown).toBe(unclosedQuote);
  });

  it('normalizes the EN locale through the store chokepoint too', async () => {
    const s = memoryPostStore();
    const p = pair();
    p.en.bodyMarkdown = 'Before\n\n<BodyImage src="https://img/e/n" width={10} height={20} alt="en alt" />';
    const saved = await s.upsertDraft(p);
    expect(saved.en.bodyMarkdown).toBe('Before\n\n![en alt](https://img/e/n)');
    expect(saved.en.images).toEqual({ 'https://img/e/n': { width: 10, height: 20 } });
  });
});

describe('upsertDraft fills NOT-NULL defaults on a partial draft', () => {
  it('defaults missing coordinates and heroImage so a partial save cannot NULL a column', async () => {
    const store = memoryPostStore();
    // A payload the editor can produce for an imported draft (coords blanked):
    // coordinates and heroImage omitted entirely.
    const partial = {
      translationKey: '',
      status: 'draft',
      shared: { date: '2024-09-29', countryCode: 'XX', region: 'europe' },
      de: { locale: 'de', slug: 'partial-de', title: 'X', excerpt: '', bodyMarkdown: '', images: {} },
      en: { locale: 'en', slug: 'partial-en', title: 'Y', excerpt: '', bodyMarkdown: '', images: {} },
    } as unknown as PostPair;
    const saved = await store.upsertDraft(partial);
    // #705: the placeholder code and the omitted point are recorded as outstanding.
    expect(saved.shared.coordinates).toEqual({ lat: 0, lng: 0, generated: { v: 1, details: ['countryCode', 'coordinates'] } });
    expect(saved.de.heroImage).toEqual({ src: '', width: 0, height: 0, alt: '' });
    expect(saved.en.heroImage).toEqual({ src: '', width: 0, height: 0, alt: '' });
    // country is a required PostLocale column (NOT NULL) — a partial payload
    // omitting it entirely must default to '' rather than write undefined.
    expect(saved.de.country).toBe('');
    expect(saved.en.country).toBe('');
  });
});

describe('explicit memory publish tokens', () => {
  it('requires the exact reviewed timestamp and a null route version', async () => {
    const store = memoryPostStore();
    const saved = await store.upsertDraft(pair());
    const tk = saved.translationKey;
    const reviewed = await publishTokens(store, tk);
    const { galleryWarnings: _warnings, ...stored } = saved;
    expect(await store.getPublishState(tk)).toMatchObject({ pair: stored, routeVersion: null, language: { primary: 'de', locales: ['de', 'en'] } });
    expect((await store.getPublishedTrack(tk)).track).toBeUndefined();
    for (const tokens of [
      { ...reviewed, baseUpdatedAt: new Date(saved.updatedAt.getTime() + 1) },
      { ...reviewed, baseUpdatedAt: new Date(saved.updatedAt.getTime() - 1) },
      { ...reviewed, baseRouteVersion: '00000000-0000-0000-0000-000000000001' },
      { ...reviewed, baseLanguageUpdatedAt: new Date(reviewed.baseLanguageUpdatedAt.getTime() + 1) },
    ]) await expect(store.publish(tk, tokens)).rejects.toMatchObject({ code: 'conflict' });
    expect((await store.get(tk))!.status).toBe('draft');
    const committed = await store.publish(tk, reviewed);
    expect(committed.updatedAt).toEqual((await store.get(tk))!.updatedAt);
    expect((await store.getPublishedTrack(tk)).track).toBeUndefined();
  });

  it('rechecks tokens under the memory pair mutex rather than publishing a queued edit', async () => {
    const store = memoryPostStore();
    const saved = await store.upsertDraft(pair());
    const tokens = await publishTokens(store, saved.translationKey);
    const saving = store.upsertDraft({ ...saved, de: { ...saved.de, title: 'Concurrent edit' } });
    const publishing = store.publish(saved.translationKey, tokens);
    await saving;
    await expect(publishing).rejects.toMatchObject({ code: 'conflict' });
    expect((await store.get(saved.translationKey))!.status).toBe('draft');
    expect((await store.usageRows()).every((row) => row.source === 'working')).toBe(true);
  });
});
