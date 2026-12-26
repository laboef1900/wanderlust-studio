import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Loader } from 'astro/loaders';
import { classifyRow, postgresTripsLoader, rowToEntryInput } from './postgres-loader';
import { renderMarkdown } from './render-markdown.js';
import { publicTrackSchema, type PublicTrack } from './public-track';
import { publicStopRouteSchema, type PublicStopRoute } from './public-stop-route';
import { storySeoTitleSchema } from './story-seo-title';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PUBLISHED_SNAPSHOT_DIGEST_SQL } from './publication-manifest.js';
import { unified } from 'unified';
import rehypeParse from 'rehype-parse';
import { visit } from 'unist-util-visit';
import { resizeBodyImages, STORY_BODY_SIZES, STORY_OPENING_SIZES } from './body-images.js';
import { splitOpening } from './story-opening.js';

const publicTrack: PublicTrack = {
  version: 1, type: 'MultiLineString', coordinates: [[[1, 2], [3, 4]], [[10, 20], [11, 21]]],
};

// Shared fake-DB state for the mocked `pg` module (hoisted with the mock).
const db = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  media: [] as Record<string, unknown>[],
  sql: [] as string[],
  language: { primary_locale: 'de', enabled_locales: ['de', 'en'] },
}));

// The loader creates its own pool (`loaderPool`, over `pg`), so mock `pg` and act
// like Postgres for exactly the predicates under test: the loader only receives
// rows its own WHERE clause actually selects. Reverting the loader to build
// from the working columns would return the draft-edited/unbackfilled rows
// below and fail the assertions.
vi.mock('pg', () => ({
  default: {
    Pool: class {
      async connect() { return this; }
      release() {}
      async query(sql: string): Promise<{ rows: Record<string, unknown>[] }> {
        db.sql.push(sql);
        if (!/^\s*SELECT\b/.test(sql)) return { rows: [] };
        if (/\bFROM media\b/.test(sql)) return { rows: db.media };
        if (/\bFROM site_language\b/.test(sql)) return { rows: [db.language] };
        let rows = db.rows;
        if (/status\s*=\s*'published'/.test(sql)) rows = rows.filter((r) => r.status === 'published');
        if (/published_snapshot\s+IS\s+NOT\s+NULL/.test(sql)) {
          rows = rows.filter((r) => r.published_snapshot != null);
        }
        return { rows };
      }
      async end(): Promise<void> {
        /* released by the loader's finally */
      }
    },
  },
}));

// pg parses the `date` column to LOCAL midnight — mirror that in the fixture.
const row = {
  translation_key: 'bucharest-2024', locale: 'de' as const, slug: 'reisebericht-4-tage-bukarest',
  title: 'T', date: new Date(2024, 9, 3), country: 'Rumänien', country_code: 'RO', region: 'europe',
  excerpt: 'E', hero_image: { src: 'https://img/h', width: 768, height: 512, alt: 'a' },
  coordinates: { lat: 44.4, lng: 26.1 }, stops: null, route: null, key_facts: { K: 'V' },
  body_markdown: '## Hi', images: {},
};

describe('rowToEntryInput', () => {
  it('retargets the optional title image independently and retains its metadata', () => {
    const title = { src: 'http://localhost:3000/trips/x/title', width: 2400, height: 800,
      alt: 'Panorama', format: 'jpeg' as const, focus: { x: 30, y: 60 } };
    const result = rowToEntryInput({ ...row, title_image: title }, 'https://img');
    expect(result.data.titleImage).toEqual({ ...title, src: 'https://img/trips/x/title' });
    expect(result.data.heroImage).toEqual(row.hero_image);
    expect(rowToEntryInput(row, 'https://img').data.titleImage).toBeUndefined();
    expect(rowToEntryInput({ ...row, title_image: null }, 'https://img').data.titleImage).toBeUndefined();
  });

  it('builds id as `${locale}/${slug}` and camelCase data matching the schema', () => {
    const e = rowToEntryInput(row as never, 'https://img');
    expect(e.id).toBe('de/reisebericht-4-tage-bukarest');
    expect(e.data.translationKey).toBe('bucharest-2024');
    expect(e.data.countryCode).toBe('RO');
    expect(e.data.heroImage).toEqual({ src: 'https://img/h', width: 768, height: 512, alt: 'a' });
    expect(e.data.keyFacts).toEqual({ K: 'V' });
    expect(e.body).toBe('## Hi');
  });

  it('preserves JPEG-only markers on hero and body metadata', () => {
    const jpegRow = {
      ...row,
      hero_image: { ...row.hero_image, format: 'jpeg' as const },
      images: { 'http://localhost:3000/trips/x/body': { width: 1600, height: 1067, format: 'jpeg' as const } },
    };
    const entry = rowToEntryInput(jpegRow, 'https://img.example.com');
    expect(entry.data.heroImage).toMatchObject({ src: 'https://img.example.com/h', format: 'jpeg' });
    expect(entry.images['https://img.example.com/trips/x/body']).toMatchObject({ format: 'jpeg' });
  });

  // The loader now builds from the `published_snapshot` jsonb (issue #20),
  // where `date` arrives as a 'YYYY-MM-DD' string and every value is a plain
  // JSON round-tripped object — the mapping must be identical to a live row.
  it('maps a jsonb published-snapshot shape identically to a live-row shape', () => {
    const snapshot = { ...row, date: '2024-10-03' };
    const live = rowToEntryInput(row as never, 'https://img');
    const snap = rowToEntryInput(snapshot as never, 'https://img');
    expect(snap.id).toBe(live.id);
    expect(snap.data).toEqual(live.data);
    expect(snap.body).toBe(live.body);
    expect(snap.images).toEqual(live.images);
    // jsonb_build_object emits JSON null for absent optionals — they must stay omitted
    expect('stops' in snap.data).toBe(false);
    expect('route' in snap.data).toBe(false);
    // The snapshot's 'YYYY-MM-DD' text parses to LOCAL midnight — the same
    // instant pg produces for a `date` column — so dateLabel (toLocaleDateString
    // without a timeZone) renders the same month in every build timezone.
    expect(snap.data.date).toEqual(new Date(2024, 9, 3));
  });

  it('projects the authored day as dateText and keeps exact years below 100 in data.date', () => {
    expect(rowToEntryInput(row as never, 'https://img').data.dateText).toBe('2024-10-03');
    for (const text of ['0001-01-01', '0004-02-29', '0099-12-31', '0100-01-01', '0999-06-15', '9999-12-31']) {
      const data = rowToEntryInput({ ...row, date: text } as never, 'https://img').data;
      expect(data.dateText).toBe(text);
      expect(`${String(data.date.getFullYear()).padStart(4, '0')}-${String(data.date.getMonth() + 1).padStart(2, '0')}-${String(data.date.getDate()).padStart(2, '0')}`).toBe(text);
    }
    const driver = new Date(2000, 0, 1);
    driver.setFullYear(99, 11, 31);
    expect(rowToEntryInput({ ...row, date: driver } as never, 'https://img').data.dateText).toBe('0099-12-31');
  });

  // `featured` is `z.boolean().optional()` in content.config.ts with NO
  // default, so a false/absent flag must produce no key at all — that is what
  // keeps every pre-flag snapshot valid and every unflagged entry unchanged.
  // A snapshot written before the column existed carries no key either.
  it('emits featured only when the snapshot says true', () => {
    expect('featured' in rowToEntryInput(row as never, 'https://img').data).toBe(false);
    expect('featured' in rowToEntryInput({ ...row, featured: false } as never, 'https://img').data).toBe(false);
    expect(rowToEntryInput({ ...row, featured: true } as never, 'https://img').data.featured).toBe(true);
  });
  it('maps a stored seo_title to seoTitle; null and a missing key stay unset, invalid present values are forwarded to the schema', () => {
    expect(rowToEntryInput({ ...row, seo_title: 'Bukarest in 4 Tagen' } as never, 'https://img').data.seoTitle).toBe('Bukarest in 4 Tagen');
    for (const unset of [row, { ...row, seo_title: null }]) {
      expect(rowToEntryInput(unset as never, 'https://img').data).not.toHaveProperty('seoTitle');
    }
    expect(rowToEntryInput({ ...row, seo_title: '' } as never, 'https://img').data).toHaveProperty('seoTitle', '');
    expect(rowToEntryInput({ ...row, seo_title: 7 } as never, 'https://img').data).toHaveProperty('seoTitle', 7);
  });
  it('passes only the snapshot track to schema validation, without a route default', () => {
    expect(rowToEntryInput({ ...row, track: publicTrack }, 'https://img').data.track).toEqual(publicTrack);
    expect(rowToEntryInput(row, 'https://img').data).not.toHaveProperty('track');
    // Invalid present data must reach the strict schema, not disappear as if absent.
    expect(rowToEntryInput({ ...row, track: null }, 'https://img').data).toHaveProperty('track', null);
  });
  it('passes only the snapshot stop route, keyed apart from the GPX track', () => {
    const stopRoute: PublicStopRoute = { version: 1, runs: [{ kind: 'straight', coordinates: [[1, 2], [3, 4]] }] };
    const data = rowToEntryInput({ ...row, stop_route: stopRoute }, 'https://img').data;
    expect(data.stopRoute).toEqual(stopRoute);
    expect(data).not.toHaveProperty('track');
    expect(rowToEntryInput(row, 'https://img').data).not.toHaveProperty('stopRoute');
  });
});

describe('classifyRow shared loader path', () => {
  it.each(['hero', 'title'] as const)('reports a %s-only use without inventing gallery or inline reach (C3)', async (kind) => {
    const photo = { src: 'http://localhost:3000/trips/photo', width: 1600, height: 1000, alt: 'Local alt' };
    const classified = await classifyRow({
      ...row,
      ...(kind === 'hero' ? { hero_image: photo } : { title_image: photo }),
    }, 'https://img', renderMarkdown);
    expect(classified.gallery).toEqual([]);
    expect(classified.inline).toEqual([]);
    expect([classified.heroImage.src, classified.titleImage?.src]).toContain('https://img/trips/photo');
  });

  it('retargets before rendering, keeps repeated occurrences, and marks caption inheritance (C5/C6/C7)', async () => {
    const src = 'http://localhost:3000/trips/photo';
    const target = 'https://img/trips/photo';
    const body = `![Inline](${src}-640.avif)\n\n\`\`\`gallery\n${src}\n${src} | caption-override=""\nhttps://foreign.example/unregistered\n\`\`\`\n\n\`\`\`gallery\n#captions: hidden\n${src}\n\`\`\``;
    const renderer = vi.fn(renderMarkdown);
    const classified = await classifyRow({
      ...row, body_markdown: body,
      images: { [src]: { width: 1600, height: 1000, alt: 'Stored', caption: 'Stored caption' } },
    }, 'https://img', renderer);
    expect(renderer).toHaveBeenCalledExactlyOnceWith(body.replaceAll(src, target));
    expect(classified.gallery).toEqual([
      { src: target, alt: 'Stored', caption: 'Stored caption', captionFollowsLibrary: true },
      { src: target, alt: 'Stored', caption: null, captionFollowsLibrary: false },
      { src: target, alt: 'Stored', caption: null, captionFollowsLibrary: false },
    ]);
    expect(classified.inline).toEqual([`${target}-640.avif`]);
  });

  it('never caches a working row by its unchanged identity', async () => {
    const src = 'https://img/trips/photo';
    const working = { ...row, images: { [src]: { width: 1600, height: 1000 } } };
    expect((await classifyRow(working, 'https://img', renderMarkdown)).gallery).toEqual([]);
    working.body_markdown = `\`\`\`gallery\n${src}\n\`\`\``;
    expect((await classifyRow(working, 'https://img', renderMarkdown)).gallery).toHaveLength(1);
    working.body_markdown = 'Removed again';
    expect((await classifyRow(working, 'https://img', renderMarkdown)).gallery).toEqual([]);
  });

  it('propagates classification failures rather than returning invented empty uses', async () => {
    await expect(classifyRow(row, 'https://img', async () => { throw new Error('render failed'); }))
      .rejects.toThrow('render failed');
  });
});

type LoaderContext = Parameters<Loader['load']>[0];
interface StoredEntry {
  id: string;
  data?: Record<string, unknown>;
  body?: string;
  rendered?: { html: string };
}

function fakeLoadContext(): { entries: Map<string, StoredEntry>; ctx: LoaderContext } {
  const entries = new Map<string, StoredEntry>();
  const ctx = {
    store: {
      clear: () => entries.clear(),
      set: (entry: StoredEntry) => { entries.set(entry.id, entry); return true; },
    },
    parseData: async ({ data }: { id: string; data: Record<string, unknown> }) => {
      if ('track' in data) publicTrackSchema.parse(data.track);
      if ('stopRoute' in data) publicStopRouteSchema.parse(data.stopRoute);
      if ('seoTitle' in data) storySeoTitleSchema.parse(data.seoTitle);
      return data;
    },
    renderMarkdown: async (md: string) => ({ html: await renderMarkdown(md) }),
    logger: { info: () => { /* quiet */ }, warn: vi.fn() },
  };
  return { entries, ctx: ctx as unknown as LoaderContext };
}

describe('postgresTripsLoader load()', () => {
  const manifestDirs: string[] = [];
  afterEach(async () => {
    vi.unstubAllEnvs();
    db.rows = [];
    db.media = [];
    db.sql = [];
    db.language = { primary_locale: 'de', enabled_locales: ['de', 'en'] };
    await Promise.all(manifestDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it.each(['de', 'en'] as const)('excludes disabled snapshots before parsing or rendering in %s-only mode', async (locale) => {
    vi.stubEnv('DATABASE_URL', 'postgres://mocked/never-dialed');
    vi.stubEnv('SITE_LANGUAGE_JSON', JSON.stringify({ primary: locale, locales: [locale] }));
    db.language = { primary_locale: locale, enabled_locales: [locale] };
    db.rows = ['de', 'en'].map((code) => ({
      status: 'published',
      published_snapshot: { ...row, locale: code, body_markdown: code === locale ? 'Public body' : 'PRIVATE disabled body' },
    }));
    const { entries, ctx } = fakeLoadContext();
    await postgresTripsLoader().load(ctx);
    expect([...entries.keys()]).toEqual([`${locale}/${row.slug}`]);
    expect([...entries.values()].map((entry) => entry.body)).toEqual(['Public body']);
  });

  it('fails before reading content when language changed after standalone configuration', async () => {
    vi.stubEnv('DATABASE_URL', 'postgres://mocked/never-dialed');
    vi.stubEnv('SITE_LANGUAGE_JSON', '{"primary":"de","locales":["de","en"]}');
    db.language = { primary_locale: 'de', enabled_locales: ['de'] };
    const { entries, ctx } = fakeLoadContext();
    await expect(postgresTripsLoader().load(ctx)).rejects.toThrow('Site language changed');
    expect(entries.size).toBe(0);
    expect(db.sql.some((sql) => /FROM posts|FROM media/.test(sql))).toBe(false);
    expect(db.sql.at(-1)).toBe('ROLLBACK');
  });

  it.each(['de', 'en'] as const)('records exactly rendered snapshots and same-read descriptions in %s-only mode', async (locale) => {
    vi.stubEnv('DATABASE_URL', 'postgres://mocked/never-dialed');
    vi.stubEnv('PUBLIC_BASE_URL', 'https://img');
    vi.stubEnv('SITE_DATABASE_SNAPSHOT', '00000003-0000000A-1');
    vi.stubEnv('SITE_LANGUAGE_JSON', JSON.stringify({ primary: locale, locales: [locale] }));
    db.language = { primary_locale: locale, enabled_locales: [locale] };
    const dir = await mkdtemp(join(tmpdir(), 'publication-loader-'));
    manifestDirs.push(dir);
    const stamp = '1793280607605-123-0001';
    const path = join(dir, `${stamp}.manifest.json`);
    vi.stubEnv('SITE_RELEASE_MANIFEST', path);
    const src = 'http://localhost:3000/trips/photo';
    const snapshot = {
      ...row, locale, date: '2024-10-03',
      body_markdown: `Snapshot body\n\n\`\`\`gallery\n${src}\n${src} | caption-override=""\nhttps://foreign.example/no-map\n\`\`\`\n\n\`\`\`gallery\n#captions: hidden\n${src}\n\`\`\``,
      images: { [src]: { width: 1600, height: 1000, alt: 'Snapshot alt', caption: 'Snapshot caption' } },
    };
    const otherLocale = locale === 'de' ? 'en' : 'de';
    db.rows = [
      { ...row, body_markdown: 'Private working edit', status: 'published', published_snapshot: snapshot, row_digest: 'a'.repeat(64) },
      { status: 'published', published_snapshot: { ...snapshot, translation_key: 'second-story', slug: 'second-story', body_markdown: 'Second snapshot' }, row_digest: 'b'.repeat(64) },
      { status: 'published', published_snapshot: { ...snapshot, locale: otherLocale }, row_digest: 'c'.repeat(64) },
      { status: 'draft', published_snapshot: { ...snapshot, translation_key: 'draft', slug: 'draft' }, row_digest: 'd'.repeat(64) },
      { status: 'published', published_snapshot: null, row_digest: null },
    ];
    db.media = [{ key: 'trips/photo', alt_de: 'DE at snapshot', alt_en: 'EN at snapshot', caption_de: '', caption_en: 'EN caption' }];
    const { entries, ctx } = fakeLoadContext();
    const originalRender = ctx.renderMarkdown;
    ctx.renderMarkdown = async (...args) => {
      // A later library edit must not be substituted into this release's observation.
      db.media[0]!.alt_de = 'Later DE';
      db.media[0]!.alt_en = 'Later EN';
      return originalRender(...args);
    };
    await postgresTripsLoader().load(ctx);
    const expectedAlt = `${locale.toUpperCase()} at snapshot`;
    const expectedCaption = locale === 'de' ? '' : 'EN caption';
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({
      schema: 1, stamp,
      posts: [
        {
          translationKey: snapshot.translation_key, locale, slug: snapshot.slug, digest: 'a'.repeat(64),
          gallery: [
            { src: 'https://img/trips/photo', alt: expectedAlt, caption: expectedCaption },
            { src: 'https://img/trips/photo', alt: expectedAlt, caption: null },
            { src: 'https://img/trips/photo', alt: expectedAlt, caption: null },
          ],
        },
        { translationKey: 'second-story', locale, slug: 'second-story', digest: 'b'.repeat(64), gallery: [] },
      ],
    });
    expect([...entries.keys()]).toEqual([`${locale}/${snapshot.slug}`, `${locale}/second-story`]);
    const html = entries.get(`${locale}/${snapshot.slug}`)?.rendered?.html ?? '';
    expect(html).toContain(`alt="${expectedAlt}"`);
    expect(html).not.toMatch(/Later|Private working/);
    expect(db.sql.slice(0, 2)).toEqual([
      'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY',
      "SET TRANSACTION SNAPSHOT '00000003-0000000A-1'",
    ]);
    expect(db.sql.filter((sql) => /FROM posts/.test(sql))).toEqual([
      expect.stringContaining(`SELECT published_snapshot, ${PUBLISHED_SNAPSHOT_DIGEST_SQL} AS row_digest`),
    ]);
    expect(db.sql.filter((sql) => /FROM media/.test(sql))).toHaveLength(1);
    expect(db.sql.at(-1)).toBe('COMMIT');
  });

  it('keeps a successful loader result when the optional manifest cannot be written', async () => {
    vi.stubEnv('DATABASE_URL', 'postgres://mocked/never-dialed');
    const dir = await mkdtemp(join(tmpdir(), 'publication-loader-'));
    manifestDirs.push(dir);
    const blocked = join(dir, 'not-a-directory');
    await writeFile(blocked, 'block manifest mkdir');
    vi.stubEnv('SITE_RELEASE_MANIFEST', join(blocked, '1793280607605-123-0001.manifest.json'));
    db.rows = [{ status: 'published', published_snapshot: row, row_digest: 'a'.repeat(64) }];
    const { entries, ctx } = fakeLoadContext();
    await expect(postgresTripsLoader().load(ctx)).resolves.toBeUndefined();
    expect(entries.size).toBe(1);
    expect(ctx.logger.warn).toHaveBeenCalledOnce();
  });

  it.each(['de', 'en'] as const)('composes final %s opening/rest hints from loader output, including unsplit and empty bodies', async (locale) => {
    vi.stubEnv('DATABASE_URL', 'postgres://mocked/never-dialed');
    vi.stubEnv('PUBLIC_BASE_URL', 'https://img');
    const first = 'https://img/trips/sizes/first';
    const second = 'https://img/trips/sizes/second';
    const intro = `![Opening](${first})`;
    const body = `${intro}\n\n## Next\n\n![Remainder](${second})`;
    const heading = { depth: 2, slug: 'next', text: 'Next' };
    for (const scenario of [
      { body, headings: [heading], openingImages: 1, restImages: 1 },
      { body: intro, headings: [], openingImages: 1, restImages: 0 },
      { body, headings: [{ ...heading, slug: 'unknown' }], openingImages: 2, restImages: 0 },
      { body: '', headings: [], openingImages: 0, restImages: 0 },
    ]) {
      db.rows = [{ status: 'published', published_snapshot: {
        ...row, locale, body_markdown: scenario.body,
        images: { [first]: { width: 3000, height: 2000 }, [second]: { width: 3000, height: 2000 } },
      } }];
      const { entries, ctx } = fakeLoadContext();
      await postgresTripsLoader().load(ctx);
      const loaded = entries.get(`${locale}/${row.slug}`)?.rendered?.html;
      expect(loaded).toBeDefined();
      const parser = unified().use(rehypeParse, { fragment: true });
      visit(parser.parse(loaded!), 'element', node => {
        if (node.tagName === 'source') expect(node.properties.sizes).toBe(STORY_BODY_SIZES);
      });
      const split = splitOpening(loaded!, scenario.headings);
      for (const [section, policy, count] of [
        [split.opening, STORY_OPENING_SIZES, scenario.openingImages],
        [split.rest, STORY_BODY_SIZES, scenario.restImages],
      ] as const) {
        const final = resizeBodyImages(section, policy);
        const alts: string[] = [];
        let sources = 0;
        visit(parser.parse(final), 'element', node => {
          if (node.tagName === 'img') alts.push(String(node.properties.alt));
          if (node.tagName === 'source') {
            expect(node.properties.sizes).toBe(policy);
            expect(node.properties.srcSet).toContain('1920w');
            sources++;
          }
        });
        expect(alts).toHaveLength(count);
        expect(sources).toBe(count * 2);
        if (count === 1) expect(alts).toEqual([policy === STORY_OPENING_SIZES ? 'Opening' : 'Remainder']);
        if (section === '') expect(final).toBe('');
      }
      if (scenario.restImages === 0) expect(split.rest).toBe('');
    }
  });

  it('builds localized decorative gallery names from each published story locale', async () => {
    vi.stubEnv('DATABASE_URL', 'postgres://mocked/never-dialed');
    vi.stubEnv('PUBLIC_BASE_URL', 'https://img');
    const src = 'https://img/trips/names/photo';
    db.rows = ['de', 'en'].map((locale) => ({
      status: 'published',
      published_snapshot: {
        ...row, locale,
        body_markdown: `\`\`\`gallery\n${src}\n${src}\n\`\`\``,
        images: { [src]: { width: 1600, height: 1000, alt: 'Old description' } },
      },
    }));
    db.media = [{ key: 'trips/names/photo', alt_de: '', alt_en: '', caption_de: '', caption_en: '' }];
    const { entries, ctx } = fakeLoadContext();
    await postgresTripsLoader().load(ctx);
    for (const locale of ['de', 'en']) {
      const html = entries.get(`${locale}/${row.slug}`)?.rendered?.html ?? '';
      expect(html).toContain(`aria-label="${locale === 'de' ? 'Foto 1 von 2 öffnen' : 'Open photo 1 of 2'}"`);
      expect(html).toContain(`aria-label="${locale === 'de' ? 'Foto 2 von 2 öffnen' : 'Open photo 2 of 2'}"`);
      expect(html).toContain('alt=""');
      expect(html).toContain(`href="${src}-1600.webp"`);
      expect(html).not.toContain('Old description');
    }
  });

  // The load-bearing guarantee of issue #20: a draft save over a published
  // post must NEVER reach the store — only the published_snapshot content may.
  it('builds only from published snapshots; diverged working copies and snapshot-less rows stay dark', async () => {
    vi.stubEnv('DATABASE_URL', 'postgres://mocked/never-dialed');
    vi.stubEnv('SITE_DATABASE_SNAPSHOT', '00000003-0000000A-1');
    const snapshot = {
      translation_key: 'lima-2025', locale: 'de', slug: 'lima-reise', title: 'Lima (live)',
      date: '2025-05-01', country: 'Peru', country_code: 'PE', region: 'south-america',
      excerpt: 'live excerpt', hero_image: { src: 'https://img/l', width: 768, height: 512, alt: 'l' },
      coordinates: { lat: -12, lng: -77 }, stops: null, route: null, key_facts: null,
      body_markdown: 'LIVE body', images: {},
    };
    db.rows = [
      // Published post whose working copy was edited after the last Publish.
      { ...snapshot, title: 'Lima (draft edit)', body_markdown: 'WORKING-EDIT body', status: 'published', published_snapshot: snapshot },
      // Published pre-#20 and never backfilled: no snapshot → must not load.
      { ...snapshot, locale: 'en', slug: 'lima-trip', status: 'published', published_snapshot: null },
      // Plain draft: must not load.
      { ...snapshot, locale: 'en', slug: 'cusco-draft', status: 'draft', published_snapshot: null },
    ];

    const { entries, ctx } = fakeLoadContext();
    await postgresTripsLoader().load(ctx);

    expect([...entries.keys()]).toEqual(['de/lima-reise']);
    const entry = entries.get('de/lima-reise');
    expect(entry?.data?.title).toBe('Lima (live)');
    expect(entry?.body).toBe('LIVE body');
    expect(entry?.rendered?.html).toContain('LIVE body');
    expect(entry?.rendered?.html).not.toContain('WORKING-EDIT');
    expect(db.sql.slice(0, 2)).toEqual([
      'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY',
      "SET TRANSACTION SNAPSHOT '00000003-0000000A-1'",
    ]);
    expect(db.sql.at(-1)).toBe('COMMIT');
  });
  it('keeps the published track through draft replacement and detachment, and never fills a legacy snapshot', async () => {
    vi.stubEnv('DATABASE_URL', 'postgres://mocked/never-dialed');
    const snapshot = { ...row, track: publicTrack };
    const draftTrack = { ...publicTrack, coordinates: [[[50, 60], [51, 61]]] };
    db.rows = [
      { ...row, track: draftTrack, status: 'published', published_snapshot: snapshot },
      { ...row, track: draftTrack, status: 'published', published_snapshot: { ...row, locale: 'en' } },
    ];
    const { entries, ctx } = fakeLoadContext();
    await postgresTripsLoader().load(ctx);
    expect(entries.get(`de/${row.slug}`)?.data?.track).toEqual(publicTrack);
    expect(entries.get(`en/${row.slug}`)?.data).not.toHaveProperty('track');
    db.rows[0]!.track = null;
    await postgresTripsLoader().load(ctx);
    expect(entries.get(`de/${row.slug}`)?.data?.track).toEqual(publicTrack);
    expect(db.sql.every((sql) => !/post_routes/i.test(sql))).toBe(true);
  });

  it('fails the build path for corrupt or private snapshot geometry instead of silently discarding it', async () => {
    vi.stubEnv('DATABASE_URL', 'postgres://mocked/never-dialed');
    db.rows = [{
      ...row, status: 'published',
      published_snapshot: { ...row, track: { ...publicTrack, time: 'private' } },
    }];
    const { entries, ctx } = fakeLoadContext();
    await expect(postgresTripsLoader().load(ctx)).rejects.toThrow();
    expect(entries.size).toBe(0);
  });

  it('loads each published locale seoTitle independently and never reads the working column', async () => {
    vi.stubEnv('DATABASE_URL', 'postgres://mocked/never-dialed');
    db.rows = [
      { ...row, seo_title: 'WORKING DE', status: 'published', published_snapshot: { ...row, seo_title: 'Rumänien: 4 Tage Bukarest' } },
      { ...row, locale: 'en', seo_title: 'WORKING EN', status: 'published', published_snapshot: { ...row, locale: 'en', seo_title: null } },
    ];
    const { entries, ctx } = fakeLoadContext();
    await postgresTripsLoader().load(ctx);
    expect(entries.get(`de/${row.slug}`)?.data?.seoTitle).toBe('Rumänien: 4 Tage Bukarest');
    expect(entries.get(`en/${row.slug}`)?.data).not.toHaveProperty('seoTitle');
    expect(db.sql.some((sql) => /\bseo_title\b/.test(sql))).toBe(false);
  });

  it.each(['', ' padded ', 'two\nlines', 'bell\u0007', 'a\u2028b', 'x'.repeat(121), 7, {}])(
    'fails the build for a corrupt published seoTitle %j instead of dropping it', async (seoTitle) => {
      vi.stubEnv('DATABASE_URL', 'postgres://mocked/never-dialed');
      db.rows = [{ ...row, status: 'published', published_snapshot: { ...row, seo_title: seoTitle } }];
      const { entries, ctx } = fakeLoadContext();
      await expect(postgresTripsLoader().load(ctx)).rejects.toThrow();
      expect(entries.size).toBe(0);
    },
  );

  it('accepts a 120-code-point seoTitle counted by code points, not UTF-16 units', async () => {
    vi.stubEnv('DATABASE_URL', 'postgres://mocked/never-dialed');
    const seoTitle = '🧭'.repeat(120);
    db.rows = [{ ...row, status: 'published', published_snapshot: { ...row, seo_title: seoTitle } }];
    const { entries, ctx } = fakeLoadContext();
    await postgresTripsLoader().load(ctx);
    expect(entries.get(`de/${row.slug}`)?.data?.seoTitle).toBe(seoTitle);
  });

  it('renders only the published stop route, never the working one, and makes no network request (#513)', async () => {
    vi.stubEnv('DATABASE_URL', 'postgres://mocked/never-dialed');
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const published: PublicStopRoute = { version: 1, runs: [{ kind: 'road', coordinates: [[23.7, 37.9], [22.9, 37.9]] }, { kind: 'straight', coordinates: [[22.9, 37.9], [28.2, 36.4]] }] };
      const working = { version: 1, fingerprint: 'f'.repeat(64), computedAt: '2026-11-03T10:00:00.000Z', legs: [], route: published };
      db.rows = ['de', 'en'].map((locale) => ({
        ...row, locale, stop_route: working, status: 'published', published_snapshot: { ...row, locale, stop_route: published },
      }));
      const { entries, ctx } = fakeLoadContext();
      await postgresTripsLoader().load(ctx);
      for (const locale of ['de', 'en']) expect(entries.get(`${locale}/${row.slug}`)?.data?.stopRoute).toEqual(published);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(db.sql.every((sql) => !/post_routes|\bstop_route\b/i.test(sql))).toBe(true);
      db.rows = [{ ...row, status: 'published', published_snapshot: { ...row, stop_route: working } }];
      await expect(postgresTripsLoader().load(ctx)).rejects.toThrow();
    } finally { vi.unstubAllGlobals(); }
  });

  it('refreshes localized library descriptions on rebuild without publishing working edits', async () => {
    vi.stubEnv('DATABASE_URL', 'postgres://mocked/never-dialed');
    vi.stubEnv('PUBLIC_BASE_URL', 'https://img');
    const src = 'http://localhost:3000/trips/lima/photo';
    const snapshot = {
      ...row, date: '2024-10-03',
      body_markdown: `Published opening\n\n\`\`\`gallery\n${src}\n\`\`\``,
      images: { [src]: { width: 1600, height: 1000, alt: 'Old alt', caption: 'Old caption', format: 'jpeg' } },
    };
    db.rows = ['de', 'en'].map((locale) => ({
      ...snapshot, locale, body_markdown: 'Unpublished working edit',
      status: 'published', published_snapshot: { ...snapshot, locale },
    }));
    db.media = [{
      key: 'trips/lima/photo', alt_de: 'Lima am Abend', alt_en: 'Lima at dusk',
      caption_de: 'Blick über Lima', caption_en: 'View over Lima',
      camera: 'FUJIFILM X-T4', lens: 'XF16-80mmF4 R OIS WR',
      focal_length: 29.2, focal_length_35mm: 44, f_number: 6.4, iso: 200, exposure_time: 0.000625,
      lat: -12.0464, lng: -77.0428, uploaded_by: 'simon', title: 'Private library title',
    }];
    const { entries, ctx } = fakeLoadContext();
    const loader = postgresTripsLoader();
    await loader.load(ctx);
    const html = (locale: string) => entries.get(`${locale}/${row.slug}`)?.rendered?.html ?? '';
    expect(html('de')).toContain('alt="Lima am Abend"');
    expect(html('de')).toContain('Blick über Lima</figcaption>');
    expect(html('de')).toContain('data-exif="FUJIFILM X-T4 · XF16-80mmF4 R OIS WR · 29 mm · f/6.4 · 1/1600 s · ISO 200"');
    expect(html('en')).toContain('alt="Lima at dusk"');
    expect(html('en')).toContain('View over Lima</figcaption>');
    expect(html('en')).toContain('data-exif="FUJIFILM X-T4 · XF16-80mmF4 R OIS WR · 29 mm · f/6.4 · 1/1600 s · ISO 200"');
    expect(html('de') + html('en')).not.toMatch(/-12\.04|-77\.04|simon|Private library title/);
    expect(html('en')).not.toContain('Lima am Abend');
    expect(html('de')).toContain('Published opening');
    expect(html('de')).not.toContain('Unpublished working edit');
    expect(html('de')).toContain('https://img/trips/lima/photo-1280.jpeg');

    db.media[0]!.alt_de = '';
    db.media[0]!.caption_de = '';
    db.media[0]!.alt_en = 'Updated English description';
    await loader.load(ctx);
    expect(html('de')).toContain('alt=""');
    expect(html('de')).not.toContain('<figcaption');
    expect(html('en')).toContain('alt="Updated English description"');
    expect(snapshot.images[src].alt).toBe('Old alt');

    db.media = [];
    await loader.load(ctx);
    expect(html('de')).toContain('alt="Old alt"');
    expect(html('de')).toContain('Old caption</figcaption>');
  });
});
