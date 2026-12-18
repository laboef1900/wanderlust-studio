import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterEach, expect, it, vi } from 'vitest';
import { ensureSchema } from '../src/db.js';
import { pgPostStore } from '../src/posts.js';
import { MAX_BULK_KEYS } from '../src/server-context.js';
import { buildRoutesFixture } from './build-routes-fixture.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const databaseUrl = process.env.TEST_DATABASE_URL;
it.runIf(databaseUrl)('rejects 101 keys without mutation and processes exactly 100 with at most one rebuild per action', async () => {
  const schema = `bulk_limit_${randomUUID().replaceAll('-', '')}`;
  const owner = new pg.Pool({ connectionString: databaseUrl });
  await owner.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  cleanup.push(async () => { await pool.end(); await owner.query(`DROP SCHEMA ${schema} CASCADE`); await owner.end(); });
  await ensureSchema(pool);
  const posts = pgPostStore(pool);
  const { app, cookies, builder, tk } = await buildRoutesFixture(cleanup, { posts });
  const build = vi.spyOn(builder, 'build');
  const template = (await posts.get(tk))!;
  const keys = [tk];
  for (let i = 1; i <= MAX_BULK_KEYS; i++) {
    const row = await posts.upsertDraft({ translationKey: '', status: 'draft', shared: template.shared,
      de: { ...template.de, slug: `bericht-${i}` }, en: { ...template.en, slug: `story-${i}` } });
    keys.push(row.translationKey);
  }
  const intended = keys.slice(1);
  const baseLanguageUpdatedAt = (await posts.language.get()).updatedAt.toISOString();
  const bulk = (action: string, selected: string[]) => app.inject({ method: 'POST', url: '/posts/bulk', cookies,
    payload: { action, keys: selected, ...(action === 'publish' ? { baseLanguageUpdatedAt } : {}) } });
  const statuses = async () => (await posts.publicationFacts()).map(({ translationKey, status }) => [translationKey, status]).sort();
  for (const action of ['publish', 'unpublish', 'delete']) {
    const before = await statuses();
    build.mockClear();
    const rejected = await bulk(action, keys);
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json()).toEqual({ error: 'at most 100 posts per request' });
    expect(await statuses()).toEqual(before);
    expect(build).not.toHaveBeenCalled();

    const accepted = await bulk(action, intended);
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).toMatchObject({ succeeded: 100, failed: 0, results: intended.map((key) => ({ key, ok: true })) });
    expect(build.mock.calls).toEqual(action === 'delete' ? [] : [['bulk']]);
    const expected = action === 'delete' ? [] : intended.map((key) => [key, action === 'publish' ? 'published' : 'draft']);
    expect(await statuses()).toEqual([[tk, 'draft'], ...expected].sort());
  }
}, 30_000);
