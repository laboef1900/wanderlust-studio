process.env.TZ = 'Europe/Berlin';

import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';
import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { createPool, ensureSchema, type DbPool } from '../src/db.js';
import { pgUserStore } from '../src/users.js';
import { pgPostStore } from '../src/posts.js';
import { pgSessionStore } from '../src/sessions.js';
import { dumpDatabase, readDump, restoreDatabase, BACKUP_FILE_RE, DUMP_VERSION, type Dump } from '../src/backup.js';
import { pgCommentStore } from '../src/comments.js';
import { emptyMediaExif } from '../src/exif.js';
import { pgMediaStore } from '../src/media-store.js';
import { runCli } from './run-cli.js';
import { seedSiteIdentity } from '../src/site-identity.js';
import { publishTokens } from './publish-tokens.js';

const url = process.env.TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;

maybe('backup round-trip (Postgres)', () => {
  let pool: DbPool;
  let dir: string;
  beforeAll(async () => {
    pool = createPool(url as string);
    await ensureSchema(pool);
    await seedSiteIdentity(pool);
    await pool.query('DELETE FROM posts');
    await pool.query('DELETE FROM sessions');
    await pool.query('DELETE FROM users');
    dir = await mkdtemp(join(tmpdir(), 'bk-int-'));
  });
  afterAll(async () => { await pool.end(); });

  it('dump -> wipe -> restore reproduces users and posts and kills sessions', async () => {
    const users = pgUserStore(pool);
    const posts = pgPostStore(pool);
    const sessions = pgSessionStore(pool);
    const u = await users.create({ username: 'simon', password: 'password123456', isAdmin: true });
    await sessions.create(u.id, 60_000);
    // Minimal valid draft pair — same fixture shape as the `base` fixture in
    // pg.integration.test.ts (PostPair requires both locales).
    const base = {
      translationKey: '', status: 'draft' as const,
      shared: {
        date: '2026-01-01', countryCode: 'RO', region: 'europe', coordinates: { lat: 45, lng: 25 },
        categories: ['reise'], tags: ['griechenland', 'sommer'], scheduledAt: '2026-10-01T08:00:00.000Z',
      },
      de: { locale: 'de' as const, slug: 'test-reise', title: 'Test', excerpt: 'x', country: 'Rumänien', heroImage: { src: 'https://img.example/x', width: 100, height: 50, alt: 'a' },
        titleImage: { src: 'https://img.example/title-live', width: 2400, height: 800, alt: 'Skyline', format: 'jpeg' as const, focus: { x: 25, y: 75 } },
        bodyMarkdown: 'Hallo', images: {} },
      en: { locale: 'en' as const, slug: 'test-trip', title: 'Test', excerpt: 'x', country: 'Romania', heroImage: { src: 'https://img.example/x', width: 100, height: 50, alt: 'a' }, bodyMarkdown: 'Hello', images: {} },
    };
    const createdPair = await posts.upsertDraft(base);
    // Publish, then save a draft edit: the dump must carry BOTH the working
    // copy and the published snapshot (issue #20), or a restore would lose the
    // published/working separation. (Built from `base`, not the round-tripped
    // pair: with TZ=Europe/Berlin, rowShared's Date→string conversion shifts
    // the calendar date west, and re-saving it would poison the date column —
    // a pre-existing quirk this test deliberately keeps out of its scope.)
    await posts.publish(createdPair.translationKey, await publishTokens(posts, createdPair.translationKey));
    await posts.upsertDraft({ ...base, translationKey: createdPair.translationKey, de: { ...base.de, bodyMarkdown: 'Hallo v2',
      titleImage: { ...base.de.titleImage, src: 'https://img.example/title-draft' } } });
    await pool.query(`INSERT INTO pages (key,locale,title,body_markdown) VALUES ('about','de','T','Body')
      ON CONFLICT (key,locale) DO UPDATE SET title=EXCLUDED.title, body_markdown=EXCLUDED.body_markdown`);
    await pool.query(`UPDATE posts SET last_save_id='11111111-1111-4111-8111-111111111111', last_save_by=$1`, [u.id]);
    await pool.query(`UPDATE pages SET last_save_id='11111111-1111-4111-8111-111111111111', last_save_by=$1`, [u.id]);
    const addReceipt = () => pool.query(`INSERT INTO upload_receipts
      (user_id,upload_id,media_key,sha256,identity,frozen,state,incarnation,claim)
      VALUES ($1,'33333333-3333-4333-8333-333333333333','library/photo-12345678',$2,
        '{"key":"","filename":"photo.jpg","title":"","alt":"","folder":""}',
        '{"baseKey":"library/photo","encoding":{},"ext":"jpg","width":8,"height":6,"bytes":100}',
        'pending','44444444-4444-4444-8444-444444444444','55555555-5555-4555-8555-555555555555')`, [u.id, 'a'.repeat(64)]);
    await addReceipt();

    const file = join(dir, await dumpDatabase(pool, dir));
    const exported = await readDump(file);
    expect(JSON.stringify(exported)).not.toMatch(/last_save_id|last_save_by|upload_receipts/);
    await pool.query('DELETE FROM posts');
    await pool.query('DELETE FROM sessions');
    await pool.query('DELETE FROM users');
    await pool.query('DELETE FROM pages');
    // Prove the pages are actually gone before restore, so the post-restore
    // assertion below can only pass if restoreDatabase truly re-inserts them.
    expect((await pool.query(`SELECT count(*) AS n FROM pages`)).rows[0].n).toBe('0');

    const counts = await restoreDatabase(pool, file);
    await addReceipt(); // A live, unresolved attempt must also disappear on restore without a manual wipe.
    await restoreDatabase(pool, file);
    expect((await pool.query('SELECT count(*) AS n FROM upload_receipts')).rows[0].n).toBe('0');
    expect(counts.users).toBe(1);
    expect(counts.posts).toBe(2); // one row per locale (de + en) for the single translation pair
    // ensureSchema seeds About for both locales; we overwrote about/de to 'T' and
    // left the seeded about/en, so the dump carried — and restore re-inserts — 2 pages.
    expect(counts.pages).toBe(2);
    const back = await users.findByUsername('simon');
    expect(back?.isAdmin).toBe(true);
    expect((await pool.query('SELECT count(*) AS n FROM sessions')).rows[0].n).toBe('0');
    expect((await pool.query(`SELECT count(*) AS n FROM posts WHERE last_save_id IS NOT NULL OR last_save_by IS NOT NULL`)).rows[0].n).toBe('0');
    expect((await pool.query(`SELECT count(*) AS n FROM pages WHERE last_save_id IS NOT NULL OR last_save_by IS NOT NULL`)).rows[0].n).toBe('0');
    const list = await posts.list();
    expect(list.length).toBe(1);
    const pg = (await pool.query(`SELECT title, body_markdown FROM pages WHERE key='about' AND locale='de'`)).rows[0];
    expect(pg.title).toBe('T');

    // Date fidelity: with TZ=Europe/Berlin, a naive `SELECT *` would parse the
    // `date` column as local midnight and JSON.stringify would shift it a day
    // west in UTC, so the restored row would carry the wrong calendar date.
    const dateText = (await pool.query("SELECT to_char(date,'YYYY-MM-DD') AS d FROM posts LIMIT 1")).rows[0].d;
    expect(dateText).toBe(base.shared.date);

    // Published-snapshot fidelity: the restored row keeps the draft edit as the
    // working copy AND the pre-edit content as the live snapshot.
    const de = (await pool.query(
      `SELECT body_markdown AS work, published_snapshot->>'body_markdown' AS live, published_at AS p
         FROM posts WHERE locale='de'`,
    )).rows[0] as { work: string; live: string; p: Date };
    expect(de.work).toBe('Hallo v2');
    expect(de.live).toBe('Hallo');
    expect(de.p).toBeInstanceOf(Date);

    // Column fidelity (issue #107): categories/tags/scheduled_at are app-layer
    // columns the old explicit SELECT/INSERT lists omitted, so a restore silently
    // reset every working copy to '{}' / '{}' / NULL.
    const restored = await posts.get(createdPair.translationKey);
    expect(restored?.de.titleImage).toEqual({ ...base.de.titleImage, src: 'https://img.example/title-draft' });
    expect(restored?.en.titleImage).toBeUndefined();
    const liveTitle = (await posts.usageRows()).find((row) => row.translationKey === createdPair.translationKey && row.locale === 'de' && row.source === 'published');
    expect(liveTitle?.titleImage).toEqual(base.de.titleImage);
    expect(restored?.shared.categories).toEqual(['reise']);
    expect(restored?.shared.tags).toEqual(['griechenland', 'sommer']);
    expect(restored?.shared.scheduledAt).toBe('2026-10-01T08:00:00.000Z');
    const sched = (await pool.query(
      `SELECT to_char(scheduled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS s FROM posts WHERE locale='de'`,
    )).rows[0] as { s: string };
    expect(sched.s).toBe('2026-10-01T08:00:00.000Z');
  });

  it('rejects an unsupported dump version without touching data', async () => {
    // @ai-warning: the guard is an ALLOW-LIST, not a minimum —
    // so this probes the next UNRELEASED version. Bump it whenever
    // DUMP_VERSION is bumped, or this stops testing anything.
    // gzipSync/writeFileSync are imported statically at the top of the file.
    const bad = join(dir, 'db-20260101-000000.json.gz');
    writeFileSync(bad, gzipSync(JSON.stringify({ version: DUMP_VERSION + 1, tables: { users: [], posts: [] } })));
    await expect(restoreDatabase(pool, bad)).rejects.toThrow(/unsupported dump version/);
    expect((await pool.query('SELECT count(*) AS n FROM users')).rows[0].n).toBe('1');
  });

  it('rejects malformed media profile metadata before touching data', async () => {
    const bad = join(dir, 'db-20260101-000001.json.gz');
    writeFileSync(bad, gzipSync(JSON.stringify({
      version: 7,
      tables: {
        users: [], posts: [],
        media: [{ key: 'x', format: 'jpeg', encoding: { convertJpeg: 'no' } }],
      },
    })));
    const before = (await pool.query('SELECT count(*) AS n FROM users')).rows[0].n;
    await expect(restoreDatabase(pool, bad)).rejects.toThrow(/encoding profile/i);
    expect((await pool.query('SELECT count(*) AS n FROM users')).rows[0].n).toBe(before);
  });

  it('restores pre-v7 media rows as the legacy modern/default profile', async () => {
    const legacy = join(dir, 'db-20260101-000002.json.gz');
    const now = new Date('2026-01-01T00:00:00Z').toISOString();
    writeFileSync(legacy, gzipSync(JSON.stringify({
      version: 6, createdAt: now,
      tables: {
        users: [], posts: [],
        media: [{
          key: 'legacy/photo', folder: '', title: '', alt_de: '', alt_en: '',
          caption_de: '', caption_en: '', tags: [], width: 800, height: 600,
          orig_bytes: 10, variant_bytes: 20, status: 'ready', error: null,
          taken_at: null, camera: null, lens: null, lat: null, lng: null,
          uploaded_at: now, uploaded_by: null,
        }],
      },
    })));
    await restoreDatabase(pool, legacy);
    const restored = await pgMediaStore(pool, { baseUrl: 'https://img.example' }).get('legacy/photo');
    expect(restored).not.toHaveProperty('format');
    expect(restored).not.toHaveProperty('encoding');
    expect(restored?.thumbSrc).toBe('https://img.example/legacy/photo-640.webp');
    // #570: a dump from before the exposure columns existed restores them as NULL.
    expect(restored?.exif).toEqual(emptyMediaExif());
  });

  // Dump v5: `featured` is an explicit column in the SELECT/INSERT lists, so
  // leaving it out silently un-features the homepage cover on every restore —
  // the same defect issue #107 fixed for categories/tags/scheduled_at.
  it('a v5 dump round-trips the featured flag on both locale rows', async () => {
    const posts = pgPostStore(pool);
    await pool.query('DELETE FROM posts');
    const base = {
      translationKey: '', status: 'draft' as const,
      shared: { date: '2026-02-02', countryCode: 'IS', region: 'europe', coordinates: { lat: 64, lng: -21 }, featured: true },
      de: { locale: 'de' as const, slug: 'cover-reise', title: 'Cover', excerpt: 'x', country: 'Island', heroImage: { src: 'https://img.example/x', width: 100, height: 50, alt: 'a' }, bodyMarkdown: 'Hallo', images: {} },
      en: { locale: 'en' as const, slug: 'cover-trip', title: 'Cover', excerpt: 'x', country: 'Iceland', heroImage: { src: 'https://img.example/x', width: 100, height: 50, alt: 'a' }, bodyMarkdown: 'Hello', images: {} },
    };
    const created = await posts.upsertDraft(base);
    await posts.publish(created.translationKey, await publishTokens(posts, created.translationKey));

    const file = join(dir, await dumpDatabase(pool, dir));
    expect(readDump(file).version).toBe(DUMP_VERSION);
    await pool.query('DELETE FROM posts');
    await restoreDatabase(pool, file);

    const rows = (await pool.query(
      `SELECT locale, featured, published_snapshot->'featured' AS snap FROM posts
        WHERE translation_key=$1 ORDER BY locale`, [created.translationKey],
    )).rows;
    expect(rows.map((r) => [r.locale, r.featured, r.snap])).toEqual([['de', true, true], ['en', true, true]]);
    expect((await posts.get(created.translationKey))?.shared.featured).toBe(true);
    await pool.query('DELETE FROM posts');
  });

  // #705: provenance lives in the working point; a dump and restore carry it
  // unchanged, so a restored draft still refuses publication for the same detail.
  it('a dump round-trips the expedition-detail provenance object unchanged', async () => {
    const posts = pgPostStore(pool);
    await pool.query('DELETE FROM posts');
    // Other point keys pass through the store as before (#705).
    const zoomed = { lat: 64, lng: -21, zoom: 5 };
    const created = await posts.upsertDraft({
      translationKey: '', status: 'draft' as const,
      shared: { date: '2026-02-02', countryCode: 'IS', coordinates: zoomed },
      de: { locale: 'de' as const, slug: 'provenienz', title: 'P', excerpt: 'x', country: 'Island', heroImage: { src: 'https://img.example/x', width: 100, height: 50, alt: 'a' }, bodyMarkdown: 'Hallo', images: {} },
      en: { locale: 'en' as const, slug: 'provenance', title: 'P', excerpt: 'x', country: 'Iceland', heroImage: { src: 'https://img.example/x', width: 100, height: 50, alt: 'a' }, bodyMarkdown: 'Hello', images: {} },
    });
    const point = { lat: 64, lng: -21, zoom: 5, generated: { v: 1, details: ['region'] } };
    expect(created.shared.coordinates).toEqual(point);
    const file = join(dir, await dumpDatabase(pool, dir));
    await pool.query('DELETE FROM posts');
    await restoreDatabase(pool, file);
    const rows = (await pool.query('SELECT coordinates FROM posts WHERE translation_key=$1 ORDER BY locale', [created.translationKey])).rows;
    expect(rows.map((r) => r.coordinates)).toEqual([point, point]);
    await expect(posts.publish(created.translationKey, await publishTokens(posts, created.translationKey))).rejects.toThrow('region required: choose the story\'s region');
    await pool.query('DELETE FROM posts');
  });

  // A dump written before the column existed carries no `featured` key at all.
  // The column is NOT NULL, so restoring it must land the default (false),
  // never a constraint violation that aborts the whole restore.
  it('restores a v4 dump with no featured key as featured=false', async () => {
    const v4Post = {
      id: randomUUID(), translation_key: 'v4-pair', locale: 'de', slug: 'v4-reise', title: 'V4',
      date: '2025-06-01', country: 'Peru', country_code: 'PE', region: 'south-america', excerpt: 'x',
      hero_image: { src: 'https://img.example/h', width: 100, height: 50, alt: 'a' },
      coordinates: { lat: -12, lng: -77 }, stops: null, route: null, key_facts: null,
      body_markdown: 'Body', images: {}, status: 'draft',
      created_at: '2025-06-01T10:00:00.000Z', updated_at: '2025-06-02T10:00:00.000Z',
      categories: ['reise'], tags: [], scheduled_at: null,
    };
    const v4 = join(dir, 'db-20260401-000000.json.gz');
    writeFileSync(v4, gzipSync(JSON.stringify({ version: 4, tables: { users: [], posts: [v4Post] } })));

    await restoreDatabase(pool, v4);
    const row = (await pool.query(`SELECT featured, categories, title_image FROM posts WHERE slug='v4-reise'`)).rows[0];
    expect(row.featured).toBe(false);
    expect(row.categories).toEqual(['reise']); // the v4 columns still restore
    expect(row.title_image).toBeNull();
    await pool.query('DELETE FROM posts');
  });

  it('restores a v1 dump (no pages) without wiping existing pages', async () => {
    const { gzipSync } = await import('node:zlib');
    const { writeFileSync } = await import('node:fs');
    await pool.query(`INSERT INTO pages (key,locale,title,body_markdown) VALUES ('about','en','keep','me')
      ON CONFLICT (key,locale) DO UPDATE SET title='keep', body_markdown='me'`);
    await pool.query(`UPDATE pages SET last_save_id='11111111-1111-4111-8111-111111111111',
      last_save_by='22222222-2222-4222-8222-222222222222' WHERE key='about'`);
    const v1 = join(dir, 'db-20250101-000000.json.gz');
    writeFileSync(v1, gzipSync(JSON.stringify({ version: 1, tables: { users: [], posts: [] } })));
    await restoreDatabase(pool, v1);
    const kept = (await pool.query(`SELECT title,last_save_id,last_save_by FROM pages WHERE key='about' AND locale='en'`)).rows[0];
    expect(kept).toEqual({ title: 'keep', last_save_id: null, last_save_by: null });
    const language = (await pool.query('SELECT * FROM site_language')).rows;
    expect(language).toEqual([expect.objectContaining({
      primary_locale: 'de', enabled_locales: ['de', 'en'], locked_at: null, updated_at: expect.any(Date),
    })]);
  });

  it('backfills published_snapshot when restoring a pre-snapshot dump, in the same transaction', async () => {
    // A dump taken BEFORE issue #20 (v2, but no published_snapshot/published_at
    // keys): its published rows must become loader-visible right after the
    // restore — the documented flow is restore → POST /rebuild with no app
    // restart, so restoreDatabase itself must run the backfill, not ensureSchema.
    const { gzipSync } = await import('node:zlib');
    const { writeFileSync } = await import('node:fs');
    const { randomUUID } = await import('node:crypto');
    const oldPost = (locale: 'de' | 'en', slug: string, status: 'draft' | 'published', body: string) => ({
      id: randomUUID(), translation_key: 'legacy-pair', locale, slug, title: 'Legacy', date: '2025-06-01',
      country: 'Peru', country_code: 'PE', region: 'south-america', excerpt: 'x',
      hero_image: { src: 'https://img.example/h', width: 100, height: 50, alt: 'a' },
      coordinates: { lat: -12, lng: -77 }, stops: null, route: null, key_facts: null,
      body_markdown: body, images: {}, status,
      created_at: '2025-06-01T10:00:00.000Z', updated_at: '2025-06-02T10:00:00.000Z',
    });
    const posts = [
      oldPost('de', 'legacy-reise', 'published', 'Live DE'),
      oldPost('en', 'legacy-trip', 'published', 'Live EN'),
      { ...oldPost('de', 'entwurf', 'draft', 'Draft body'), translation_key: 'legacy-draft' },
      { ...oldPost('en', 'draft-story', 'draft', 'Draft body EN'), translation_key: 'legacy-draft' },
    ];
    const pre = join(dir, 'db-20260601-000000.json.gz');
    writeFileSync(pre, gzipSync(JSON.stringify({ version: 2, tables: { users: [], posts } })));

    await restoreDatabase(pool, pre);
    // Published rows are immediately visible to the site loader's query…
    const visible = await pool.query(
      `SELECT slug, published_snapshot->>'body_markdown' AS live, published_at
         FROM posts WHERE status='published' AND published_snapshot IS NOT NULL ORDER BY slug`,
    );
    expect(visible.rows.map((r) => [r.slug, r.live])).toEqual([
      ['legacy-reise', 'Live DE'],
      ['legacy-trip', 'Live EN'],
    ]);
    for (const r of visible.rows) expect(r.published_at).toBeInstanceOf(Date);
    const language = (await pool.query('SELECT * FROM site_language')).rows[0];
    expect(language).toMatchObject({ primary_locale: 'de', enabled_locales: ['de', 'en'], updated_at: expect.any(Date) });
    expect(language.locked_at).toEqual(new Date('2025-06-02T10:00:00.000Z'));
    // …while the draft row stays snapshot-less.
    const draft = (await pool.query(
      `SELECT published_snapshot, published_at FROM posts WHERE slug='entwurf'`,
    )).rows[0];
    expect(draft.published_snapshot).toBeNull();
    expect(draft.published_at).toBeNull();
  });

  it('a current dump round-trips the media library, including profile, tags and folders', async () => {
    // @ai-warning: without this, a restore brings the photos back (they are on
    // disk) but loses every folder, caption and tag — the worst kind of
    // partial recovery. `tags` is text[], which CANNOT round-trip through the
    // JSON.stringify path every other non-scalar column uses.
    const users = pgUserStore(pool);
    const media = pgMediaStore(pool, { baseUrl: 'https://img.example' });
    await pool.query('DELETE FROM media');
    await pool.query('DELETE FROM media_folders');
    await pool.query('DELETE FROM users');
    const u = await users.create({ username: `mediauser-${Date.now()}`, password: 'password123456', isAdmin: true });
    await media.upsert({
      key: 'library/2025/a', folder: 'Island/Sued', title: 'Sonnenaufgang',
      alt: { de: 'DE alt', en: 'EN alt' }, caption: { de: 'Tag 3', en: 'Day 3' },
      tags: ['dawn', 'sea'], status: 'ready',
      width: 3000, height: 2000, origBytes: 10_700_000,
      format: 'jpeg', encoding: { convertJpeg: false, webpQuality: 86, avifQuality: 66 },
      exif: {
        takenAt: new Date('2026-07-04T18:23:11Z'), camera: 'LEICA Q2', lens: 'Summilux', lat: 63.0759, lng: 10.3887,
        focalLength: 28, focalLength35mm: 35, fNumber: 1.7, iso: 200, exposureTime: 0.004,
      },
      uploadedBy: u.id,
    });
    await media.setVariantBytes('library/2025/a', 6_900_000);

    const name = await dumpDatabase(pool, dir);
    const dump = JSON.parse(
      (await import('node:zlib')).gunzipSync((await import('node:fs')).readFileSync(join(dir, name))).toString('utf8'),
    );
    expect(dump.version).toBe(DUMP_VERSION);
    // #570: `SELECT *` carries the exposure columns into the dump as numbers, with no version bump.
    expect(dump.tables.media[0]).toMatchObject({ focal_length: 28, focal_length_35mm: 35, f_number: 1.7, iso: 200, exposure_time: 0.004 });

    await pool.query('DELETE FROM media');
    await pool.query('DELETE FROM media_folders');
    const counts = await restoreDatabase(pool, join(dir, name));
    expect(counts.media).toBe(1);

    const back = await media.get('library/2025/a');
    expect(back).toMatchObject({
      folder: 'Island/Sued', title: 'Sonnenaufgang',
      alt: { de: 'DE alt', en: 'EN alt' }, caption: { de: 'Tag 3', en: 'Day 3' },
      tags: ['dawn', 'sea'], width: 3000, height: 2000,
      origBytes: 10_700_000, variantBytes: 6_900_000, status: 'ready',
      format: 'jpeg', encoding: { convertJpeg: false, webpQuality: 86, avifQuality: 66 },
      thumbSrc: 'https://img.example/library/2025/a-640.jpeg',
      fullSrc: 'https://img.example/library/2025/a-3000.jpeg',
    });
    expect(back?.exif.camera).toBe('LEICA Q2');
    expect(back?.exif.lat).toBeCloseTo(63.0759, 4);
    expect(back?.exif).toMatchObject({ focalLength: 28, focalLength35mm: 35, fNumber: 1.7, iso: 200, exposureTime: 0.004 });
    // Restore ordering: media is deleted BEFORE users, so uploaded_by is not
    // nulled by the users cascade before the rows come back.
    expect(back?.uploadedBy).toBe(u.id);
    expect(await media.folders()).toEqual(expect.arrayContaining(['Island', 'Island/Sued']));
  });

  // #570: the five exposure columns ride in the current format as optional row
  // keys — no DUMP_VERSION bump — so each direction of that choice is pinned.
  describe('media exposure columns', () => {
    const EXPOSURE_COLUMNS = ['focal_length', 'focal_length_35mm', 'f_number', 'iso', 'exposure_time'];
    const base = { status: 'ready' as const, width: 800, height: 600, origBytes: 10, uploadedBy: null };
    const mediaRows = async (db: DbPool) => (await db.query('SELECT * FROM media ORDER BY key')).rows;
    /** Dump `db`, let `edit` rewrite the media rows, and save the result as another dump file. */
    async function editedDump(db: DbPool, name: string, edit: (rows: Record<string, unknown>[]) => void): Promise<string> {
      const dump = JSON.parse(gunzipSync(readFileSync(join(dir, await dumpDatabase(db, dir)))).toString('utf8')) as Dump;
      edit(dump.tables.media ?? []);
      const file = join(dir, name);
      writeFileSync(file, gzipSync(JSON.stringify(dump)));
      return file;
    }
    async function seed(db: DbPool): Promise<void> {
      await db.query('DELETE FROM media');
      await db.query('DELETE FROM media_folders');
      const media = pgMediaStore(db, { baseUrl: 'https://img.example' });
      await media.upsert({ ...base, key: 'library/2025/a', exif: { ...emptyMediaExif(), camera: 'Pixel 9', focalLength: 4.3, focalLength35mm: 24, fNumber: 1.8, iso: 125, exposureTime: 1 / 500 } });
      await media.upsert({ ...base, key: 'library/2025/bare', exif: emptyMediaExif() });
      await media.upsert({ ...base, key: 'library/2025/high', exif: { ...emptyMediaExif(), focalLength: 5000, focalLength35mm: 10_000, fNumber: 512, iso: 10_000_000, exposureTime: 86_400 } });
      await media.upsert({ ...base, key: 'library/2025/low', exif: { ...emptyMediaExif(), focalLength: 0.5, focalLength35mm: 1, fNumber: 0.5, iso: 1, exposureTime: Number.MIN_VALUE } });
    }

    it('round-trips typical values, both ends of every range and NULLs, exactly', async () => {
      await seed(pool);
      const before = await mediaRows(pool);
      expect(before.map((row) => row.exposure_time)).toEqual([1 / 500, null, 86_400, Number.MIN_VALUE]);
      const file = join(dir, await dumpDatabase(pool, dir));
      expect(readDump(file).version).toBe(DUMP_VERSION);
      await pool.query('DELETE FROM media');
      expect((await restoreDatabase(pool, file)).media).toBe(4);
      // toEqual on whole rows: every double survives JSON and the bind bit for bit.
      expect(await mediaRows(pool)).toEqual(before);
    });

    it('restores a fractional integer rounded: iso 100.4 comes back as 100', async () => {
      await seed(pool);
      const file = await editedDump(pool, 'db-20261111-000001.json.gz', (rows) => {
        const row = rows.find((candidate) => candidate.key === 'library/2025/a')!;
        row.iso = 100.4;
        row.focal_length_35mm = 23.6;
      });
      // The raw 100.4 would fail the integer cast and abort the whole restore.
      await restoreDatabase(pool, file);
      const restored = (await mediaRows(pool)).find((row) => row.key === 'library/2025/a');
      expect(restored).toMatchObject({ iso: 100, focal_length_35mm: 24, focal_length: 4.3, f_number: 1.8, exposure_time: 1 / 500 });
    });

    it('restores a dump without the keys (written before #570) with NULLs, losing nothing else', async () => {
      await seed(pool);
      const before = await mediaRows(pool);
      const file = await editedDump(pool, 'db-20261111-000002.json.gz', (rows) => {
        for (const row of rows) for (const column of EXPOSURE_COLUMNS) delete row[column];
      });
      expect(Object.keys(readDump(file).tables.media![0]!).filter((key) => EXPOSURE_COLUMNS.includes(key))).toEqual([]);
      await restoreDatabase(pool, file);
      expect(await mediaRows(pool)).toEqual(before.map((row) => ({
        ...row, focal_length: null, focal_length_35mm: null, f_number: null, iso: null, exposure_time: null,
      })));
    });

    it('refuses an out-of-range or non-numeric value before touching any row', async () => {
      await seed(pool);
      const before = await mediaRows(pool);
      const users = (await pool.query('SELECT count(*)::int AS n FROM users')).rows[0].n;
      for (const [name, value] of [['db-20261111-000003.json.gz', 'four hundred'], ['db-20261111-000004.json.gz', 10_000_001]] as const) {
        const file = await editedDump(pool, name, (rows) => { rows[0]!.iso = value; });
        await expect(restoreDatabase(pool, file)).rejects.toThrow('Invalid media camera metadata in backup.');
      }
      expect(await mediaRows(pool)).toEqual(before);
      expect((await pool.query('SELECT count(*)::int AS n FROM users')).rows[0].n).toBe(users);
    });

    // The documented order is: start the upgraded app once (it migrates), then
    // restore. Done the other way round, the INSERT names columns that do not
    // exist; it must fail INSIDE the transaction, so nothing is half-replaced.
    it('a restore into a database the upgraded app has not migrated fails and rolls back', async () => {
      const schema = `backup570_${randomUUID().replaceAll('-', '')}`;
      await pool.query(`CREATE SCHEMA ${schema}`);
      const scoped = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
      try {
        await ensureSchema(scoped);
        await seedSiteIdentity(scoped);
        await pgUserStore(scoped).create({ username: 'in-the-dump', password: 'password123456', isAdmin: true });
        await seed(scoped);
        const file = join(dir, await dumpDatabase(scoped, dir));

        // The destination: other content, and a `media` table from before #570.
        await scoped.query(`ALTER TABLE media ${EXPOSURE_COLUMNS.map((column) => `DROP COLUMN ${column}`).join(', ')}`);
        await pgUserStore(scoped).create({ username: 'only-live', password: 'password123456', isAdmin: false });
        await scoped.query(`UPDATE media SET title = 'Edited since the dump' WHERE key = 'library/2025/a'`);
        const content = async () => ({
          users: (await scoped.query('SELECT username FROM users ORDER BY username')).rows,
          media: await mediaRows(scoped),
          pages: (await scoped.query('SELECT key, locale, title FROM pages ORDER BY key, locale')).rows,
          identity: (await scoped.query('SELECT revision, site_name FROM site_identity')).rows,
        });
        const before = await content();
        expect(before.users).toEqual([{ username: 'in-the-dump' }, { username: 'only-live' }]);

        await expect(restoreDatabase(scoped, file)).rejects.toMatchObject({ code: '42703' }); // undefined_column
        expect(await content()).toEqual(before);

        // Roll forward as documented: migrate, then the same dump restores in full.
        await ensureSchema(scoped);
        expect((await restoreDatabase(scoped, file)).media).toBe(4);
        const after = await content();
        expect(after.users).toEqual([{ username: 'in-the-dump' }]);
        expect(after.media.find((row) => row.key === 'library/2025/a')).toMatchObject({
          title: '', camera: 'Pixel 9', focal_length: 4.3, focal_length_35mm: 24, f_number: 1.8, iso: 125, exposure_time: 1 / 500,
        });
      } finally {
        await scoped.end();
        await pool.query(`DROP SCHEMA ${schema} CASCADE`);
      }
    }, 60_000);
  });

  it('a v2 dump (no media tables) still restores and leaves media rows to be rescanned', async () => {
    const { gzipSync } = await import('node:zlib');
    const { writeFileSync } = await import('node:fs');
    const v2 = join(dir, 'db-20260102-000000.json.gz');
    writeFileSync(v2, gzipSync(JSON.stringify({
      version: 2, createdAt: new Date().toISOString(),
      tables: { users: [], posts: [], pages: [] },
    })));
    const counts = await restoreDatabase(pool, v2);
    expect(counts.media).toBe(0);
  });

  it('a v3 dump (no categories/tags/scheduled_at keys) restores those columns at their defaults', async () => {
    const now = new Date().toISOString();
    const row = (locale: 'de' | 'en', slug: string) => ({
      id: randomUUID(), translation_key: 'v3-tk', locale, slug, title: 'V3', date: '2026-02-02',
      country: 'X', country_code: 'RO', region: 'europe', excerpt: 'x',
      hero_image: { src: 'https://img.example/x', width: 100, height: 50, alt: 'a' },
      coordinates: { lat: 45, lng: 25 }, stops: null, route: null, key_facts: null,
      body_markdown: 'b', images: {}, status: 'draft', created_at: now, updated_at: now,
      published_snapshot: null, published_at: null,
    });
    const v3 = join(dir, 'db-20260103-000000.json.gz');
    writeFileSync(v3, gzipSync(JSON.stringify({
      version: 3, createdAt: now,
      tables: { users: [], posts: [row('de', 'v3-reise'), row('en', 'v3-trip')], pages: [], media: [], media_folders: [] },
    })));
    const counts = await restoreDatabase(pool, v3);
    expect(counts.posts).toBe(2);
    const back = (await pool.query(
      `SELECT categories, tags, scheduled_at FROM posts WHERE translation_key='v3-tk' ORDER BY locale`,
    )).rows as { categories: string[]; tags: string[]; scheduled_at: Date | null }[];
    expect(back).toHaveLength(2);
    for (const r of back) {
      expect(r.categories).toEqual([]);
      expect(r.tags).toEqual([]);
      expect(r.scheduled_at).toBeNull();
    }
  });

  it('dumps every content column of posts and excludes exactly its operational receipt columns', async () => {
    // @ai-warning: dumpDatabase uses an explicit column list for posts (to_char
    // on `date`), so a column added in db.ts without touching backup.ts is
    // silently absent from every dump and reset on restore — exactly how
    // categories/tags/scheduled_at were lost (issue #107). This diff is the
    // only thing that catches the next one.
    // #305's two operational receipts are intentionally invalidated by restore,
    // never content. Keep this exclusion exact so future content columns remain guarded.
    const posts = pgPostStore(pool);
    await pool.query('DELETE FROM posts');
    await posts.upsertDraft({
      translationKey: '', status: 'draft',
      shared: { date: '2026-03-03', countryCode: 'RO', region: 'europe', coordinates: { lat: 45, lng: 25 } },
      de: { locale: 'de', slug: 'cols-reise', title: 'C', excerpt: 'x', country: 'Rumänien', heroImage: { src: 'https://img.example/x', width: 100, height: 50, alt: 'a' }, bodyMarkdown: 'b', images: {} },
      en: { locale: 'en', slug: 'cols-trip', title: 'C', excerpt: 'x', country: 'Romania', heroImage: { src: 'https://img.example/x', width: 100, height: 50, alt: 'a' }, bodyMarkdown: 'b', images: {} },
    });
    const name = await dumpDatabase(pool, dir);
    const dump = JSON.parse(gunzipSync(readFileSync(join(dir, name))).toString('utf8')) as {
      tables: { posts: Record<string, unknown>[] };
    };
    const schemaCols = (await pool.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name = 'posts'`,
    )).rows.map((r) => r.column_name as string).sort();
    expect(dump.tables.posts).toHaveLength(2);
    expect(schemaCols).toEqual(expect.arrayContaining(['last_save_id', 'last_save_by']));
    expect(Object.keys(dump.tables.posts[0] ?? {}).sort()).toEqual(schemaCols.filter(name => name !== 'last_save_id' && name !== 'last_save_by'));
  });

  // Reader comments (#204): schema migration, store, delete-with-post, dump v8.
  describe('comments', () => {
    const pair = (slug: string) => ({
      translationKey: '', status: 'draft' as const,
      shared: { date: '2026-03-03', countryCode: 'RO', region: 'europe', coordinates: { lat: 45, lng: 25 } },
      de: { locale: 'de' as const, slug: `${slug}-de`, title: 'C', excerpt: 'x', country: 'X', heroImage: { src: 'https://img.example/x', width: 100, height: 50, alt: 'a' }, bodyMarkdown: 'b', images: {} },
      en: { locale: 'en' as const, slug: `${slug}-en`, title: 'C', excerpt: 'x', country: 'X', heroImage: { src: 'https://img.example/x', width: 100, height: 50, alt: 'a' }, bodyMarkdown: 'b', images: {} },
    });
    const count = async (tk?: string) => Number((await pool.query(
      tk ? `SELECT count(*) AS n FROM comments WHERE translation_key=$1` : `SELECT count(*) AS n FROM comments`, tk ? [tk] : [],
    )).rows[0].n);

    it('ensureSchema migrates the legacy two-status table shape: is_author column, 4-value CHECK, moderation index', async () => {
      await pool.query('DELETE FROM comments');
      await pool.query('DROP INDEX IF EXISTS comments_status_idx');
      await pool.query('ALTER TABLE comments DROP COLUMN is_author');
      await pool.query('ALTER TABLE comments DROP CONSTRAINT comments_status_check');
      await pool.query(`ALTER TABLE comments ADD CONSTRAINT comments_status_check CHECK (status IN ('pending','approved'))`);
      await ensureSchema(pool);
      await ensureSchema(pool); // idempotent
      const cols = (await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name='comments'`)).rows.map((r) => r.column_name);
      expect(cols).toContain('is_author');
      const def = (await pool.query(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname='comments_status_check'`)).rows[0].d as string;
      expect(def).toContain('rejected');
      expect(def).toContain('spam');
      const idx = (await pool.query(`SELECT indexname FROM pg_indexes WHERE tablename='comments'`)).rows.map((r) => r.indexname);
      expect(idx).toEqual(expect.arrayContaining(['comments_post_idx', 'comments_status_idx']));
      await expect(pool.query(
        `INSERT INTO comments (id, translation_key, locale, name, body, status) VALUES ($1,'x','de','n','b','bogus')`, [randomUUID()],
      )).rejects.toMatchObject({ code: '23514' });
    });

    it('pg store: create is always pending with no email; moderation, author reply, listApproved order', async () => {
      const posts = pgPostStore(pool);
      const comments = pgCommentStore(pool);
      await pool.query('DELETE FROM posts');
      const p = await posts.upsertDraft(pair('cmt'));
      const tk = p.translationKey;
      const a = await comments.create({ translationKey: tk, locale: 'de', name: ' Reader\u200b ', body: 'first\r\nline', email: 'r@example.com', ...({ status: 'approved' } as object) });
      expect(a).toMatchObject({ status: 'pending', isAuthor: false, email: null, name: 'Reader', body: 'first\nline', locale: 'de' });
      const row = (await pool.query(`SELECT email, status, is_author FROM comments WHERE id=$1`, [a.id])).rows[0];
      expect(row).toEqual({ email: null, status: 'pending', is_author: false });
      expect(await comments.listApproved(tk)).toEqual([]);
      const b = await comments.create({ translationKey: tk, locale: 'en', name: 'B', body: 'second' });
      expect(await comments.setStatus(b.id, 'spam')).toBe(true);
      expect((await comments.listForAdmin({ status: 'spam' })).map((c) => c.id)).toEqual([b.id]);
      expect((await comments.listForAdmin()).map((c) => c.id)).toEqual([a.id]);
      expect(await comments.approve(a.id)).toBe(true);
      const reply = await comments.replyAsAuthor({ translationKey: tk, body: 'Thanks!', postedLocale: 'en' }, 'Simon');
      expect(reply).toMatchObject({ status: 'approved', isAuthor: true, name: 'Simon', locale: 'en' });
      expect((await comments.listApproved(tk)).map((c) => [c.name, c.isAuthor])).toEqual([['Reader', false], ['Simon', true]]);
      expect((await comments.listApproved(tk, 'en')).map((c) => c.name)).toEqual(['Simon']);
      expect(await comments.setStatus('not-a-uuid', 'approved')).toBe(false);
      await expect(comments.setStatus(a.id, 'bogus' as never)).rejects.toThrow(/invalid status/);
      expect(await comments.remove(b.id)).toBe(true);
      expect(await comments.remove(b.id)).toBe(false);
    });

    it('pgPostStore.remove deletes the thread with the post; ensureSchema sweeps orphans', async () => {
      const posts = pgPostStore(pool);
      const comments = pgCommentStore(pool);
      await pool.query('DELETE FROM posts');
      await pool.query('DELETE FROM comments');
      const doomed = await posts.upsertDraft(pair('doomed'));
      const kept = await posts.upsertDraft(pair('kept'));
      await comments.create({ translationKey: doomed.translationKey, locale: 'de', name: 'A', body: 'x' });
      await comments.create({ translationKey: kept.translationKey, locale: 'de', name: 'A', body: 'x' });
      await posts.remove(doomed.translationKey);
      expect(await count(doomed.translationKey)).toBe(0);
      expect(await count(kept.translationKey)).toBe(1);
      await pool.query(
        `INSERT INTO comments (id, translation_key, locale, name, body) VALUES ($1,'ghost-post','de','n','b')`, [randomUUID()],
      );
      await ensureSchema(pool);
      expect(await count('ghost-post')).toBe(0);
      expect(await count(kept.translationKey)).toBe(1);
      expect(await comments.removeByTranslationKey(kept.translationKey)).toBe(1);
    });

    it('round-trips moderation and retention without identifiers, credentials or executable checks', async () => {
      const posts = pgPostStore(pool);
      const comments = pgCommentStore(pool);
      await pool.query('DELETE FROM posts');
      await pool.query('DELETE FROM comments');
      const p = await posts.upsertDraft({ ...pair('v8'), shared: { ...pair('v8').shared, commentsEnabled: false } });
      const tk = p.translationKey;
      const a = await comments.create({ translationKey: tk, locale: 'de', name: 'A', body: 'x' });
      await comments.setStatus(a.id, 'rejected');
      const r = await comments.replyAsAuthor({ translationKey: tk, body: 'reply' }, 'Simon');
      const spam = await comments.create({ translationKey: tk, locale: 'de', name: 'B', body: 'offer' },
        { ruleReason: 'Links and repeated text', queueCheck: false });
      const queued = await comments.create({ translationKey: tk, locale: 'de', name: 'C', body: 'review' },
        { ruleReason: null, queueCheck: true });
      const file = join(dir, await dumpDatabase(pool, dir));
      const dump = readDump(file);
      expect(dump.tables.comments).toHaveLength(4);
      const spamDump = dump.tables.comments!.find((row) => row.id === spam.id)!;
      expect(spamDump).toMatchObject({ decision_source: 'rule', decision_reason: 'Links and repeated text', spam_at: expect.any(String) });
      const schemaCols = (await pool.query(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'comments'
           AND column_name NOT IN ('email', 'sender_hash', 'check_due', 'check_attempts', 'check_id')`,
      )).rows.map((x) => x.column_name as string).sort();
      expect(Object.keys(dump.tables.comments![0]!).sort()).toEqual(schemaCols);

      await pool.query('DELETE FROM posts');
      await pool.query('DELETE FROM comments');
      const counts = await restoreDatabase(pool, file);
      expect(counts.comments).toBe(4);
      const back = (await pool.query(`SELECT id, status, is_author, sender_hash, email, decision_source, decision_reason,
         spam_at, check_due FROM comments`)).rows;
      expect(back).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: a.id, status: 'rejected', is_author: false, decision_source: 'manual' }),
        expect.objectContaining({ id: r.id, status: 'approved', is_author: true }),
        expect.objectContaining({ id: spam.id, status: 'spam', decision_source: 'rule', decision_reason: 'Links and repeated text',
          spam_at: new Date(String(spamDump.spam_at)) }),
        expect.objectContaining({ id: queued.id, status: 'pending' }),
      ]));
      for (const row of back) expect(row).toMatchObject({ email: null, sender_hash: null, check_due: null });
      expect((await posts.get(tk))?.shared.commentsEnabled).toBe(false);
    });

    it('restores v16 SEO titles but starts a fresh retention period for pre-moderation spam', async () => {
      await pool.query('DELETE FROM comments');
      await pool.query('DELETE FROM posts');
      const { translationKey } = await pgPostStore(pool).upsertDraft(pair('legacy-spam'));
      await pool.query("UPDATE posts SET seo_title='Alpenwanderung' WHERE locale='de'");
      const file = join(dir, await dumpDatabase(pool, dir));
      const dump = readDump(file);
      expect(dump.version).toBeGreaterThan(16);
      const id = randomUUID();
      dump.tables.comments = [{ id, translation_key: translationKey, locale: 'de', name: 'Reader', body: 'Offer',
        status: 'spam', is_author: false, created_at: '2020-01-01T00:00:00.000Z' }];
      writeFileSync(file, gzipSync(JSON.stringify({ ...dump, version: 16 })));
      await pool.query('DELETE FROM posts');
      await restoreDatabase(pool, file);
      expect((await pool.query("SELECT seo_title FROM posts WHERE locale='de'")).rows[0].seo_title).toBe('Alpenwanderung');
      expect((await pool.query(`SELECT status, spam_at > now() - interval '1 minute' AS fresh
        FROM comments WHERE id=$1`, [id])).rows[0]).toEqual({ status: 'spam', fresh: true });
    });

    it('restore does not trust comment rows: unknown status → pending, non-boolean is_author → false, email dropped', async () => {
      const now = new Date().toISOString();
      const post = {
        id: randomUUID(), translation_key: 'untrusted', locale: 'de', slug: 'untrusted-de', title: 'U', date: '2026-02-02',
        country: 'X', country_code: 'RO', region: 'europe', excerpt: 'x',
        hero_image: { src: 'https://img.example/x', width: 100, height: 50, alt: 'a' },
        coordinates: { lat: 45, lng: 25 }, body_markdown: 'b', images: {}, status: 'draft', created_at: now, updated_at: now,
      };
      const cid = randomUUID();
      const f = join(dir, 'db-20260801-000000.json.gz');
      writeFileSync(f, gzipSync(JSON.stringify({
        version: 8, createdAt: now,
        tables: {
          users: [], posts: [post],
          comments: [{ id: cid, translation_key: 'untrusted', locale: 'de', name: 'n', body: 'b', status: 'published', is_author: 'true', email: 'x@example.com', sender_hash: 'legacy', created_at: now }],
        },
      })));
      await restoreDatabase(pool, f);
      const row = (await pool.query(`SELECT status, is_author, email, sender_hash FROM comments WHERE id=$1`, [cid])).rows[0];
      expect(row).toEqual({ status: 'pending', is_author: false, email: null, sender_hash: null });
      // comments_enabled absent from the row → the column default (true).
      expect((await pool.query(`SELECT comments_enabled FROM posts WHERE translation_key='untrusted'`)).rows[0].comments_enabled).toBe(true);
    });

    it('restoring a v<=7 dump (no comments key) empties the comments table', async () => {
      const posts = pgPostStore(pool);
      const comments = pgCommentStore(pool);
      await pool.query('DELETE FROM posts');
      const p = await posts.upsertDraft(pair('old'));
      await comments.create({ translationKey: p.translationKey, locale: 'de', name: 'A', body: 'x' });
      expect(await count()).toBeGreaterThan(0);
      const v7 = join(dir, 'db-20260701-000000.json.gz');
      writeFileSync(v7, gzipSync(JSON.stringify({ version: 7, createdAt: new Date().toISOString(), tables: { users: [], posts: [] } })));
      const counts = await restoreDatabase(pool, v7);
      expect(counts.comments).toBe(0);
      expect(await count()).toBe(0);
    });
  });

  // The restore CLI (issue #114): spawned exactly as production runs it. Each
  // case seeds `alice`, dumps, adds `bob`, then restores that dump — so "the
  // rows about to be replaced" (alice + bob) differ from the dump (alice) and
  // both the refusal and the pre-restore dump are observable in the database.
  describe('restore CLI', () => {
    const usernames = async () =>
      (await pool.query('SELECT username FROM users ORDER BY username')).rows.map((r) => r.username);
    const preDumps = (backupDir: string) => {
      try { return readdirSync(join(backupDir, 'db')).filter((n) => BACKUP_FILE_RE.test(n)); } catch { return []; }
    };
    const usersIn = (dumpPath: string) => readDump(dumpPath).tables.users.map((u) => String(u.username)).sort();
    async function seed(): Promise<{ dumpFile: string; backupDir: string; env: NodeJS.ProcessEnv }> {
      await pool.query('DELETE FROM posts');
      await pool.query('DELETE FROM users');
      const users = pgUserStore(pool);
      await users.create({ username: 'alice', password: 'password-alice', isAdmin: true });
      const dumpDir = await mkdtemp(join(tmpdir(), 'bk-cli-src-'));
      const dumpFile = join(dumpDir, await dumpDatabase(pool, dumpDir));
      await users.create({ username: 'bob', password: 'password-bob-1', isAdmin: false });
      const backupDir = await realpath(await mkdtemp(join(tmpdir(), 'bk-cli-dst-')));
      // Restore now durably fences its data root. Never inherit the developer's
      // storage path or fall back to the container-only /data/images in CI.
      const storageDir = join(backupDir, 'data', 'images');
      return { dumpFile, backupDir, env: { ...process.env, DATABASE_URL: url!, BACKUP_DIR: backupDir, STORAGE_DIR: storageDir } };
    }

    it('without --yes and no confirmation line (stdin EOF) it aborts: no rows touched, no pre-dump written', async () => {
      const { dumpFile, backupDir, env } = await seed();
      const r = await runCli(['restore', dumpFile], env);
      expect(r.code).toBe(1);
      // The summary names the target and both row sets before asking.
      expect(r.stdout).toContain('target database: ');
      expect(r.stdout).not.toContain('sw:sw@'); // never echo credentials
      expect(r.stdout).toMatch(/dump: .*users 1, posts 0/);
      expect(r.stdout).toMatch(/about to REPLACE the live rows: users 2, posts 0/);
      expect(r.stderr).toContain('aborted; nothing was changed');
      expect(await usernames()).toEqual(['alice', 'bob']);
      expect(preDumps(backupDir)).toEqual([]);
    }, 30_000);

    it('with --yes it writes a pre-restore dump of the replaced rows into BACKUP_DIR/db, then restores', async () => {
      const { dumpFile, backupDir, env } = await seed();
      const r = await runCli(['restore', '--yes', dumpFile], env);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain('identity: restored stored identity and assets.');
      const written = preDumps(backupDir);
      expect(written).toHaveLength(1);
      const preDumpPath = join(backupDir, 'db', written[0]!);
      // The pre-dump captures the state BEFORE the wipe (alice + bob) …
      expect(usersIn(preDumpPath)).toEqual(['alice', 'bob']);
      // … and the database now matches the restored dump (alice only).
      expect(await usernames()).toEqual(['alice']);
      // The undo path: the pre-dump is itself a restorable dump. Run
      // back-to-back — usually within the same UTC second — so this also pins
      // that the undo's OWN pre-dump never overwrites the file being restored
      // (dump names have one-second resolution; the CLI steers past the clash).
      const undo = await runCli(['restore', '--yes', preDumpPath], env);
      expect(undo.code).toBe(0);
      expect(await usernames()).toEqual(['alice', 'bob']);
      expect(preDumps(backupDir)).toHaveLength(2);
      expect(usersIn(preDumpPath)).toEqual(['alice', 'bob']);
    }, 60_000);

    it.each([11, 12])('previews and confirms a locked cross-mode v%i restore, with the live mode in its undo dump', async version => {
      await pool.query("UPDATE site_language SET primary_locale='de',enabled_locales=ARRAY['de','en'],locked_at=NULL");
      const { dumpFile, backupDir, env } = await seed();
      if (version === 11) {
        const dump = readDump(dumpFile);
        dump.version = version;
        delete dump.tables.journeys; delete dump.tables.journey_locales; delete dump.tables.journey_members;
        delete dump.tables.site_language;
        writeFileSync(dumpFile, gzipSync(JSON.stringify(dump)));
      }
      await pool.query("UPDATE site_language SET primary_locale='en',enabled_locales=ARRAY['en'],locked_at=now()");
      try {
        const refused = await runCli(['restore', '--yes', dumpFile], env);
        expect(refused.code).toBe(1);
        expect(refused.stdout).toContain('live EN, EN primary (locked); dump DE+EN, DE primary');
        expect(refused.stderr).toContain('--accept-language-change');
        expect(await usernames()).toEqual(['alice', 'bob']);
        expect(preDumps(backupDir)).toEqual([]);
        const restored = await runCli(['restore', '--yes', '--accept-language-change', dumpFile], env);
        expect(restored.code).toBe(0);
        expect(await usernames()).toEqual(['alice']);
        expect((await pool.query('SELECT primary_locale,enabled_locales FROM site_language')).rows[0])
          .toEqual({ primary_locale: 'de', enabled_locales: ['de', 'en'] });
        const undo = readDump(join(backupDir, 'db', preDumps(backupDir)[0]!));
        expect(undo.tables.site_language?.[0]).toMatchObject({ primary_locale: 'en', enabled_locales: ['en'], locked_at: expect.any(String) });
      } finally {
        await pool.query("UPDATE site_language SET primary_locale='de',enabled_locales=ARRAY['de','en'],locked_at=NULL");
      }
    }, 60_000);

    it('a "yes" line on stdin confirms; anything else aborts', async () => {
      const { dumpFile, env } = await seed();
      const no = await runCli(['restore', dumpFile], env, 'no\n');
      expect(no.code).toBe(1);
      expect(await usernames()).toEqual(['alice', 'bob']);
      const yes = await runCli(['restore', dumpFile], env, 'yes\n');
      expect(yes.code).toBe(0);
      expect(await usernames()).toEqual(['alice']);
    }, 60_000);

    it('two --yes restores in quick succession keep BOTH pre-dumps (a name is never reused)', async () => {
      // Same external source, back to back — usually within one UTC second.
      // The second run's pre-dump (state: alice) must not land on the first
      // run's name and overwrite its content (state: alice + bob).
      const { dumpFile, backupDir, env } = await seed();
      const first = await runCli(['restore', '--yes', dumpFile], env);
      const second = await runCli(['restore', '--yes', dumpFile], env);
      expect(first.code).toBe(0);
      expect(second.code).toBe(0);
      const written = preDumps(backupDir).sort();
      expect(written).toHaveLength(2);
      expect(usersIn(join(backupDir, 'db', written[0]!))).toEqual(['alice', 'bob']);
      expect(usersIn(join(backupDir, 'db', written[1]!))).toEqual(['alice']);
    }, 60_000);

    it('aborts before the transaction when the pre-restore dump cannot be written', async () => {
      const { dumpFile, env } = await seed();
      // BACKUP_DIR under a regular file: mkdir of `<file>/db` fails with ENOTDIR.
      const r = await runCli(['restore', '--yes', dumpFile], { ...env, BACKUP_DIR: dumpFile });
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('pre-restore dump into');
      expect(r.stderr).toContain('restore aborted, nothing was changed');
      expect(await usernames()).toEqual(['alice', 'bob']);
    }, 30_000);

    it('announces a legacy restore and includes the replaced identity in the undo set', async () => {
      const { dumpFile, backupDir, env } = await seed();
      const old = readDump(dumpFile);
      old.version = 10;
      delete old.tables.journeys; delete old.tables.journey_locales; delete old.tables.journey_members;
      delete old.tables.site_identity; delete old.tables.site_identity_assets;
      writeFileSync(dumpFile, gzipSync(JSON.stringify(old)));
      await pool.query("UPDATE site_identity SET site_name='Undo journal', canonical_origin='https://restore.example'");
      const r = await runCli(['restore', '--yes', dumpFile], env);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain('identity: restored legacy brand (dump predates identity). Review Settings → Site identity');
      expect((await pool.query('SELECT site_name, seed_source, canonical_origin, saved_at FROM site_identity')).rows[0])
        .toEqual({ site_name: "Simon's Wanderlust", seed_source: 'restored-legacy', canonical_origin: 'https://restore.example', saved_at: null });
      const undo = readDump(join(backupDir, 'db', preDumps(backupDir)[0]!));
      expect(undo.tables.site_identity![0]!.site_name).toBe('Undo journal');
    }, 30_000);

    it('rejects malformed identity before undo capture or any database replacement', async () => {
      const { dumpFile, backupDir, env } = await seed();
      const malformed = readDump(dumpFile);
      malformed.tables.site_identity![0]!.localized = { tagline: { de: 'valid', en: 42 } };
      writeFileSync(dumpFile, gzipSync(JSON.stringify(malformed)));
      const r = await runCli(['restore', '--yes', dumpFile], env);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('tagline.en');
      expect(await usernames()).toEqual(['alice', 'bob']);
      expect(preDumps(backupDir)).toEqual([]);
    }, 30_000);

    it('refuses an unsupported dump version before writing a pre-dump', async () => {
      const { backupDir, env } = await seed();
      const bad = join(dir, 'db-20260102-000000.json.gz');
      writeFileSync(bad, gzipSync(JSON.stringify({ version: DUMP_VERSION + 1, tables: { users: [], posts: [] } })));
      const r = await runCli(['restore', '--yes', bad], env);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(`unsupported dump version ${DUMP_VERSION + 1}`);
      expect(await usernames()).toEqual(['alice', 'bob']);
      expect(preDumps(backupDir)).toEqual([]);
    }, 30_000);
  });
});
