import { publishTokens } from './publish-tokens.js';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { scheduler } from 'node:timers/promises';
import { describe, expect, it, beforeAll, afterAll, vi } from 'vitest';
import { createPool, ensureSchema, type DbPool } from '../src/db.js';
import { pgUserStore, verifyPassword, UserExistsError, UsernamePolicyError } from '../src/users.js';
import { pgSessionStore } from '../src/sessions.js';
import { pgPostStore, PostError, REVISION_CAP } from '../src/posts.js';
import { lockPostPair } from '../src/post-pair-lock.js';
import * as bodyContent from '../src/body-content.js';
import { renderPostToMdx } from '../src/export.js';
import { prepareTranslation, validateTranslation } from '../../site/src/lib/article-translation.js';

const url = process.env.TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;

beforeAll(async () => {
  if (!url) return;
  const pool = createPool(url);
  try {
    await ensureSchema(pool);
    // Sibling language suites may leave this shared scratch DB in any mode.
    await pool.query(`UPDATE site_language SET primary_locale='de', enabled_locales=ARRAY['de','en'],
      locked_at=(SELECT min(published_at) FROM posts), updated_at=clock_timestamp() WHERE id=true`);
  } finally { await pool.end(); }
});

maybe('postgres stores (integration)', () => {
  let pool: DbPool;
  beforeAll(async () => {
    pool = createPool(url!);
    await ensureSchema(pool);
    await pool.query('DELETE FROM sessions'); await pool.query('DELETE FROM users');
    // The 'about' page seed is asserted verbatim below. Other integration suites
    // (pages.integration, backup.integration) intentionally mutate the same
    // key/locale rows against a shared scratch DB, so re-wipe + re-seed here to
    // make this suite's assertion independent of sibling test file ordering.
    await pool.query(`DELETE FROM pages WHERE key = 'about'`);
    await ensureSchema(pool);
  });
  afterAll(async () => { await pool.end(); });

  it('round-trips a user and enforces unique username', async () => {
    const users = pgUserStore(pool);
    const u = await users.create({ username: 'Simon', password: 'password123456', isAdmin: true });
    expect((await users.findByUsername('simon'))?.id).toBe(u.id);
    await expect(users.create({ username: 'simon', password: 'password-x-1234', isAdmin: false })).rejects.toBeInstanceOf(UserExistsError);
    // #131: the store, not just the route, refuses a policy-violating name.
    await expect(users.create({ username: `${Date.now()} spaced`, password: 'password123456', isAdmin: false })).rejects.toBeInstanceOf(UsernamePolicyError);
  });

  it('findById returns null for malformed (no 22P02) and unknown ids', async () => {
    const users = pgUserStore(pool);
    await expect(users.findById('not-a-uuid')).resolves.toBeNull();
    await expect(users.findById(randomUUID())).resolves.toBeNull();
  });

  it('creates and finds a session, and expires it', async () => {
    const users = pgUserStore(pool);
    const sessions = pgSessionStore(pool);
    const u = await users.create({ username: `u${Date.now()}`, password: 'password123456', isAdmin: false });
    const token = await sessions.create(u.id, 60_000);
    expect((await sessions.find(token))?.userId).toBe(u.id);
    const expired = await sessions.create(u.id, -1);
    expect(await sessions.find(expired)).toBeNull();
  });

  it('setPassword round-trips (new verifies, old does not) and throws for an unknown id', async () => {
    const users = pgUserStore(pool);
    const u = await users.create({ username: `pw${Date.now()}`, password: 'old-password-1', isAdmin: false });
    await users.setPassword(u.id, 'new-password-1');
    const after = await users.findByUsername(u.username);
    expect(verifyPassword('new-password-1', after!.passwordHash)).toBe(true);
    expect(verifyPassword('old-password-1', after!.passwordHash)).toBe(false);
    await expect(users.setPassword(randomUUID(), 'password-x-1234')).rejects.toThrow('user not found');
  });

  it('set-password CLI end-to-end: argv path updates the hash; unknown user exits 1 with a clean one-liner', async () => {
    const { runCli } = await import('./run-cli.js');
    const users = pgUserStore(pool);
    const name = `cli${Date.now()}`;
    await users.create({ username: name, password: 'old-password-1', isAdmin: false });
    const ok = await runCli(['set-password', name, 'cli-new-password'], { ...process.env, DATABASE_URL: url! });
    expect(ok.code).toBe(0);
    expect(ok.stdout).toContain(`password updated for ${name}`);
    const after = await users.findByUsername(name);
    expect(verifyPassword('cli-new-password', after!.passwordHash)).toBe(true);
    expect(verifyPassword('old-password-1', after!.passwordHash)).toBe(false);
    const ghost = `ghost-${Date.now()}`;
    const bad = await runCli(['set-password', ghost, 'ghost-password-1'], { ...process.env, DATABASE_URL: url! });
    expect(bad.code).toBe(1);
    expect(bad.stderr.trim()).toBe(`user not found: ${ghost}`); // clean message, no stack trace
  }, 30_000);

  it('destroyAllForUser removes only that user\'s sessions', async () => {
    const users = pgUserStore(pool);
    const sessions = pgSessionStore(pool);
    const u1 = await users.create({ username: `da1-${Date.now()}`, password: 'password123456', isAdmin: false });
    const u2 = await users.create({ username: `da2-${Date.now()}`, password: 'password123456', isAdmin: false });
    const t1a = await sessions.create(u1.id, 60_000);
    const t1b = await sessions.create(u1.id, 60_000);
    const t2 = await sessions.create(u2.id, 60_000);
    await sessions.destroyAllForUser(u1.id);
    expect(await sessions.find(t1a)).toBeNull();
    expect(await sessions.find(t1b)).toBeNull();
    expect((await sessions.find(t2))?.userId).toBe(u2.id);
  });

  it('creates and seeds the pages table (About)', async () => {
    const { rows } = await pool.query(
      `SELECT locale, title, body_markdown FROM pages WHERE key='about' ORDER BY locale`,
    );
    expect(rows.map((r) => r.locale)).toEqual(['de', 'en']);
    const de = rows.find((r) => r.locale === 'de');
    expect(de.title).toBe('Über mich');
    expect(de.body_markdown).toContain('Leidenschaft');
  });

  // ensureSchema runs on EVERY boot (main.ts), so it must be re-runnable
  // against a database that already has the full schema plus live data — the
  // contract the column-migrations section in db.ts relies on.
  it('ensureSchema is re-runnable against a populated database', async () => {
    const users = pgUserStore(pool);
    const u = await users.create({ username: `rerun-${Date.now()}`, password: 'password123456', isAdmin: false });
    await pool.query(`UPDATE pages SET title='Edited by author' WHERE key='about' AND locale='de'`);
    // Populate posts too: future appended ALTERs (e.g. a NOT NULL column
    // missing its DEFAULT) only fail on tables that HAVE rows, and posts is
    // the table column migrations will target first.
    const stamp = Date.now();
    const post = await pgPostStore(pool).upsertDraft({
      translationKey: '', status: 'draft',
      shared: { date: '2024-10-03', countryCode: 'RO', region: 'europe', coordinates: { lat: 1, lng: 2 } },
      de: { locale: 'de', slug: `rerun-de-${stamp}`, title: 'T', excerpt: 'e', country: 'X', heroImage: { src: 'https://i/h', width: 10, height: 10, alt: 'a' }, bodyMarkdown: '## b', images: {} },
      en: { locale: 'en', slug: `rerun-en-${stamp}`, title: 'T', excerpt: 'e', country: 'X', heroImage: { src: 'https://i/h', width: 10, height: 10, alt: 'a' }, bodyMarkdown: '## b', images: {} },
    });

    await expect(ensureSchema(pool)).resolves.toBeUndefined();

    // Existing rows survive the re-run...
    expect((await users.findByUsername(u.username))?.id).toBe(u.id);
    expect((await pgPostStore(pool).get(post.translationKey))?.de.slug).toBe(`rerun-de-${stamp}`);
    // ...and the About seed (ON CONFLICT DO NOTHING) does not clobber edits.
    const { rows } = await pool.query(`SELECT title FROM pages WHERE key='about' AND locale='de'`);
    expect(rows[0].title).toBe('Edited by author');
  });
});

maybe('pgPostStore (integration)', () => {
  const base = {
    translationKey: '', status: 'draft' as const,
    shared: { date: '2024-10-03', countryCode: 'RO', region: 'europe', coordinates: { lat: 1, lng: 2 } },
    de: { locale: 'de' as const, slug: 'de-slug', title: 'T', excerpt: 'e', country: 'X', heroImage: { src: 'https://i/h', width: 10, height: 10, alt: 'a' }, bodyMarkdown: '## b', images: {} },
    en: { locale: 'en' as const, slug: 'en-slug', title: 'T', excerpt: 'e', country: 'X', heroImage: { src: 'https://i/h', width: 10, height: 10, alt: 'a' }, bodyMarkdown: '## b', images: {} },
  };

  it('keeps SEO-only edits private, versioned and conflict-checked, including legacy snapshots', async () => {
    const pool = createPool(url!);
    try {
      const store = pgPostStore(pool);
      const slug = `seo-${randomUUID()}`;
      const { translationKey: tk } = await store.upsertDraft({ ...base,
        de: { ...base.de, slug, seoTitle: '  Tipps für Budapest  ' }, en: { ...base.en, slug },
      });
      await store.publish(tk, await publishTokens(store, tk));
      await pool.query(`UPDATE posts SET published_snapshot=published_snapshot-'seo_title' WHERE translation_key=$1 AND locale='en'`, [tk]);
      await ensureSchema(pool);
      const live = (await store.get(tk))!;
      expect(live.publication).toMatchObject({ draftDiffers: false });
      const draft = await store.upsertDraft({ ...live, de: { ...live.de, seoTitle: '' },
        en: { ...live.en, seoTitle: 'Budapest highlights' } }, live.updatedAt);
      expect(draft.publication).toMatchObject({ draftDiffers: true });
      expect(draft.de.seoTitle).toBeUndefined();
      expect(draft.en.seoTitle).toBe('Budapest highlights');
      await expect(store.upsertDraft(live, live.updatedAt)).rejects.toMatchObject({ code: 'conflict' });
      const revision = (await store.listRevisions(tk))[0]!;
      const previous = (await store.getRevision(tk, revision.id))!.snapshot;
      expect(previous.de.seoTitle).toBe('Tipps für Budapest');
      expect(previous.en.seoTitle).toBeUndefined();
      const titles = async () => (await pool.query(
        `SELECT locale, published_snapshot->>'seo_title' AS title FROM posts WHERE translation_key=$1 ORDER BY locale`, [tk],
      )).rows;
      expect(await titles()).toEqual([{ locale: 'de', title: 'Tipps für Budapest' }, { locale: 'en', title: null }]);
      expect((await store.titleCandidates('de')).filter(row => row.translationKey === tk).map(row => row.seoTitle))
        .toEqual(expect.arrayContaining([null, 'Tipps für Budapest']));
      await store.publish(tk, await publishTokens(store, tk));
      expect(await titles()).toEqual([{ locale: 'de', title: null }, { locale: 'en', title: 'Budapest highlights' }]);
      expect((await store.get(tk))?.publication).toMatchObject({ draftDiffers: false });
    } finally { await pool.end(); }
  });

  it('round-trips title images and keeps live snapshots isolated through schema reruns and removal', async () => {
    const pool = createPool(url!);
    try {
      await ensureSchema(pool);
      const store = pgPostStore(pool);
      const slug = `title-${randomUUID()}`;
      const titleImage = { src: 'https://i/title', width: 2400, height: 800, alt: 'Panorama',
        format: 'jpeg' as const, focus: { x: 20, y: 40 } };
      const saved = await store.upsertDraft({ ...base,
        de: { ...base.de, slug: `${slug}-de`, titleImage },
        en: { ...base.en, slug: `${slug}-en` },
      });
      expect((await store.get(saved.translationKey))?.de.titleImage).toEqual(titleImage);
      expect((await store.get(saved.translationKey))?.en.titleImage).toBeUndefined();
      await store.publish(saved.translationKey, await publishTokens(store, saved.translationKey));
      delete saved.de.titleImage;
      await store.upsertDraft(saved);
      await ensureSchema(pool);
      expect((await store.get(saved.translationKey))?.de.titleImage).toBeUndefined();
      const usage = (await store.usageRows()).filter((r) => r.translationKey === saved.translationKey && r.locale === 'de');
      expect(usage.find((r) => r.source === 'working')?.titleImage).toBeUndefined();
      expect(usage.find((r) => r.source === 'published')?.titleImage).toEqual(titleImage);
      const rev = (await store.listRevisions(saved.translationKey))[0];
      if (!rev) throw new Error('missing title-image revision');
      expect((await store.getRevision(saved.translationKey, rev.id))?.snapshot.de.titleImage).toEqual(titleImage);
      await store.publish(saved.translationKey, await publishTokens(store, saved.translationKey));
      expect((await store.usageRows()).filter((r) => r.translationKey === saved.translationKey).every((r) => !r.titleImage)).toBe(true);
    } finally {
      await pool.end();
    }
  });

  it('round-trips a pair, publishes, and enforces slug immutability', async () => {
    const pool = createPool(url!);
    await ensureSchema(pool);
    await pool.query('DELETE FROM posts');
    const store = pgPostStore(pool);
    const stops = [{ name: 'Athen', lat: 37.98, lng: 23.73 }, { name: 'Rhodos', lat: 36.43, lng: 28.22 }];
    const base = {
      translationKey: '', status: 'draft' as const,
      shared: { date: '2024-10-03', country: 'X', countryCode: 'RO', region: 'europe', coordinates: { lat: 1, lng: 2 }, stops },
      de: { locale: 'de' as const, slug: 'de-slug', title: 'T', excerpt: 'e', country: 'X', heroImage: { src: 'https://i/h', width: 10, height: 10, alt: 'a' }, bodyMarkdown: '## b\n\n<BodyImage src="https://img/x/y" width={1600} height={1067} alt="Gasse" />', images: {} },
      en: { locale: 'en' as const, slug: 'en-slug', title: 'T', excerpt: 'e', country: 'X', heroImage: { src: 'https://i/h', width: 10, height: 10, alt: 'a' }, bodyMarkdown: '## b', images: {} },
    };
    const created = await store.upsertDraft(base);
    const fetched = await store.get(created.translationKey);
    expect(fetched?.de.slug).toBe('de-slug');
    // pasted <BodyImage> tags are normalized to markdown images in the stored row
    expect(fetched?.de.bodyMarkdown).toBe('## b\n\n![Gasse](https://img/x/y)');
    expect(fetched?.de.images).toEqual({ 'https://img/x/y': { width: 1600, height: 1067 } });
    // stops survive the jsonb round-trip (writeLocale → rowShared)
    expect(fetched?.shared.stops).toEqual(stops);
    await store.publish(created.translationKey, await publishTokens(store, created.translationKey));
    expect((await store.get(created.translationKey))?.status).toBe('published');
    expect((await store.get(created.translationKey))?.shared.stops).toEqual(stops);
    await expect(store.upsertDraft({ ...created, status: 'published', de: { ...base.de, slug: 'renamed' } })).rejects.toThrow();
    // writeLocale normalizes an empty stops array to NULL, so it reads back as absent (not [])
    await store.upsertDraft({ ...created, shared: { ...created.shared, stops: [] } });
    expect((await store.get(created.translationKey))?.shared.stops).toBeUndefined();
    await pool.end();
  });

  it('publish snapshots the working copy; later draft saves leave the snapshot untouched', async () => {
    const pool = createPool(url!);
    await ensureSchema(pool);
    await pool.query('DELETE FROM posts');
    const store = pgPostStore(pool);
    const base = {
      translationKey: '', status: 'draft' as const,
      shared: { date: '2024-10-03', countryCode: 'RO', region: 'europe', coordinates: { lat: 1, lng: 2 } },
      de: { locale: 'de' as const, slug: 'snap-de', title: 'T', excerpt: 'e', country: 'X', heroImage: { src: 'https://i/h', width: 10, height: 10, alt: 'a' }, bodyMarkdown: '## live', images: {} },
      en: { locale: 'en' as const, slug: 'snap-en', title: 'T', excerpt: 'e', country: 'X', heroImage: { src: 'https://i/h', width: 10, height: 10, alt: 'a' }, bodyMarkdown: '## live', images: {} },
    };
    const created = await store.upsertDraft(base);
    const tk = created.translationKey;
    expect(created.publication).toMatchObject({ availability: 'available', draftDiffers: false });

    await store.publish(tk, await publishTokens(store, tk));
    const snapshotDe = async () => (await pool.query(
      `SELECT published_snapshot AS s, published_at AS p FROM posts WHERE translation_key=$1 AND locale='de'`, [tk],
    )).rows[0];
    let row = await snapshotDe();
    expect(row.p).toBeInstanceOf(Date);
    expect(row.s.body_markdown).toBe('## live');
    expect(row.s.date).toBe('2024-10-03'); // jsonb round-trip keeps the calendar date as text
    expect(row.s.slug).toBe('snap-de');
    expect(row.s.hero_image).toEqual(base.de.heroImage);
    expect((await store.get(tk))?.publication).toMatchObject({ availability: 'available', draftDiffers: false });

    // Draft save over the published post: working copy changes, snapshot must not.
    await store.upsertDraft({ ...created, de: { ...base.de, bodyMarkdown: '## edited' } });
    const got = await store.get(tk);
    expect(got?.status).toBe('published');
    expect(got?.de.bodyMarkdown).toBe('## edited');
    expect(got?.publication).toMatchObject({ availability: 'available', draftDiffers: true });
    expect((await store.list()).find((s) => s.translationKey === tk)?.publication).toMatchObject({ availability: 'available', draftDiffers: true });
    row = await snapshotDe();
    expect(row.s.body_markdown).toBe('## live');

    // Re-publish promotes the newest working copy and clears the flag.
    await store.publish(tk, await publishTokens(store, tk));
    row = await snapshotDe();
    expect(row.s.body_markdown).toBe('## edited');
    expect((await store.get(tk))?.publication).toMatchObject({ availability: 'available', draftDiffers: false });
    await pool.end();
  });

  // The homepage cover flag is SHARED — ONE value written to BOTH locale rows.
  // That is issue #87's bug class (a shared field written per-locale), and it
  // only reproduces on Postgres, where the pair really is two rows. The site
  // is built from published_snapshot, so the flag has to ride in there too
  // (POST_SNAPSHOT_SQL in db.ts) or it never reaches the blog.
  it('writes featured to both locale rows and carries it into the published snapshot', async () => {
    const pool = createPool(url!);
    await ensureSchema(pool);
    await pool.query('DELETE FROM posts');
    const store = pgPostStore(pool);
    const created = await store.upsertDraft({ ...base, shared: { ...base.shared, featured: true } });
    const tk = created.translationKey;
    const flags = async () => (await pool.query<{ locale: string; featured: boolean }>(
      `SELECT locale, featured FROM posts WHERE translation_key=$1 ORDER BY locale`, [tk],
    )).rows;
    expect(await flags()).toEqual([{ locale: 'de', featured: true }, { locale: 'en', featured: true }]);
    expect((await store.get(tk))?.shared.featured).toBe(true);

    await store.publish(tk, await publishTokens(store, tk));
    const snapshots = (await pool.query<{ s: { featured?: boolean } }>(
      `SELECT published_snapshot AS s FROM posts WHERE translation_key=$1 ORDER BY locale`, [tk],
    )).rows;
    expect(snapshots.map((r) => r.s.featured)).toEqual([true, true]);

    // Unticking the box clears both rows (the update path, not just the insert).
    await store.upsertDraft({ ...created, shared: { ...created.shared, featured: false } });
    expect(await flags()).toEqual([{ locale: 'de', featured: false }, { locale: 'en', featured: false }]);
    expect((await store.get(tk))?.shared.featured).toBe(false);
    await pool.end();
  });

  // Same answer as memoryPostStore: a payload without the key (the WXR
  // importer, any pre-flag client) stores false instead of failing NOT NULL.
  it('defaults featured to false for a payload that omits it', async () => {
    const pool = createPool(url!);
    await ensureSchema(pool);
    await pool.query('DELETE FROM posts');
    const store = pgPostStore(pool);
    expect('featured' in base.shared).toBe(false);
    const created = await store.upsertDraft(base);
    expect(created.shared.featured).toBe(false);
    expect((await store.get(created.translationKey))?.shared.featured).toBe(false);
    await pool.end();
  });

  it('ensureSchema backfills published_snapshot for pre-migration published rows, idempotently', async () => {
    const pool = createPool(url!);
    await ensureSchema(pool);
    await pool.query('DELETE FROM posts');
    // Simulate a row published before the published_snapshot column existed.
    await pool.query(
      `INSERT INTO posts (id, translation_key, locale, slug, title, date, country, country_code, region,
         excerpt, hero_image, coordinates, body_markdown, status)
       VALUES (gen_random_uuid(), 'legacy-tk', 'de', 'legacy-de', 'T', '2024-10-03', 'X', 'RO', 'europe',
         'e', '{"src":"https://i/h","width":10,"height":10,"alt":"a"}', '{"lat":1,"lng":2}', '## legacy', 'published')`,
    );
    await ensureSchema(pool);
    const first = (await pool.query(
      `SELECT published_snapshot AS s, published_at AS p, updated_at AS u FROM posts WHERE slug='legacy-de'`,
    )).rows[0];
    expect(first.s.body_markdown).toBe('## legacy');
    expect(first.s.date).toBe('2024-10-03');
    expect(first.p.getTime()).toBe(first.u.getTime()); // backfilled published_at := updated_at

    // A later working-copy edit + another ensureSchema run must NOT re-backfill.
    await pool.query(`UPDATE posts SET body_markdown='## edited after backfill' WHERE slug='legacy-de'`);
    await ensureSchema(pool);
    const second = (await pool.query(
      `SELECT published_snapshot AS s, published_at AS p FROM posts WHERE slug='legacy-de'`,
    )).rows[0];
    expect(second.s.body_markdown).toBe('## legacy');
    expect(second.p.getTime()).toBe(first.p.getTime());
    await pool.end();
  });

  // The additive `featured` migration must run BEFORE the published_snapshot
  // backfill in the same ensureSchema call: that UPDATE expands
  // POST_SNAPSHOT_SQL, which names `featured`, and Postgres rejects the
  // statement at analysis time when the column is missing — even though no row
  // would match its WHERE. Simulate a pre-#featured database by dropping the
  // column from a populated table and re-running the whole bootstrap.
  it('adds featured to an existing posts table before the snapshot backfill runs', async () => {
    const pool = createPool(url!);
    await ensureSchema(pool);
    await pool.query('DELETE FROM posts');
    await pool.query(
      `INSERT INTO posts (id, translation_key, locale, slug, title, date, country, country_code, region,
         excerpt, hero_image, coordinates, body_markdown, status)
       VALUES (gen_random_uuid(), 'pre-featured', 'de', 'pre-featured-de', 'T', '2024-10-03', 'X', 'RO', 'europe',
         'e', '{"src":"https://i/h","width":10,"height":10,"alt":"a"}', '{"lat":1,"lng":2}', '## legacy', 'published')`,
    );
    await pool.query('ALTER TABLE posts DROP COLUMN featured');

    await ensureSchema(pool);

    const row = (await pool.query<{ featured: boolean; s: { featured?: boolean } }>(
      `SELECT featured, published_snapshot AS s FROM posts WHERE slug='pre-featured-de'`,
    )).rows[0];
    // NOT NULL DEFAULT false: an existing post is simply not the cover.
    expect(row?.featured).toBe(false);
    expect(row?.s.featured).toBe(false);
    await pool.query('DELETE FROM posts');
    await pool.end();
  });

  it('unpublishes back to draft; remove deletes both rows and frees the slugs', async () => {
    const pool = createPool(url!);
    await ensureSchema(pool);
    await pool.query('DELETE FROM posts');
    const store = pgPostStore(pool);
    const base = {
      translationKey: '', status: 'draft' as const,
      shared: { date: '2024-10-03', countryCode: 'RO', region: 'europe', coordinates: { lat: 1, lng: 2 } },
      de: { locale: 'de' as const, slug: 'de-slug', title: 'T', excerpt: 'e', country: 'X', heroImage: { src: 'https://i/h', width: 10, height: 10, alt: 'a' }, bodyMarkdown: '## b', images: {} },
      en: { locale: 'en' as const, slug: 'en-slug', title: 'T', excerpt: 'e', country: 'X', heroImage: { src: 'https://i/h', width: 10, height: 10, alt: 'a' }, bodyMarkdown: '## b', images: {} },
    };
    const created = await store.upsertDraft(base);
    expect((await store.list()).find((p) => p.translationKey === created.translationKey)?.secondaryStatus).toBe('started');
    const published = await store.publish(created.translationKey, await publishTokens(store, created.translationKey));
    const unpublished = await store.unpublish(created.translationKey);
    expect(unpublished.previousUpdatedAt).toEqual(published.updatedAt);
    expect(unpublished.updatedAt.getTime()).toBeGreaterThan(published.updatedAt.getTime());
    expect(await store.get(created.translationKey)).toMatchObject({ status: 'draft', updatedAt: unpublished.updatedAt });
    await expect(store.upsertDraft({ ...created, de: { ...created.de, slug: 'renamed-after-unpublish' } }, unpublished.updatedAt))
      .rejects.toMatchObject({ code: 'slug_locked' });
    const saved = await store.upsertDraft({ ...created, de: { ...created.de, title: 'After unpublish' } }, unpublished.updatedAt);
    expect(saved.de.title).toBe('After unpublish');
    expect(saved.updatedAt.getTime()).toBeGreaterThan(unpublished.updatedAt.getTime());
    await expect(store.upsertDraft(created, unpublished.updatedAt)).rejects.toMatchObject({ code: 'conflict' });
    await store.remove(created.translationKey);
    const { rows } = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM posts WHERE translation_key=$1`, [created.translationKey],
    );
    expect(rows[0]?.n).toBe(0);
    // the freed slugs are reusable by a brand-new pair
    const reused = await store.upsertDraft(base);
    expect(reused.de.slug).toBe('de-slug');
    expect(reused.translationKey).not.toBe(created.translationKey);
    await expect(store.remove('no-such-key')).rejects.toBeInstanceOf(PostError);
    await expect(store.unpublish('no-such-key')).rejects.toBeInstanceOf(PostError);
    await pool.end();
  });

  it('usageRows sees a stranded single-locale row that get() cannot pair', async () => {
    const pool = createPool(url!);
    await ensureSchema(pool);
    await pool.query('DELETE FROM posts');
    const store = pgPostStore(pool);
    const base = {
      translationKey: '', status: 'draft' as const,
      shared: { date: '2024-10-03', countryCode: 'RO', region: 'europe', coordinates: { lat: 1, lng: 2 } },
      de: { locale: 'de' as const, slug: 'de-slug', title: 'T', excerpt: 'e', country: 'X', heroImage: { src: 'https://i/h', width: 10, height: 10, alt: 'a' }, bodyMarkdown: '## b', images: {} },
      en: { locale: 'en' as const, slug: 'en-slug', title: 'T', excerpt: 'e', country: 'X', heroImage: { src: 'https://i/h', width: 10, height: 10, alt: 'a' }, bodyMarkdown: '## b', images: {} },
    };
    const created = await store.upsertDraft(base);
    // Simulate a stranded single-locale row from legacy pre-#106 data or a
    // manual database repair. Current upsertDraft writes both rows atomically.
    await pool.query(`DELETE FROM posts WHERE translation_key = $1 AND locale = 'en'`, [created.translationKey]);
    expect(await store.get(created.translationKey)).toBeNull();
    const rows = await store.usageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      translationKey: created.translationKey,
      slug: 'de-slug',
      title: 'T',
      heroImage: { src: 'https://i/h' },
      bodyMarkdown: '## b',
      images: {},
    });
    await pool.end();
  });

  // #115: the site loader builds from `published_snapshot` (status = 'published'
  // AND snapshot IS NOT NULL), so usageRows must report the snapshot's image
  // references alongside the working copy's — the same filter, in SQL.
  it('usageRows adds published-snapshot rows that keep referencing a swapped-out photo', async () => {
    const pool = createPool(url!);
    await ensureSchema(pool);
    await pool.query('DELETE FROM posts');
    const store = pgPostStore(pool);
    const loc = (l: 'de' | 'en', src: string) => ({
      locale: l, slug: `${l}-snap`, title: 'T', excerpt: 'e', country: 'X',
      heroImage: { src, width: 10, height: 10, alt: 'a' }, bodyMarkdown: `![b](${src})`, images: { [src]: { width: 10, height: 10 } },
    });
    const base = {
      translationKey: '', status: 'draft' as const,
      shared: { date: '2024-10-03', countryCode: 'RO', region: 'europe', coordinates: { lat: 1, lng: 2 } },
      de: loc('de', 'https://i/old'), en: loc('en', 'https://i/old'),
    };
    const created = await store.upsertDraft(base);
    expect((await store.usageRows()).map((r) => r.source)).toEqual(['working', 'working']);

    await store.publish(created.translationKey, await publishTokens(store, created.translationKey));
    await store.upsertDraft({
      ...base, translationKey: created.translationKey, status: 'published',
      de: loc('de', 'https://i/new'), en: loc('en', 'https://i/new'),
    });
    const rows = await store.usageRows();
    expect(rows.map((r) => [r.locale, r.source, r.slug, r.heroImage.src])).toEqual([
      ['de', 'working', 'de-snap', 'https://i/new'], ['de', 'published', 'de-snap', 'https://i/old'],
      ['en', 'working', 'en-snap', 'https://i/new'], ['en', 'published', 'en-snap', 'https://i/old'],
    ]);
    // The snapshot's jsonb columns round-trip as the same shapes as the working columns.
    expect(rows[1]).toMatchObject({ title: 'T', bodyMarkdown: '![b](https://i/old)', images: { 'https://i/old': { width: 10, height: 10 } } });

    await store.unpublish(created.translationKey);
    expect((await store.usageRows()).map((r) => r.source)).toEqual(['working', 'working']);
    await pool.end();
  });

  it('renaming a draft slug updates the row in place and frees the old slug (#106)', async () => {
    const pool = createPool(url!);
    await ensureSchema(pool);
    await pool.query('DELETE FROM posts');
    const store = pgPostStore(pool);
    const created = await store.upsertDraft(base);
    const tk = created.translationKey;
    const renamed = await store.upsertDraft({ ...created, de: { ...created.de, slug: 'renamed-de' } });
    expect(renamed.de.slug).toBe('renamed-de');
    // exactly one DE row for the key — no abandoned old-slug row left behind
    const { rows } = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM posts WHERE translation_key=$1 AND locale='de'`, [tk]);
    expect(rows[0]?.n).toBe(1);
    expect((await store.get(tk))?.de.slug).toBe('renamed-de');
    // the old slug is reusable by a brand-new pair
    const other = await store.upsertDraft({ ...base, en: { ...base.en, slug: 'other-en' } });
    expect(other.de.slug).toBe('de-slug');
    expect(other.translationKey).not.toBe(tk);
    expect(await store.list()).toHaveLength(2);
    await pool.end();
  });

  it('posts_tk_locale_idx enforces one row per (translation_key, locale)', async () => {
    const pool = createPool(url!);
    await ensureSchema(pool);
    await pool.query('DELETE FROM posts');
    const { rows } = await pool.query<{ indexname: string }>(`SELECT indexname FROM pg_indexes WHERE tablename='posts'`);
    expect(rows.map((r) => r.indexname)).toContain('posts_tk_locale_idx');
    const created = await pgPostStore(pool).upsertDraft(base);
    await expect(pool.query(
      `INSERT INTO posts (id, translation_key, locale, slug, title, date, country, country_code, region, excerpt, hero_image, coordinates, body_markdown)
       VALUES ($1, $2, 'de', 'dupe-slug', 'T', '2024-10-03', 'X', 'RO', 'europe', 'e', '{}', '{}', 'b')`,
      [randomUUID(), created.translationKey],
    )).rejects.toMatchObject({ code: '23505' });
    await pool.end();
  });

  it('ensureSchema reports pre-existing duplicate rows and skips the index instead of deleting', async () => {
    const pool = createPool(url!);
    await ensureSchema(pool);
    await pool.query('DELETE FROM posts');
    const indexSql = `SELECT 1 FROM pg_indexes WHERE tablename='posts' AND indexname='posts_tk_locale_idx'`;
    await pool.query(`DROP INDEX posts_tk_locale_idx`);
    const tk = randomUUID();
    for (const slug of ['old-slug', 'new-slug']) {
      await pool.query(
        `INSERT INTO posts (id, translation_key, locale, slug, title, date, country, country_code, region, excerpt, hero_image, coordinates, body_markdown)
         VALUES ($1, $2, 'de', $3, 'T', '2024-10-03', 'X', 'RO', 'europe', 'e', '{}', '{}', 'b')`,
        [randomUUID(), tk, slug],
      );
    }
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(ensureSchema(pool)).resolves.toBeUndefined();
      expect((await pool.query(indexSql)).rowCount).toBe(0);
      const logged = spy.mock.calls.map((c) => String(c[0]));
      expect(logged).toContain(`[db] posts has 2 rows for (translation_key=${tk}, locale=de)`);
      expect(logged.some((l) => l.includes('posts_tk_locale_idx was NOT created'))).toBe(true);
      // never deleted (Golden Rule 3)
      expect((await pool.query(`SELECT count(*)::int AS n FROM posts WHERE translation_key=$1`, [tk])).rows[0].n).toBe(2);
    } finally {
      spy.mockRestore();
    }
    await pool.query(`DELETE FROM posts WHERE translation_key=$1`, [tk]);
    await ensureSchema(pool);
    expect((await pool.query(indexSql)).rowCount).toBe(1);
    await pool.end();
  });

  // Issue #120: the documented minimum draft (a DE title alone) used to die on
  // `date NOT NULL` / `country_code CHECK` / `region CHECK` in Postgres only —
  // the memory store accepted the same payload, so the unit suite stayed green.
  it('a title-only draft saves on Postgres with the import placeholders and round-trips', async () => {
    const pool = createPool(url!);
    await ensureSchema(pool);
    await pool.query('DELETE FROM posts');
    const store = pgPostStore(pool);
    // Exactly what POST /posts hands to upsertDraft after validateDraft for the
    // editor's "type a title, Save draft" payload (blank shared fields omitted).
    const titleOnly = {
      translationKey: '', status: 'draft' as const, shared: {},
      de: { locale: 'de' as const, slug: '', title: 'Nur ein Titel', excerpt: '', country: '', bodyMarkdown: '', images: {} },
      en: { locale: 'en' as const, slug: '', title: '', excerpt: '', country: '', bodyMarkdown: '', images: {} },
    } as unknown as Parameters<typeof store.upsertDraft>[0];
    const created = await store.upsertDraft(titleOnly);
    const got = await store.get(created.translationKey);
    expect(got?.shared).toMatchObject({ countryCode: 'XX', region: 'europe', coordinates: { lat: 0, lng: 0 } });
    expect(got?.shared.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(got?.de.title).toBe('Nur ein Titel');
    expect(got?.en).toMatchObject({ slug: '', title: '', heroImage: { src: '' } });
    await pool.end();
  });

  // Issue #119: '' is "no EN slug yet". Two DE-first drafts must coexist, the
  // unique index must still catch a real collision, and a database created
  // before #119 (non-partial index) must be migrated on boot without data loss.
  it('empty EN slug is unset: DE-first drafts coexist; the pre-#119 index is migrated to the partial form', async () => {
    const pool = createPool(url!);
    await ensureSchema(pool);
    await pool.query('DELETE FROM posts');
    const indexDef = async () => (await pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE schemaname=current_schema() AND tablename='posts' AND indexname='posts_locale_slug_idx'`,
    )).rows[0]?.indexdef ?? '';
    // Rewind to the pre-#119 schema and seed one DE-first draft under it.
    await pool.query(`DROP INDEX posts_locale_slug_idx`);
    await pool.query(`CREATE UNIQUE INDEX posts_locale_slug_idx ON posts (locale, slug)`);
    const store = pgPostStore(pool);
    const deFirst = (deSlug: string) => ({ ...base, de: { ...base.de, slug: deSlug }, en: { ...base.en, slug: '', title: '', bodyMarkdown: '' } });
    const a = await store.upsertDraft(deFirst('first'));
    await ensureSchema(pool);
    expect(await indexDef()).toMatch(/WHERE \(?slug <> ''/);
    expect((await store.get(a.translationKey))?.de.slug).toBe('first');
    // The second DE-first draft now saves — the 23505 backstop no longer fires on ''.
    const b = await store.upsertDraft(deFirst('second'));
    expect(b.translationKey).not.toBe(a.translationKey);
    expect((await store.list()).map((p) => p.slugs.en)).toEqual(['', '']);
    // A real slug is still unique, both at the pre-check and at the index.
    await store.upsertDraft({ ...a, en: { ...a.en, slug: 'taken' } });
    await expect(store.upsertDraft({ ...b, en: { ...b.en, slug: 'taken' } })).rejects.toMatchObject({ code: 'duplicate_slug' });
    await expect(pool.query(
      `INSERT INTO posts (id, translation_key, locale, slug, title, date, country, country_code, region, excerpt, hero_image, coordinates, body_markdown)
       VALUES ($1, $2, 'en', 'taken', 'T', '2024-10-03', 'X', 'RO', 'europe', 'e', '{}', '{}', 'b')`,
      [randomUUID(), randomUUID()],
    )).rejects.toMatchObject({ code: '23505', constraint: 'posts_locale_slug_idx' });
    // Running ensureSchema again leaves the partial index alone.
    const before = await indexDef();
    await ensureSchema(pool);
    expect(await indexDef()).toBe(before);
    await pool.end();
  });

  // The migration decision reads only this schema's index: a migrated schema
  // elsewhere in the same database must not mask a pre-#119 index here.
  it('migrates the pre-#119 index even when another schema already has the partial form', async () => {
    const owner = createPool(url!);
    const migrated = `slugidx_a_${randomUUID().replaceAll('-', '')}`;
    const legacy = `slugidx_b_${randomUUID().replaceAll('-', '')}`;
    const scoped = (schema: string) => { const u = new URL(url!); u.searchParams.set('options', `-c search_path=${schema}`); return createPool(u.href); };
    await owner.query(`CREATE SCHEMA ${migrated}`); await owner.query(`CREATE SCHEMA ${legacy}`);
    const a = scoped(migrated); const b = scoped(legacy);
    try {
      await ensureSchema(a);
      await ensureSchema(b);
      await b.query(`DROP INDEX posts_locale_slug_idx`);
      await b.query(`CREATE UNIQUE INDEX posts_locale_slug_idx ON posts (locale, slug)`);
      await ensureSchema(b);
      const def = (await owner.query<{ indexdef: string }>(
        `SELECT indexdef FROM pg_indexes WHERE schemaname=$1 AND indexname='posts_locale_slug_idx'`, [legacy],
      )).rows[0]?.indexdef ?? '';
      expect(def).toMatch(/WHERE \(?slug <> ''/);
    } finally {
      await a.end(); await b.end();
      await owner.query(`DROP SCHEMA ${migrated} CASCADE`); await owner.query(`DROP SCHEMA ${legacy} CASCADE`);
      await owner.end();
    }
  });

  // CI runs 41263714065 / 41298018083: ensureSchema died with XX000 "could not
  // open relation with OID" while a sibling test file dropped its scratch schema.
  // pg_indexes.indexdef is pg_get_indexdef(), which opens the index's TABLE to
  // deparse the partial predicate, so an unscoped read of posts_locale_slug_idx
  // opened every schema's `posts` — including one mid-DROP. Holding a foreign
  // `posts` under ACCESS EXCLUSIVE turns that reach into a deterministic lock
  // wait: a probe that still touches it trips lock_timeout (55P03) instead of
  // racing the drop, while a schema-scoped boot never waits at all.
  it('ensureSchema never opens another schema\'s posts table (CI: could not open relation with OID)', async () => {
    const owner = createPool(url!);
    const mine = `slugidx_mine_${randomUUID().replaceAll('-', '')}`;
    const other = `slugidx_other_${randomUUID().replaceAll('-', '')}`;
    const u = new URL(url!); u.searchParams.set('options', `-c search_path=${mine} -c lock_timeout=2000`);
    const pool = createPool(u.href);
    await owner.query(`CREATE SCHEMA ${mine}`); await owner.query(`CREATE SCHEMA ${other}`);
    const holder = await owner.connect();
    try {
      await owner.query(`CREATE TABLE ${other}.posts (locale text, slug text)`);
      await owner.query(`CREATE UNIQUE INDEX posts_locale_slug_idx ON ${other}.posts (locale, slug) WHERE slug <> ''`);
      await holder.query('BEGIN');
      await holder.query(`LOCK TABLE ${other}.posts IN ACCESS EXCLUSIVE MODE`);
      await ensureSchema(pool);
      const def = (await owner.query<{ indexdef: string }>(
        `SELECT indexdef FROM pg_indexes WHERE schemaname=$1 AND indexname='posts_locale_slug_idx'`, [mine],
      )).rows[0]?.indexdef ?? '';
      expect(def).toMatch(/WHERE \(?slug <> ''/);
    } finally {
      await holder.query('ROLLBACK'); holder.release();
      await pool.end();
      await owner.query(`DROP SCHEMA ${mine} CASCADE`); await owner.query(`DROP SCHEMA ${other} CASCADE`);
      await owner.end();
    }
  });
});

maybe('pgPostStore revisions + optimistic concurrency (integration)', () => {
  let pool: DbPool;
  const base = (slug: string, title = 'T') => ({
    translationKey: '', status: 'draft' as const,
    shared: { date: '2024-10-03', countryCode: 'RO', region: 'europe', coordinates: { lat: 1, lng: 2 } },
    de: { locale: 'de' as const, slug: `${slug}-de`, title, excerpt: 'e', country: 'X', heroImage: { src: 'https://i/h', width: 10, height: 10, alt: 'a' }, bodyMarkdown: '## b', images: {} },
    en: { locale: 'en' as const, slug: `${slug}-en`, title, excerpt: 'e', country: 'X', heroImage: { src: 'https://i/h', width: 10, height: 10, alt: 'a' }, bodyMarkdown: '## b', images: {} },
  });
  beforeAll(async () => {
    pool = createPool(url!);
    await ensureSchema(pool);
    await pool.query('DELETE FROM post_revisions');
    await pool.query('DELETE FROM posts');
  });
  afterAll(async () => { await pool.end(); });

  it('returns transient warnings for all issue probes while retaining both locale rows and conflict/write failures', async () => {
    const store = pgPostStore(pool);
    const input = base(`metadata-${randomUUID()}`);
    const fields = [String.raw`caption="The \"Old\" Bridge"`, 'caption="Rom | Tag 2"', 'capton="Tippfehler"', 'alt = "Blick"', "alt='Blick'", 'caption-override="broken'];
    const src = 'https://i/metadata';
    const lines = fields.map((field, index) => `${src}-${index} | 3000x2000 | alt="😀" | ${field}  `);
    const body = ['~~~gallery extra', ...lines, '~~~'].join('\r\n');
    input.de.bodyMarkdown = body;
    input.en.bodyMarkdown = body;
    input.en.images = Object.fromEntries(fields.map((_, index) => [`${src}-${index}`, { width: 8, height: 6, caption: 'Keep' }]));
    const saved = await store.upsertDraft(input);
    try {
      expect(saved.de.bodyMarkdown).toBe(body);
      expect(saved.en.bodyMarkdown).toBe(body);
      expect(saved.de.images).toEqual({});
      expect(saved.en.images).toEqual(input.en.images);
      expect(saved.galleryWarnings).toHaveLength(fields.length * 2);
      expect(saved.galleryWarnings[0]).toEqual({
        code: 'invalid_gallery_metadata', locale: 'de', line: 2,
        column: lines[0]!.indexOf('caption=') + 1, field: 'caption', reason: 'malformed_field',
      });
      expect(saved.galleryWarnings[fields.length]?.locale).toBe('en');
      expect(await store.get(saved.translationKey)).not.toHaveProperty('galleryWarnings');
      const again = await store.upsertDraft(saved, saved.updatedAt);
      expect(again.galleryWarnings).toEqual(saved.galleryWarnings);
      const before = await store.get(saved.translationKey);
      await expect(store.upsertDraft(saved, new Date(0))).rejects.toMatchObject({ code: 'conflict' });
      await expect(pgPostStore(pool, { isWritable: () => false }).upsertDraft(saved)).rejects.toMatchObject({ code: 'storage_read_only' });
      // PostgreSQL rejects NUL in text after the first locale write.
      await expect(store.upsertDraft({ ...again, de: { ...again.de, title: 'Must roll back' }, en: { ...again.en, title: '\u0000' } })).rejects.toBeDefined();
      expect(await store.get(saved.translationKey)).toEqual(before);
      const [revision] = await store.listRevisions(saved.translationKey);
      expect((await store.getRevision(saved.translationKey, revision!.id))!.snapshot).not.toHaveProperty('galleryWarnings');
    } finally { await store.remove(saved.translationKey); }
  });

  it('normalizes direct-import galleries and refuses a later locale analysis failure without writes', async () => {
    const store = pgPostStore(pool);
    const input = base(`gallery-${randomUUID()}`);
    const src = 'https://i/gallery';
    input.de.bodyMarkdown = `> ~~~gallery extra\n> ${src} | 30x20 | alt="Blick"\n> ~~~`;
    input.en.bodyMarkdown = `<pre><code class="language-gallery">${src} | 30x20 | alt="View"\n</code></pre>`;
    const saved = await store.upsertDraft(input);
    expect(saved.de.bodyMarkdown).toBe(`> ~~~gallery extra\n> ${src}\n> ~~~`);
    expect(saved.en.bodyMarkdown).toBe(`<pre><code class="language-gallery">${src}\n</code></pre>`);
    expect(saved.de.images[src]).toEqual({ width: 30, height: 20, alt: 'Blick' });
    expect(saved.en.images[src]).toEqual({ width: 30, height: 20, alt: 'View' });
    const edit = { ...saved, de: { ...saved.de, bodyMarkdown: input.de.bodyMarkdown }, en: { ...saved.en, bodyMarkdown: 'EN analysis failure' } };
    const normalize = bodyContent.normalizeGalleryFences;
    const analysis = vi.spyOn(bodyContent, 'normalizeGalleryFences').mockImplementation((body, images) => {
      if (body === edit.en.bodyMarkdown) return Promise.reject(new Error('source mapping unavailable'));
      return normalize(body, images);
    });
    try {
      await expect(store.upsertDraft(edit, saved.updatedAt)).rejects.toThrow('source mapping unavailable');
      const { galleryWarnings, ...stored } = saved;
      expect(galleryWarnings).toEqual([]);
      expect(await store.get(saved.translationKey)).toEqual(stored);
      expect(await store.listRevisions(saved.translationKey)).toEqual([]);
    } finally { analysis.mockRestore(); }
  });

  it('snapshots the pre-save pair on overwrite; echoing get().updatedAt never false-conflicts', async () => {
    const store = pgPostStore(pool);
    const created = await store.upsertDraft(base('rev'));
    const tk = created.translationKey;
    expect(created.updatedAt).toBeInstanceOf(Date);
    expect(await store.listRevisions(tk)).toHaveLength(0);

    // Round-trip guard for the timestamptz µs-vs-ms precision trap: the exact
    // Date handed out by get() must be accepted as fresh.
    const fresh = await store.get(tk);
    const saved = await store.upsertDraft({ ...created, de: { ...created.de, title: 'T2' } }, fresh!.updatedAt);
    expect(saved.de.title).toBe('T2');

    const revs = await store.listRevisions(tk);
    expect(revs).toHaveLength(1);
    expect(revs[0]).toMatchObject({ title: 'T', status: 'draft' });
    expect(revs[0]!.savedAt).toBeInstanceOf(Date);
    const rev = await store.getRevision(tk, revs[0]!.id);
    expect(rev?.snapshot.de.title).toBe('T');
    expect(rev?.snapshot.de.bodyMarkdown).toBe('## b');
    // The snapshot stores the pre-save working copy VERBATIM — including the
    // date exactly as get() serialized it (asserting a literal here would be
    // timezone-dependent: node-postgres parses `date` columns at local midnight).
    expect(rev?.snapshot.shared).toEqual(fresh!.shared);
    // ... and the row is physically in post_revisions.
    const { rows } = await pool.query(`SELECT snapshot FROM post_revisions WHERE translation_key=$1`, [tk]);
    expect(rows).toHaveLength(1);
    expect(rows[0].snapshot.de.title).toBe('T');
  });

  it('tolerates a legacy null photo text row through reload, prepare and export, converging only on its author\'s save (#726)', async () => {
    const store = pgPostStore(pool);
    const first = 'https://i/trips/legacy/first';
    const inline = 'https://i/trips/legacy/inline';
    const input = base('legacy-text');
    input.de.bodyMarkdown = `![Weg](${inline})\n\n~~~gallery\n${first}\n~~~\n`;
    input.en.bodyMarkdown = input.de.bodyMarkdown;
    const created = await store.upsertDraft(input);
    const tk = created.translationKey;
    // A row written before #726 holds `null` for absent text; rows are not migrated.
    const legacy = { [first]: { width: 30, height: 20, format: 'jpeg', alt: null, caption: '' }, [inline]: { width: 40, height: 30, alt: 'Weg', caption: null } };
    await pool.query('UPDATE posts SET images=$2::jsonb WHERE translation_key=$1', [tk, JSON.stringify(legacy)]);
    const reloaded = (await store.get(tk))!;
    expect(reloaded.de.images).toStrictEqual(legacy);

    const source = { sourceLocale: 'de', targetLocale: 'en',
      source: { title: reloaded.de.title, excerpt: reloaded.de.excerpt, bodyMarkdown: reloaded.de.bodyMarkdown, images: reloaded.de.images } };
    const prepared = await prepareTranslation(source);
    expect(prepared.slots.map((slot) => slot.text).sort()).toEqual(['T', 'Weg', 'Weg', 'e'].sort());
    const output = { translations: prepared.slots.map(({ id, text }) => ({ id, text: `EN ${text}` })) };
    expect((await validateTranslation(source, output)).images).toStrictEqual({
      [first]: { width: 30, height: 20, format: 'jpeg', caption: '' }, [inline]: { width: 40, height: 30, alt: 'EN Weg' } });
    const mdx = await renderPostToMdx(reloaded, 'de');
    expect(mdx).toContain(`${first} | 30x20 | format="jpeg" | caption=""\n`);
    expect(mdx).not.toContain('null');

    // The author's DE-only save converges its own row; the disabled EN row and the pre-save revision keep `null`.
    const images = async () => Object.fromEntries((await pool.query<{ locale: string; images: unknown }>(
      'SELECT locale, images FROM posts WHERE translation_key=$1', [tk])).rows.map((row) => [row.locale, row.images]));
    await pool.query(`UPDATE site_language SET primary_locale='de', enabled_locales=ARRAY['de'], updated_at=clock_timestamp() WHERE id=true`);
    try {
      await store.upsertDraft({ ...reloaded, de: { ...reloaded.de, title: 'T2' } }, reloaded.updatedAt);
    } finally {
      await pool.query(`UPDATE site_language SET primary_locale='de', enabled_locales=ARRAY['de','en'], updated_at=clock_timestamp() WHERE id=true`);
    }
    expect(await images()).toStrictEqual({
      de: { [first]: { width: 30, height: 20, format: 'jpeg', caption: '' }, [inline]: { width: 40, height: 30, alt: 'Weg' } },
      en: legacy,
    });
    const [revision] = await store.listRevisions(tk);
    const snapshot = (await store.getRevision(tk, revision!.id))!.snapshot;
    expect(snapshot.de.images).toStrictEqual(legacy);
    expect(snapshot.en.images).toStrictEqual(legacy);
  });

  it('keeps a disabled locale\'s stored map and occurrence-override gallery line through another locale\'s save (#726 review)', async () => {
    const store = pgPostStore(pool);
    const photo = 'https://i/trips/override/x';
    // The retained occurrence override sends this already canonical line down the field-merge path.
    const body = `~~~gallery\n${photo} | caption-override=""\n~~~\n`;
    const input = base('override-text');
    input.de.bodyMarkdown = body;
    input.en.bodyMarkdown = body;
    const tk = (await store.upsertDraft(input)).translationKey;
    const legacy = { [photo]: { width: 30, height: 20, alt: null, caption: null } };
    await pool.query('UPDATE posts SET images=$2::jsonb WHERE translation_key=$1', [tk, JSON.stringify(legacy)]);
    const rows = async () => Object.fromEntries((await pool.query<{ locale: string; images: unknown; body_markdown: string }>(
      'SELECT locale, images, body_markdown FROM posts WHERE translation_key=$1', [tk])).rows
      .map((row) => [row.locale, { images: row.images, body: row.body_markdown }]));
    const reloaded = (await store.get(tk))!;
    await pool.query(`UPDATE site_language SET primary_locale='de', enabled_locales=ARRAY['de'], updated_at=clock_timestamp() WHERE id=true`);
    try {
      await store.upsertDraft({ ...reloaded, de: { ...reloaded.de, title: 'T2' } }, reloaded.updatedAt);
    } finally {
      await pool.query(`UPDATE site_language SET primary_locale='de', enabled_locales=ARRAY['de','en'], updated_at=clock_timestamp() WHERE id=true`);
    }
    expect(await rows()).toStrictEqual({
      de: { images: { [photo]: { width: 30, height: 20 } }, body },
      en: { images: legacy, body },
    });
    // The same fixture converges when its own locale is written.
    const current = (await store.get(tk))!;
    await store.upsertDraft({ ...current, en: { ...current.en, title: 'T3' } }, current.updatedAt);
    expect(await rows()).toStrictEqual({
      de: { images: { [photo]: { width: 30, height: 20 } }, body },
      en: { images: { [photo]: { width: 30, height: 20 } }, body },
    });
  });

  it('rejects a stale baseUpdatedAt with code "conflict" and leaves the row untouched', async () => {
    const store = pgPostStore(pool);
    const created = await store.upsertDraft(base('conf'));
    const tk = created.translationKey;
    const stale = new Date(Date.now() - 3_600_000);
    const attempt = store.upsertDraft({ ...created, de: { ...created.de, title: 'clobber' } }, stale);
    await expect(attempt).rejects.toBeInstanceOf(PostError);
    await expect(store.upsertDraft({ ...created, de: { ...created.de, title: 'clobber' } }, stale))
      .rejects.toMatchObject({ code: 'conflict' });
    expect((await store.get(tk))?.de.title).toBe('T');
    expect(await store.listRevisions(tk)).toHaveLength(0); // rejected saves snapshot nothing
  });

  it('getRevision returns null for malformed (no 22P02) and unknown ids', async () => {
    const store = pgPostStore(pool);
    const created = await store.upsertDraft(base('ids'));
    await expect(store.getRevision(created.translationKey, 'not-a-uuid')).resolves.toBeNull();
    await expect(store.getRevision(created.translationKey, randomUUID())).resolves.toBeNull();
  });

  it('round-trips the trip date unchanged east of UTC (no toISOString day-shift)', async () => {
    // Regression: node-postgres parses a `date` column to LOCAL midnight, so
    // formatting it with toISOString() reported the previous day on a UTC+X
    // host — and since the editor saves what it loaded, every re-save walked
    // the date back another day. Run under TZ=Europe/Zurich to see it fail.
    const pool = createPool(url!);
    await ensureSchema(pool);
    await pool.query('DELETE FROM posts');
    const store = pgPostStore(pool);
    const base = {
      translationKey: '', status: 'draft' as const,
      shared: { date: '2024-10-03', countryCode: 'RO', region: 'europe', coordinates: { lat: 1, lng: 2 } },
      de: { locale: 'de' as const, slug: 'tz-de', title: 'T', excerpt: 'e', country: 'X', heroImage: { src: 'https://i/h', width: 9, height: 9, alt: 'a' }, bodyMarkdown: '## b', images: {} },
      en: { locale: 'en' as const, slug: 'tz-en', title: 'T', excerpt: 'e', country: 'X', heroImage: { src: 'https://i/h', width: 9, height: 9, alt: 'a' }, bodyMarkdown: '## b', images: {} },
    };
    const created = await store.upsertDraft(base);
    const loaded = await store.get(created.translationKey);
    expect(loaded?.shared.date).toBe('2024-10-03');
    expect((await store.list()).find((p) => p.translationKey === created.translationKey)?.date).toBe('2024-10-03');
    // Saving what was loaded must not drift the date.
    const resaved = await store.upsertDraft({ ...loaded!, translationKey: created.translationKey });
    expect(resaved.shared.date).toBe('2024-10-03');
    await pool.end();
  });

  // #706: working reads take PostgreSQL's own to_char text, never a driver-built local Date.
  const CALENDAR_ROUND_TRIP = ['0001-01-01', '0004-02-29', '0099-12-31', '0100-01-01', '0999-06-15', '9999-12-31'];
  it.each(CALENDAR_ROUND_TRIP)('keeps %s through create, read, list, unchanged update and the published snapshot', async (date) => {
    const store = pgPostStore(pool);
    const base = {
      translationKey: '', status: 'draft' as const,
      shared: { date, countryCode: 'RO', region: 'europe', coordinates: { lat: 1, lng: 2 } },
      de: { locale: 'de' as const, slug: `cal-${date}-de`, title: 'T', excerpt: 'e', country: 'X', heroImage: { src: 'https://i/h', width: 9, height: 9, alt: 'a' }, bodyMarkdown: '## b', images: {} },
      en: { locale: 'en' as const, slug: `cal-${date}-en`, title: 'T', excerpt: 'e', country: 'X', heroImage: { src: 'https://i/h', width: 9, height: 9, alt: 'a' }, bodyMarkdown: '## b', images: {} },
    };
    const created = await store.upsertDraft(base);
    const tk = created.translationKey;
    expect(created.shared.date).toBe(date);
    const loaded = await store.get(tk);
    expect(loaded?.shared.date).toBe(date);
    expect((await store.list()).find((p) => p.translationKey === tk)?.date).toBe(date);
    const resaved = await store.upsertDraft({ ...loaded!, translationKey: tk });
    expect(resaved.shared.date).toBe(date);
    await store.publish(tk, await publishTokens(store, tk));
    const snap = await pool.query(`SELECT published_snapshot->>'date' AS d FROM posts WHERE translation_key=$1 AND locale='de'`, [tk]);
    expect(snap.rows[0].d).toBe(date);
    expect((await store.get(tk))?.publication).toMatchObject({ draftDiffers: false });
  });

  it('refuses an impossible date at the store boundary before writing anything', async () => {
    const store = pgPostStore(pool);
    const loc = (locale: 'de' | 'en', slug: string) => ({ locale, slug, title: 'T', excerpt: 'e', country: 'X', heroImage: { src: 'https://i/h', width: 9, height: 9, alt: 'a' }, bodyMarkdown: '## b', images: {} });
    const created = await store.upsertDraft({ translationKey: '', status: 'draft' as const, shared: { date: '2024-10-03', countryCode: 'RO', region: 'europe', coordinates: { lat: 1, lng: 2 } }, de: loc('de', 'cal-ref-de'), en: loc('en', 'cal-ref-en') });
    const before = await store.get(created.translationKey);
    const revisions = await store.listRevisions(created.translationKey);
    for (const date of ['2025-02-29', '1900-02-29', '2026-02-30', '2026-04-31', '0000-01-01']) {
      await expect(store.upsertDraft({ ...before!, shared: { ...before!.shared, date } }), date).rejects.toThrow('shared.date must be a real calendar date (YYYY-MM-DD)');
      await expect(store.upsertDraft({ translationKey: randomUUID(), status: 'draft' as const, shared: { date, countryCode: 'RO', region: 'europe', coordinates: { lat: 1, lng: 2 } }, de: loc('de', 'cal-new-de'), en: loc('en', 'cal-new-en') }), date)
        .rejects.toBeInstanceOf(PostError);
    }
    expect(await store.get(created.translationKey)).toEqual(before);
    expect(await store.listRevisions(created.translationKey)).toEqual(revisions);
    expect((await pool.query(`SELECT count(*)::int AS n FROM posts WHERE slug LIKE 'cal-new-%'`)).rows[0].n).toBe(0);
  });

  it('keeps 2011-12-30 (a civil day Pacific/Apia skipped) through create, read, unchanged update and snapshot with the process in that zone', async () => {
    const schema = `apia_${randomUUID().replaceAll('-', '')}`;
    const connection = new URL(url!);
    connection.searchParams.set('options', `-c search_path=${schema}`);
    await pool.query(`CREATE SCHEMA ${schema}`);
    const script = `
      import { createPool, ensureSchema } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'src/db.ts')).href)};
      import { pgPostStore } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'src/posts.ts')).href)};
      import { publishTokens } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'test/publish-tokens.ts')).href)};
      const pool = createPool(process.env.CHILD_DATABASE_URL);
      try {
        await ensureSchema(pool);
        const store = pgPostStore(pool);
        const loc = (locale, slug) => ({ locale, slug, title: 'T', excerpt: 'e', country: 'X', heroImage: { src: 'https://i/h', width: 9, height: 9, alt: 'a' }, bodyMarkdown: '## b', images: {} });
        const created = await store.upsertDraft({ translationKey: '', status: 'draft', shared: { date: '2011-12-30', countryCode: 'WS', region: 'europe', coordinates: { lat: 1, lng: 2 } }, de: loc('de', 'apia-de'), en: loc('en', 'apia-en') });
        const tk = created.translationKey;
        const loaded = await store.get(tk);
        const listed = (await store.list()).find((p) => p.translationKey === tk).date;
        const resaved = await store.upsertDraft({ ...loaded, translationKey: tk });
        await store.publish(tk, await publishTokens(store, tk));
        const snap = (await pool.query("SELECT published_snapshot->>'date' AS d FROM posts WHERE translation_key=$1 AND locale='de'", [tk])).rows[0].d;
        console.log(JSON.stringify({
          zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          skippedDayRollsForward: new Date(2011, 11, 30, 12).getDate() === 31,
          created: created.shared.date, loaded: loaded.shared.date, listed, resaved: resaved.shared.date, snap,
        }));
      } finally { await pool.end(); }
    `;
    try {
      const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script],
        { env: { ...process.env, TZ: 'Pacific/Apia', CHILD_DATABASE_URL: connection.href }, cwd: process.cwd() });
      expect(JSON.parse(stdout.trim().split('\n').at(-1)!)).toEqual({
        zone: 'Pacific/Apia', skippedDayRollsForward: true,
        created: '2011-12-30', loaded: '2011-12-30', listed: '2011-12-30', resaved: '2011-12-30', snap: '2011-12-30',
      });
    } finally { await pool.query(`DROP SCHEMA ${schema} CASCADE`); }
  });

  // @ai-warning: pgPostStore.list() is covered ONLY here. posts.test.ts
  // exercises the memory store, so a pg-only list() regression (e.g. a column
  // dropped from the narrowed SELECT) passes a default `npm test` — this suite
  // is describe.skip without TEST_DATABASE_URL.
  it('list() summaries carry hero, trip date, country and region from the narrowed SELECT', async () => {
    const pool = createPool(url!);
    await ensureSchema(pool);
    await pool.query('DELETE FROM posts');
    const store = pgPostStore(pool);
    const created = await store.upsertDraft({
      translationKey: '', status: 'draft',
      shared: { date: '2024-10-03', countryCode: 'RO', region: 'europe', coordinates: { lat: 1, lng: 2 } },
      de: { locale: 'de', slug: 'sum-de', title: 'T', excerpt: 'e', country: 'Rumänien', heroImage: { src: 'https://i/hero', width: 1600, height: 900, alt: 'a' }, bodyMarkdown: '## b', images: {} },
      en: { locale: 'en', slug: 'sum-en', title: 'T', excerpt: 'e', country: 'Romania', heroImage: { src: 'https://i/hero', width: 1600, height: 900, alt: 'a' }, bodyMarkdown: '', images: {} },
    });
    const summary = (await store.list()).find((p) => p.translationKey === created.translationKey);
    expect(summary).toMatchObject({
      heroSrc: 'https://i/hero', heroWidth: 1600,
      date: '2024-10-03', country: 'Rumänien', region: 'europe',
      title: 'T', slugs: { de: 'sum-de', en: 'sum-en' }, secondaryStatus: 'empty',
    });
    await pool.end();
  });

  it('list() projects committed published slugs, titles and regions, not a renamed working slug', async () => {
    const pool = createPool(url!);
    await ensureSchema(pool);
    await pool.query('DELETE FROM posts');
    const store = pgPostStore(pool);
    const created = await store.upsertDraft({
      translationKey: '', status: 'draft',
      shared: { date: '2024-10-03', countryCode: 'RO', region: 'europe', coordinates: { lat: 1, lng: 2 } },
      de: { locale: 'de', slug: 'live-de', title: 'Live DE', excerpt: 'e', country: 'Rumänien', heroImage: { src: 'https://i/hero', width: 1600, height: 900, alt: 'a' }, bodyMarkdown: '## b', images: {} },
      en: { locale: 'en', slug: 'live-en', title: 'Live EN', excerpt: 'e', country: 'Romania', heroImage: { src: 'https://i/hero', width: 1600, height: 900, alt: 'a' }, bodyMarkdown: '## b', images: {} },
    });
    const tk = created.translationKey;
    await store.publish(tk, await publishTokens(store, tk));
    const committed = (await store.list()).find((row) => row.translationKey === tk)!;
    expect(committed.publishedLocales).toEqual({
      de: { slug: 'live-de', title: 'Live DE', region: 'europe' },
      en: { slug: 'live-en', title: 'Live EN', region: 'europe' },
    });

    // The working row may be renamed without moving the committed projection.
    await pool.query(`UPDATE posts SET slug='draft-de' WHERE translation_key=$1 AND locale='de'`, [tk]);
    const renamed = (await store.list()).find((row) => row.translationKey === tk)!;
    expect(renamed.slugs).toEqual({ de: 'draft-de', en: 'live-en' });
    expect(renamed.publishedLocales).toEqual({
      de: { slug: 'live-de', title: 'Live DE', region: 'europe' },
      en: { slug: 'live-en', title: 'Live EN', region: 'europe' },
    });
    await pool.end();
  });

  it('list() falls back to the EN hero when the DE row has the empty-src placeholder', async () => {
    const pool = createPool(url!);
    await ensureSchema(pool);
    await pool.query('DELETE FROM posts');
    const store = pgPostStore(pool);
    const created = await store.upsertDraft({
      translationKey: '', status: 'draft',
      shared: { date: '2024-10-03', countryCode: 'RO', region: 'europe', coordinates: { lat: 1, lng: 2 } },
      de: { locale: 'de', slug: 'fb-de', title: 'T', excerpt: 'e', country: 'X', heroImage: { src: '', width: 0, height: 0, alt: '' }, bodyMarkdown: '## b', images: {} },
      en: { locale: 'en', slug: 'fb-en', title: 'T', excerpt: 'e', country: 'X', heroImage: { src: 'https://i/en-hero', width: 800, height: 600, alt: 'a' }, bodyMarkdown: '## b', images: {} },
    });
    const summary = (await store.list()).find((p) => p.translationKey === created.translationKey);
    expect(summary).toMatchObject({ heroSrc: 'https://i/en-hero', heroWidth: 800 });
    await pool.end();
  });

  it('getCmsStats counts pairs as draft or published and nothing else (#121)', async () => {
    const pool = createPool(url!);
    await ensureSchema(pool);
    await pool.query('DELETE FROM posts');
    const store = pgPostStore(pool);
    const mk = (n: string, extra: { categories?: string[]; tags?: string[] } = {}) => store.upsertDraft({
      translationKey: '', status: 'draft',
      shared: { date: '2024-10-03', countryCode: 'RO', region: 'europe', coordinates: { lat: 1, lng: 2 }, ...extra },
      de: { locale: 'de', slug: `st-${n}-de`, title: 'T', excerpt: 'e', country: 'X', heroImage: { src: 'https://i/h', width: 10, height: 10, alt: 'a' }, bodyMarkdown: '## b', images: {} },
      en: { locale: 'en', slug: `st-${n}-en`, title: 'T', excerpt: 'e', country: 'X', heroImage: { src: 'https://i/h', width: 10, height: 10, alt: 'a' }, bodyMarkdown: '## b', images: {} },
    });
    const a = await mk('a');
    await store.publish(a.translationKey, await publishTokens(store, a.translationKey));
    await mk('b', { categories: ['City'], tags: ['x', 'y'] });
    expect(await store.getCmsStats!()).toEqual({ totalPosts: 2, draftPosts: 1, publishedPosts: 1, totalCategories: 1, totalTags: 2 });
    await pool.end();
  });

  it('prunes the history to the newest REVISION_CAP snapshots', async () => {
    const store = pgPostStore(pool);
    let cur = await store.upsertDraft(base('cap', 'v1'));
    const tk = cur.translationKey;
    for (let i = 2; i <= REVISION_CAP + 6; i++) {
      cur = await store.upsertDraft({ ...cur, de: { ...cur.de, title: `v${i}` } });
    }
    const revs = await store.listRevisions(tk);
    expect(revs).toHaveLength(REVISION_CAP);
    expect(revs[0]!.title).toBe(`v${REVISION_CAP + 5}`);
    expect(revs.some((r) => r.title === 'v5')).toBe(false); // oldest pruned
    const count = await pool.query(`SELECT count(*)::int AS n FROM post_revisions WHERE translation_key=$1`, [tk]);
    expect(count.rows[0].n).toBe(REVISION_CAP);
  });

  // #137: post_revisions has no FK, so nothing cascades on its own.
  it('remove() deletes the post\'s revisions with it and leaves other posts\' revisions alone', async () => {
    const store = pgPostStore(pool);
    const doomed = await store.upsertDraft(base('doomed'));
    await store.upsertDraft({ ...doomed, de: { ...doomed.de, title: 'edited' } });
    const kept = await store.upsertDraft(base('kept'));
    await store.upsertDraft({ ...kept, de: { ...kept.de, title: 'edited' } });
    const [doomedRev] = await store.listRevisions(doomed.translationKey);
    expect(doomedRev).toBeDefined();

    await store.remove(doomed.translationKey);
    expect(await store.listRevisions(doomed.translationKey)).toEqual([]);
    expect(await store.getRevision(doomed.translationKey, doomedRev!.id)).toBeNull();
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM post_revisions WHERE translation_key=$1`, [doomed.translationKey]);
    expect(rows[0].n).toBe(0);
    expect(await store.listRevisions(kept.translationKey)).toHaveLength(1);

    // An unknown key still reports not found and deletes nothing — not even
    // orphans under that key (a restored dump before the next boot sweep).
    await pool.query(
      `INSERT INTO post_revisions (id, translation_key, snapshot) VALUES ($1, 'no-such-post', '{"status":"draft","de":{"title":"orphan"}}')`,
      [randomUUID()],
    );
    await expect(store.remove('no-such-post')).rejects.toThrow('post not found');
    const orphans = await pool.query(`SELECT count(*)::int AS n FROM post_revisions WHERE translation_key='no-such-post'`);
    expect(orphans.rows[0].n).toBe(1);
    expect(await store.listRevisions(kept.translationKey)).toHaveLength(1);
  });

  it('remove() also deletes a revision committed by a save it had to wait for', async () => {
    // A cooperating save holds the pair lock with an uncommitted revision.
    // Deletion must wait, then see and remove that revision after commit.
    const store = pgPostStore(pool);
    const post = await store.upsertDraft(base('racy'));
    const tk = post.translationKey;
    const saver = await pool.connect();
    try {
      await saver.query('BEGIN');
      await lockPostPair(saver, tk);
      const pid = (await saver.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
      await saver.query(
        `INSERT INTO post_revisions (id, translation_key, snapshot) VALUES ($1, $2, '{"status":"draft","de":{"title":"late"}}')`,
        [randomUUID(), tk],
      );
      await saver.query(`UPDATE posts SET updated_at = now() WHERE translation_key = $1`, [tk]);
      const removal = store.remove(tk);
      // Observe blocking by this exact transaction, not an incidental SQL
      // statement spelling. Bound the wait and always roll back on failure.
      let blocked = false;
      for (let attempt = 0; attempt < 200; attempt++) {
        const { rowCount } = await pool.query(
          'SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
          [pid],
        );
        if (rowCount) { blocked = true; break; }
        await scheduler.wait(10);
      }
      expect(blocked).toBe(true);
      await saver.query('COMMIT');
      await removal;
    } finally {
      await saver.query('ROLLBACK');
      saver.release();
    }
    expect(await store.get(tk)).toBeNull();
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM post_revisions WHERE translation_key=$1`, [tk]);
    expect(rows[0].n).toBe(0);
  });

  it('ensureSchema sweeps revisions orphaned before #137 and keeps live posts\' revisions', async () => {
    const store = pgPostStore(pool);
    const live = await store.upsertDraft(base('live'));
    await store.upsertDraft({ ...live, de: { ...live.de, title: 'edited' } });
    // A revision whose post is gone — what a pre-#137 delete left behind.
    await pool.query(
      `INSERT INTO post_revisions (id, translation_key, snapshot) VALUES ($1, 'ghost-post', '{"status":"draft","de":{"title":"secret"}}')`,
      [randomUUID()],
    );
    await ensureSchema(pool);
    const ghosts = await pool.query(`SELECT count(*)::int AS n FROM post_revisions WHERE translation_key='ghost-post'`);
    expect(ghosts.rows[0].n).toBe(0);
    expect(await store.listRevisions(live.translationKey)).toHaveLength(1);
  });
});
