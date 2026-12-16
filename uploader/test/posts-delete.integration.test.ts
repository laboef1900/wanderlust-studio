import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { postgresTripsLoader } from '../../site/src/lib/postgres-loader.js';
import { createDbBackup } from '../src/backup.js';
import { withBuildSnapshot } from '../src/build-snapshot.js';
import { createSiteBuilder } from '../src/build.js';
import { ensureSchema } from '../src/db.js';
import { createEncodeQueue } from '../src/encode-queue.js';
import { emptyMediaExif } from '../src/exif.js';
import { createGpxFiles } from '../src/gpx-files.js';
import { memoryMediaStore } from '../src/media-store.js';
import { pgPageStore } from '../src/pages.js';
import { pgPostStore, type PostLocale } from '../src/posts.js';
import { memorySecretsStore } from '../src/secrets.js';
import { buildServer } from '../src/server.js';
import { memorySessionStore } from '../src/sessions.js';
import { createSettingsStore, defaultSettings } from '../src/settings.js';
import { seedSiteIdentity } from '../src/site-identity.js';
import { memoryUserStore } from '../src/users.js';
import { createWorkLock } from '../src/work-lock.js';
import { publishBody, publishTokens } from './publish-tokens.js';
import { TEST_TRUST } from './trusted-proxy-fixture.js';

const url = process.env.TEST_DATABASE_URL;
const origin = 'https://images.test';
const endpoints = ['single', 'bulk'] as const;

function barrier() {
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  return { entered: entered.promise, release: resume.resolve, pause() { entered.resolve(); return resume.promise; } };
}

(url ? describe : describe.skip)('rebuild after committed post deletion (#701)', () => {
  let owner: pg.Pool;
  let pool: pg.Pool;
  let schema: string;
  let root: string;
  let close: (() => Promise<void>) | undefined;

  beforeEach(async () => {
    schema = `posts_delete_${randomUUID().replaceAll('-', '')}`;
    owner = new pg.Pool({ connectionString: url });
    await owner.query(`CREATE SCHEMA ${schema}`);
    const connection = new URL(url!);
    connection.searchParams.set('options', `-c search_path=${schema}`);
    pool = new pg.Pool({ connectionString: connection.href });
    await ensureSchema(pool);
    await seedSiteIdentity(pool);
    vi.stubEnv('DATABASE_URL', connection.href);
    vi.stubEnv('PUBLIC_BASE_URL', origin);
    root = await mkdtemp(join(await realpath(tmpdir()), 'posts-delete-'));
  });
  afterEach(async () => {
    await close?.();
    close = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await pool.end();
    await owner.query(`DROP SCHEMA ${schema} CASCADE`);
    await owner.end();
    await rm(root, { recursive: true, force: true });
  });

  async function fixture(...snapshots: { pause(): Promise<void> }[]) {
    const storageDir = join(root, 'images');
    const siteDir = join(root, 'site');
    const backupDir = join(root, 'backup');
    await mkdir(storageDir);
    const files = createGpxFiles({ storageDir });
    let writable = true;
    const posts = pgPostStore(pool, { routeFiles: files, isWritable: () => writable });
    const media = memoryMediaStore({ baseUrl: origin });
    await media.upsert({ key: 'hero', status: 'ready', width: 640, height: 480, origBytes: 1,
      exif: emptyMediaExif(), uploadedBy: null });
    const lock = createWorkLock();
    const queue = createEncodeQueue({ store: media, storageDir, lock });
    const builder = createSiteBuilder({ siteAppDir: join(root, 'astro'), releasesRoot: siteDir, lock,
      // Use the real exporter, trips loader, manifest, promotion and HTTP serving.
      // Only the page template is reduced to the loaded story body for this fixture.
      runBuild: (outDir, manifestPath) => withBuildSnapshot(pool, { timeoutMs: 5000 }, async snapshot => {
        await snapshots.shift()?.pause();
        vi.stubEnv('SITE_DATABASE_SNAPSHOT', snapshot.databaseSnapshot);
        vi.stubEnv('SITE_LANGUAGE_JSON', JSON.stringify(snapshot.language));
        vi.stubEnv('SITE_RELEASE_MANIFEST', manifestPath);
        const entries = new Map<string, string>();
        const loader = postgresTripsLoader();
        await loader.load({
          store: { clear() { entries.clear(); }, set({ id, body }: { id: string; body: string }) { entries.set(id, body); return true; } },
          parseData: async ({ data }: { data: unknown }) => data,
          renderMarkdown: async (body: string) => ({ html: body }), logger: { info() {}, warn: console.warn },
        } as unknown as Parameters<typeof loader.load>[0]);
        await mkdir(outDir, { recursive: true });
        await writeFile(join(outDir, 'index.html'), `Stories: ${entries.size}`);
        for (const [id, body] of entries) {
          const dir = join(outDir, id.replace(/^de\//, ''));
          await mkdir(dir, { recursive: true });
          await writeFile(join(dir, 'index.html'), body);
        }
      }),
    });
    const users = memoryUserStore();
    const sessions = memorySessionStore();
    const admin = await users.create({ username: 'admin', password: 'test-password-123', isAdmin: true });
    const cookies = { sid: await sessions.create(admin.id, 60_000) };
    const app = buildServer({ trustProxy: TEST_TRUST, storageDir, siteDir, backupDir, baseUrl: origin, imgHost: 'images.test',
      users, sessions, posts, media, pages: pgPageStore(pool), builder, encodeQueue: queue, secrets: memorySecretsStore(),
      settings: createSettingsStore({ path: join(root, 'settings.json'), defaults: defaultSettings() }),
      dbBackup: createDbBackup({ db: pool, dir: backupDir, retention: () => 1, routeFiles: files }),
      dbCheck: async () => { await pool.query('SELECT 1'); }, isWritable: () => writable,
    });
    close = async () => { await app.close(); await builder.quiesce(); await queue.quiesce(); };
    async function story(slug: string, published = false) {
      const locale = (locale: 'de' | 'en'): PostLocale => ({ locale, slug, title: 'A story', excerpt: 'Excerpt',
        country: 'Germany', bodyMarkdown: `${slug} in ${locale}`, images: {},
        heroImage: { src: `${origin}/hero`, width: 640, height: 480, alt: 'View' } });
      const { translationKey: tk } = await posts.upsertDraft({ translationKey: '', status: 'draft',
        shared: { date: '2026-12-16', countryCode: 'DE', region: 'europe', coordinates: { lat: 1, lng: 2 } },
        de: locale('de'), en: locale('en') });
      if (published) await posts.publish(tk, await publishTokens(posts, tk));
      return tk;
    }
    async function remove(mode: typeof endpoints[number], ...keys: string[]) {
      return mode === 'single'
        ? app.inject({ method: 'DELETE', url: `/posts/${keys[0]}`, cookies })
        : app.inject({ method: 'POST', url: '/posts/bulk', cookies, payload: { action: 'delete', keys } });
    }
    return { app, posts, builder, files, cookies, story, remove, loseOwnership: () => { writable = false; } };
  }

  it.each(endpoints)('%s queues a later release when Publish captures the draft before Delete locks it', async mode => {
    const beforeLock = barrier();
    const first = barrier();
    const next = barrier();
    const { app, posts, builder, files, cookies, story, remove } = await fixture(first, next);
    const tk = await story('racing');
    const list = files.listOriginals;
    vi.spyOn(files, 'listOriginals').mockImplementationOnce(async hash => {
      await beforeLock.pause(); // Inside the route-file gate, before the deletion transaction.
      return list(hash);
    });
    const queued = Promise.withResolvers<void>();
    const build = builder.build;
    vi.spyOn(builder, 'build').mockImplementation(trigger => {
      const result = build(trigger);
      if (trigger !== 'publish') queued.resolve();
      return result;
    });
    try {
      const deleting = remove(mode, tk);
      await expect(Promise.race([beforeLock.entered, deleting])).resolves.toBeUndefined();
      expect((await posts.get(tk))?.status).toBe('draft');
      // Publish exports its optional backup after promotion, by which time the pair is gone.
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const publishing = Promise.resolve(app.inject({ method: 'POST', url: `/posts/${tk}/publish`, cookies, payload: await publishBody(posts, tk) }));
      await expect(Promise.race([first.entered, publishing])).resolves.toBeUndefined();
      beforeLock.release();
      await expect(Promise.race([queued.promise, deleting])).resolves.toBeUndefined();
      expect(await posts.get(tk)).toBeNull();
      expect((await builder.status()).running?.queued).toBe(true);

      // Even though deletion has committed, the first loader must see the older snapshot.
      first.release();
      const published = await publishing;
      expect(log).toHaveBeenCalledWith(expect.stringContaining('MDX backup'), tk, expect.objectContaining({ code: 'not_found' }));
      expect(published.json()).toMatchObject({ published: true, build: { ok: true } });
      await expect(Promise.race([next.entered, deleting])).resolves.toBeUndefined();
      expect((await app.inject({ url: '/racing/' })).body).toBe('racing in de');
      expect((await app.inject({ url: '/en/racing/' })).body).toBe('racing in en');

      next.release();
      const deleted = await deleting;
      expect(deleted.statusCode).toBe(200);
      expect(deleted.json()).toMatchObject({ build: { ok: true, release: expect.any(String) } });
      expect(deleted.json().build.release).not.toBe(published.json().build.release);
      expect(await builder.status()).toMatchObject({ live: { release: deleted.json().build.release },
        last: { triggers: [mode === 'single' ? 'delete' : 'bulk'] } });
      expect((await app.inject({ url: '/' })).body).toBe('Stories: 0');
      for (const url of ['/racing/', '/en/racing/']) expect((await app.inject({ url })).statusCode).toBe(404);
    } finally { beforeLock.release(); first.release(); next.release(); }
  });

  it.each(endpoints)('%s deletes drafts without a build or new response fields', async mode => {
    const { posts, builder, story, remove } = await fixture();
    const build = vi.spyOn(builder, 'build');
    const tk = await story('draft');
    const response = await remove(mode, tk);
    const publication = { availability: 'missing' };
    expect(response.json()).toEqual(mode === 'single' ? { deleted: true, publication }
      : { action: 'delete', succeeded: 1, failed: 0, results: [{ key: tk, ok: true, publication }] });
    expect(await posts.get(tk)).toBeNull();
    expect(build).not.toHaveBeenCalled();
  });

  async function rejectPublishedDelete() {
    await pool.query(`CREATE FUNCTION reject_delete() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'deferred delete refused'; END $$`);
    await pool.query(`CREATE CONSTRAINT TRIGGER reject_delete AFTER DELETE ON posts
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.slug = 'retained') EXECUTE FUNCTION reject_delete()`);
    return vi.spyOn(console, 'error').mockImplementation(() => {});
  }

  it.each(endpoints)('%s does not rebuild for a published deletion rejected at commit', async mode => {
    const { posts, builder, story, remove } = await fixture();
    const build = vi.spyOn(builder, 'build');
    const tk = await story('retained', true);
    const log = await rejectPublishedDelete();
    const response = await remove(mode, tk);
    expect(log.mock.calls.flat()).toContainEqual(expect.objectContaining({ message: 'deferred delete refused' }));
    expect(response.statusCode).toBe(mode === 'single' ? 500 : 200);
    if (mode === 'bulk') expect(response.json()).toMatchObject({ succeeded: 0, failed: 1, results: [{ key: tk, ok: false, error: 'internal error' }] });
    expect(response.body).not.toContain('deferred delete refused');
    expect(response.json()).not.toHaveProperty('build');
    expect(await posts.getPublishedLocales(tk)).toEqual(['de', 'en']);
    expect(build).not.toHaveBeenCalled();
  });

  it('rebuilds once for a mixed batch, including removals after a public change and a failure', async () => {
    const { app, posts, builder, story, remove } = await fixture();
    const build = vi.spyOn(builder, 'build');
    const first = await story('first', true);
    const failed = await story('retained', true);
    const draft = await story('draft');
    const last = await story('last', true);
    await rejectPublishedDelete();
    const response = await remove('bulk', first, failed, draft, last);
    expect(response.json()).toMatchObject({ succeeded: 3, failed: 1, build: { ok: true }, results: [
      { key: first, ok: true }, { key: failed, ok: false, error: 'internal error' },
      { key: draft, ok: true }, { key: last, ok: true },
    ] });
    expect(build.mock.calls).toEqual([['bulk']]);
    expect((await posts.list()).map(pair => pair.translationKey)).toEqual([failed]);
    expect((await app.inject({ url: '/retained/' })).body).toBe('retained in de');
    for (const url of ['/first/', '/last/']) expect((await app.inject({ url })).statusCode).toBe(404);
  });

  it.each(endpoints)('%s refuses an incomplete pair without scrubbing related data, even in one language', async mode => {
    const { posts, builder, story, remove } = await fixture();
    const build = vi.spyOn(builder, 'build');
    const primary = mode === 'single' ? 'de' : 'en';
    await posts.language.update({ primary, locales: [primary] });
    const tk = await story('stranded');
    await posts.upsertDraft((await posts.get(tk))!);
    await posts.publish(tk, await publishTokens(posts, tk));
    await pool.query('DELETE FROM posts WHERE translation_key=$1 AND locale<>$2', [tk, primary]);
    await pool.query('INSERT INTO comments (id,translation_key,locale,name,body) VALUES ($1,$2,$3,$4,$5)', [randomUUID(), tk, primary, 'Reader', 'Comment']);
    await pool.query(`INSERT INTO post_routes (translation_key,version,source_id,source_sha256,source_bytes,updated_at)
      VALUES ($1,$2,$3,repeat('a',64),1,now())`, [tk, randomUUID(), randomUUID()]);
    const journey = randomUUID();
    await pool.query('INSERT INTO journeys (id) VALUES ($1)', [journey]);
    await pool.query('INSERT INTO journey_members (journey_id,translation_key,position) VALUES ($1,$2,0)', [journey, tk]);
    const response = await remove(mode, tk);
    expect(response.statusCode).toBe(mode === 'single' ? 404 : 200);
    expect(response.json()).toMatchObject(mode === 'single' ? { error: 'post not found' }
      : { failed: 1, succeeded: 0, results: [{ key: tk, ok: false, error: 'post not found' }] });
    for (const table of ['posts', 'comments', 'post_revisions', 'post_routes', 'journey_members']) {
      expect((await pool.query(`SELECT 1 FROM ${table} WHERE translation_key=$1`, [tk])).rowCount, table).toBe(1);
    }
    expect((await pool.query('SELECT 1 FROM route_cleanup')).rowCount).toBe(0);
    expect(build).not.toHaveBeenCalled();
  });

  it('preserves the read-only refusal when ownership is lost after admission', async () => {
    const { posts, builder, files, story, remove, loseOwnership } = await fixture();
    const build = vi.spyOn(builder, 'build');
    const tk = await story('protected', true);
    const list = files.listOriginals;
    vi.spyOn(files, 'listOriginals').mockImplementationOnce(async hash => {
      const originals = await list(hash);
      loseOwnership();
      return originals;
    });
    expect((await remove('single', tk)).statusCode).toBe(503);
    expect(await posts.getPublishedLocales(tk)).toEqual(['de', 'en']);
    expect(build).not.toHaveBeenCalled();
  });

  it('counts a published secondary row even when the primary is draft, without a route-file gate', async () => {
    const { story } = await fixture();
    const tk = await story('secondary', true);
    await pool.query("UPDATE posts SET status='draft' WHERE translation_key=$1 AND locale='de'", [tk]);
    await expect(pgPostStore(pool).remove(tk)).resolves.toEqual({ wasPublished: true });
  });
});
