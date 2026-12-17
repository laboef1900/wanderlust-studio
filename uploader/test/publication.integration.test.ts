import { describe, expect, it, vi, type MockInstance } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPool, ensureSchema, type DbClient } from '../src/db.js';
import { pgPostStore, type PostPair } from '../src/posts.js';
import { memoryMediaStore } from '../src/media-store.js';
import { createPublicationProjection } from '../src/publication.js';
import { createReleaseManifestReader } from '../src/release-manifest.js';
import { PUBLISHED_SNAPSHOT_DIGEST_SQL, type ReleaseManifestV1 } from '../../site/src/lib/publication-manifest.js';
import { publishTokens } from './publish-tokens.js';
import type { ReleaseObservation } from '../src/release-manifest.js';

const url = process.env.TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;
maybe('PostgreSQL content identity versus current release', () => {
  it('uses real snapshot digests across no-op saves, changed publish, rollback-style restore and restart', async () => {
    const pool = createPool(url!);
    const root = await mkdtemp(join(tmpdir(), 'publication-pg-'));
    const tk = randomUUID();
    const posts = pgPostStore(pool);
    try {
      await ensureSchema(pool);
      const pair: PostPair = { translationKey: tk, status: 'draft',
        shared: { date: '2026-10-29', countryCode: 'DE', region: 'europe', coordinates: { lat: 1, lng: 2 } },
        de: { locale: 'de', slug: `publication-de-${tk}`, title: 'Reise', country: 'Land', excerpt: 'Intro', bodyMarkdown: 'Original DE', images: {}, heroImage: { src: 'https://images.example/hero', width: 800, height: 600, alt: 'View' } },
        en: { locale: 'en', slug: `publication-en-${tk}`, title: 'Trip', country: 'Country', excerpt: 'Intro', bodyMarkdown: 'Original EN', images: {}, heroImage: { src: 'https://images.example/hero', width: 800, height: 600, alt: 'View' } },
      };
      const saved = await posts.upsertDraft(pair);
      await posts.publish(tk, await publishTokens(posts, tk));
      const mode = await posts.language.get();
      const original = await pool.query<{ locale: 'de' | 'en'; published_snapshot: Record<string, unknown> }>(
        'SELECT locale,published_snapshot FROM posts WHERE translation_key=$1', [tk]);
      async function promote(stamp: string) {
        // Query the same real PostgreSQL representation the loader renders;
        // no JS canonicalizer or synthetic memory digest participates.
        const { rows } = await pool.query<{ locale: 'de' | 'en'; slug: string; digest: string }>(
          `SELECT locale,published_snapshot->>'slug' AS slug,${PUBLISHED_SNAPSHOT_DIGEST_SQL} AS digest
             FROM posts WHERE translation_key=$1 AND status='published' AND published_snapshot IS NOT NULL AND locale=ANY($2::text[])`, [tk, mode.locales]);
        const manifest: ReleaseManifestV1 = { schema: 1, stamp, posts: rows.map((row) => ({ ...row, translationKey: tk, gallery: [] })) };
        await mkdir(join(root, 'manifests'), { recursive: true });
        await mkdir(join(root, 'releases', stamp), { recursive: true });
        await writeFile(join(root, 'manifests', `${stamp}.json`), JSON.stringify(manifest));
        await symlink(join('releases', stamp), join(root, 'next'));
        await rename(join(root, 'next'), join(root, 'current'));
      }
      await promote('1793000000000-1-0001');
      const reader = createReleaseManifestReader(root);
      const projection = createPublicationProjection({ posts, readRelease: () => reader.read(),
        media: memoryMediaStore({ baseUrl: 'https://images.example' }), imageBase: 'https://images.example' });
      const matchingLive = Object.fromEntries((['de', 'en'] as const).map((locale) => [locale, mode.locales.includes(locale) ? 'live' : 'not-live']));
      expect(await projection.one(tk)).toMatchObject({ draftDiffers: false, live: matchingLive });
      await posts.upsertDraft(saved);
      expect(await projection.one(tk)).toMatchObject({ draftDiffers: false, live: matchingLive });
      const current = (await posts.get(tk))!;
      await posts.upsertDraft({ ...current, [mode.primary]: { ...current[mode.primary], bodyMarkdown: 'Changed working content' } });
      expect(await projection.one(tk)).toMatchObject({ draftDiffers: true, live: matchingLive });
      await posts.publish(tk, await publishTokens(posts, tk));
      expect(await projection.one(tk)).toMatchObject({ draftDiffers: false, live: { [mode.primary]: 'older-version-live' } });
      await promote('1793000000001-1-0002');
      expect(await projection.one(tk)).toMatchObject({ live: matchingLive });
      // A restored historical snapshot can have an arbitrarily old published_at.
      // Only content identity, never wall-clock ordering, can identify this mismatch.
      const old = original.rows.find((row) => row.locale === mode.primary)!;
      await pool.query(`UPDATE posts SET published_snapshot=$3::jsonb,published_at='2000-01-01T00:00:00Z'
        WHERE translation_key=$1 AND locale=$2`, [tk, mode.primary, JSON.stringify(old.published_snapshot)]);
      const restarted = createReleaseManifestReader(root);
      const fresh = createPublicationProjection({ posts, readRelease: () => restarted.read(),
        media: memoryMediaStore({ baseUrl: 'https://images.example' }), imageBase: 'https://images.example' });
      expect(await fresh.one(tk)).toMatchObject({ draftDiffers: true, live: { [mode.primary]: 'older-version-live' } });
    } finally {
      await posts.remove(tk).catch(() => {});
      await pool.end();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('answers one story from only its own rows, exactly as the aggregate read does, across digest and locale outcomes', async () => {
    const pool = createPool(url!);
    // Records every statement each pooled client runs, with the rows it returned.
    const spies: MockInstance<DbClient['query']>[] = [];
    pool.on('connect', (client) => { spies.push(vi.spyOn(client, 'query')); });
    async function recorded<T>(run: () => Promise<T>) {
      for (const spy of spies) spy.mockClear();
      const result = await run();
      const statements: { text: string; values: unknown; rows: Record<string, unknown>[] }[] = [];
      for (const spy of spies) for (const [index, call] of spy.mock.calls.entries()) {
        const [text, values] = call as unknown[];
        const outcome = spy.mock.results[index];
        const answer: unknown = outcome?.type === 'return' ? await (outcome.value as unknown) : undefined;
        const rows = answer && typeof answer === 'object' && 'rows' in answer && Array.isArray(answer.rows) ? answer.rows as Record<string, unknown>[] : [];
        statements.push({ text: String(text), values, rows });
      }
      return { result, statements };
    }
    const posts = pgPostStore(pool);
    const keys = { live: randomUUID(), older: randomUUID(), edited: randomUUID(), draft: randomUUID(),
      single: randomUUID(), unlisted: randomUUID(), deleted: randomUUID(), absent: randomUUID() };
    const created: string[] = [];
    try {
      await ensureSchema(pool);
      const mode = await posts.language.get();
      const secondary = mode.locales.find((locale) => locale !== mode.primary);
      const pair = (tk: string): PostPair => ({ translationKey: tk, status: 'draft',
        shared: { date: '2026-10-29', countryCode: 'DE', region: 'europe', coordinates: { lat: 1, lng: 2 } },
        de: { locale: 'de', slug: `point-de-${tk}`, title: 'Reise', country: 'Land', excerpt: 'Intro', bodyMarkdown: 'DE', images: {}, heroImage: { src: 'https://images.example/hero', width: 800, height: 600, alt: 'View' } },
        en: { locale: 'en', slug: `point-en-${tk}`, title: 'Trip', country: 'Country', excerpt: 'Intro', bodyMarkdown: 'EN', images: {}, heroImage: { src: 'https://images.example/hero', width: 800, height: 600, alt: 'View' } },
      });
      async function story(tk: string, publish: boolean, change: (pair: PostPair) => PostPair = (same) => same) {
        await posts.upsertDraft(change(pair(tk)));
        created.push(tk);
        if (publish) await posts.publish(tk, await publishTokens(posts, tk));
      }
      for (const tk of [keys.live, keys.older, keys.edited, keys.unlisted, keys.deleted]) await story(tk, true);
      await story(keys.draft, false);
      await story(keys.single, true, (value) => secondary
        ? { ...value, [secondary]: { ...value[secondary], omitted: true, slug: '' } } : value);
      const current = (await posts.get(keys.edited))!;
      await posts.upsertDraft({ ...current, [mode.primary]: { ...current[mode.primary], bodyMarkdown: 'Changed working content' } });
      const { rows } = await pool.query<{ translation_key: string; locale: 'de' | 'en'; slug: string; digest: string }>(
        `SELECT translation_key,locale,published_snapshot->>'slug' AS slug,${PUBLISHED_SNAPSHOT_DIGEST_SQL} AS digest
           FROM posts WHERE translation_key=ANY($1::text[]) AND status='published' AND published_snapshot IS NOT NULL`, [created]);
      const entries: ReleaseManifestV1['posts'] = rows.filter((row) => row.translation_key !== keys.unlisted)
        .map((row) => ({ translationKey: row.translation_key, locale: row.locale, slug: row.slug, gallery: [],
          digest: row.translation_key === keys.older && row.locale === mode.primary ? 'f'.repeat(64) : row.digest }));
      entries.push({ translationKey: keys.draft, locale: mode.primary, slug: 'served-draft', digest: 'e'.repeat(64), gallery: [] });
      if (secondary) entries.push({ translationKey: keys.single, locale: secondary, slug: 'served-omitted', digest: 'd'.repeat(64), gallery: [] });
      await posts.remove(keys.deleted);
      const releases: ReleaseObservation[] = [{ release: 'none' }, { release: 'unknown' },
        { release: 'known', manifest: { schema: 1, stamp: '1793000000000-1-0001', posts: entries } }];
      const seen = new Set<string>();
      for (const observed of releases) {
        const projection = createPublicationProjection({ posts, readRelease: async () => observed,
          media: memoryMediaStore({ baseUrl: 'https://images.example' }), imageBase: 'https://images.example' });
        for (const tk of Object.values(keys)) {
          const point = await projection.one(tk);
          expect(point, `${observed.release} ${tk}`).toEqual(projection.from(await projection.read(), tk));
          seen.add(point.availability === 'available' ? `${point.status}:${point.live.de}/${point.live.en}:${point.draftDiffers}` : point.availability);
        }
      }
      // The fixtures really cover live, stale-digest, unlisted, served-draft, edited and confirmed-absent outcomes.
      const served = (['de', 'en'] as const).map((locale) => mode.locales.includes(locale) ? 'live' : 'not-live').join('/');
      for (const outcome of ['missing', `published:${served}:false`, `published:${served}:true`, 'published:not-live/not-live:false', 'draft:not-live/not-live:false'])
        expect([...seen]).toContain(outcome);
      expect([...seen].some((outcome) => outcome.includes('older-version-live'))).toBe(true);

      // Statements that read `posts` rows for publication facts carry the publication columns.
      const factReads = <S extends { text: string }>(statements: S[]) => statements.filter((statement) => statement.text.includes('AS row_digest'));
      const aggregate = await recorded(() => posts.publicationFacts());
      const aggregateReads = factReads(aggregate.statements);
      expect(aggregateReads).toHaveLength(1);
      expect(aggregateReads[0]!.rows.length).toBeGreaterThanOrEqual(2 * (created.length - 1));
      const point = await recorded(() => posts.publicationFactFor(keys.live));
      expect(point.result).toEqual(aggregate.result.find((fact) => fact.translationKey === keys.live));
      const select = factReads(point.statements);
      expect(select).toHaveLength(1);
      expect(select[0]!.text).toContain('WHERE translation_key = $1');
      expect(select[0]!.values).toEqual([keys.live]);
      expect(select[0]!.rows.map((row) => [row.locale, row.row_digest])).toEqual(
        (['de', 'en'] as const).map((locale) => [locale, point.result!.rowDigest[locale]]));
      const absent = await recorded(() => posts.publicationFactFor(keys.absent));
      expect(absent.result).toBeNull();
      expect(factReads(absent.statements).map((statement) => [statement.values, statement.rows])).toEqual([[[keys.absent], []]]);
      const projected = await recorded(() => createPublicationProjection({ posts, readRelease: async () => releases[2]!,
        media: memoryMediaStore({ baseUrl: 'https://images.example' }), imageBase: 'https://images.example' }).one(keys.older));
      expect(projected.result).toMatchObject({ live: { [mode.primary]: 'older-version-live' } });
      const projectedReads = factReads(projected.statements);
      expect(projectedReads.map((statement) => statement.values)).toEqual([[keys.older]]);
      expect(projectedReads[0]!.rows).toHaveLength(2);
      expect(factReads([...point.statements, ...absent.statements, ...projected.statements])
        .filter((statement) => !statement.text.includes('WHERE translation_key = $1'))).toEqual([]);
    } finally {
      for (const tk of created) await posts.remove(tk).catch(() => {});
      await pool.end();
    }
  });

  it('keeps answering other stories when another story has a row that fails the aggregate fact read', async () => {
    const pool = createPool(url!);
    const posts = pgPostStore(pool);
    const healthy = randomUUID();
    const malformed = randomUUID();
    let original: { locale: string; published_snapshot: unknown } | undefined;
    try {
      await ensureSchema(pool);
      for (const tk of [healthy, malformed]) {
        await posts.upsertDraft({ translationKey: tk, status: 'draft',
          shared: { date: '2026-10-29', countryCode: 'DE', region: 'europe', coordinates: { lat: 1, lng: 2 } },
          de: { locale: 'de', slug: `isolated-de-${tk}`, title: 'Reise', country: 'Land', excerpt: 'Intro', bodyMarkdown: 'DE', images: {}, heroImage: { src: 'https://images.example/hero', width: 800, height: 600, alt: 'View' } },
          en: { locale: 'en', slug: `isolated-en-${tk}`, title: 'Trip', country: 'Country', excerpt: 'Intro', bodyMarkdown: 'EN', images: {}, heroImage: { src: 'https://images.example/hero', width: 800, height: 600, alt: 'View' } },
        });
        await posts.publish(tk, await publishTokens(posts, tk));
      }
      const { rows } = await pool.query<{ translation_key: string; locale: 'de' | 'en'; slug: string; digest: string }>(
        `SELECT translation_key,locale,published_snapshot->>'slug' AS slug,${PUBLISHED_SNAPSHOT_DIGEST_SQL} AS digest
           FROM posts WHERE translation_key=ANY($1::text[]) AND status='published' AND published_snapshot IS NOT NULL`, [[healthy, malformed]]);
      const observed: ReleaseObservation = { release: 'known', manifest: { schema: 1, stamp: '1793000000000-1-0001',
        posts: rows.map((row) => ({ translationKey: row.translation_key, locale: row.locale, slug: row.slug, digest: row.digest, gallery: [] })) } };
      let diagnostics = 0;
      const projection = createPublicationProjection({ posts, readRelease: async () => observed, onUnavailable: () => { diagnostics++; },
        media: memoryMediaStore({ baseUrl: 'https://images.example' }), imageBase: 'https://images.example' });
      const before = await projection.one(healthy);
      expect(before).toMatchObject({ availability: 'available', status: 'published' });
      expect(await projection.read()).not.toBeNull();

      // A scalar snapshot makes the publication columns throw ('cannot delete from scalar') for that row.
      const mode = await posts.language.get();
      original = (await pool.query<{ locale: string; published_snapshot: unknown }>(
        'SELECT locale,published_snapshot FROM posts WHERE translation_key=$1 AND locale=$2', [malformed, mode.primary])).rows[0]!;
      await pool.query(`UPDATE posts SET published_snapshot='1'::jsonb WHERE translation_key=$1 AND locale=$2`, [malformed, mode.primary]);
      await expect(posts.publicationFacts()).rejects.toThrow('cannot delete from scalar');

      diagnostics = 0;
      expect(await projection.read()).toBeNull();
      expect(await projection.summary()).toEqual({ availability: 'unavailable' });
      expect(diagnostics).toBe(2);
      diagnostics = 0;
      expect(await projection.one(healthy)).toEqual(before);
      expect(diagnostics).toBe(0);
      expect(await projection.one(malformed)).toEqual({ availability: 'unavailable' });
      expect(diagnostics).toBe(1);
    } finally {
      if (original) await pool.query('UPDATE posts SET published_snapshot=$3::jsonb WHERE translation_key=$1 AND locale=$2',
        [malformed, original.locale, JSON.stringify(original.published_snapshot)]).catch(() => {});
      for (const tk of [healthy, malformed]) await posts.remove(tk).catch(() => {});
      const leftover = (await pool.query('SELECT 1 FROM posts WHERE translation_key=ANY($1::text[])', [[healthy, malformed]])).rowCount;
      await pool.end();
      expect(leftover).toBe(0);
    }
  });
});
