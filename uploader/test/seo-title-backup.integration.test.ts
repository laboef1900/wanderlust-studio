import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureSchema, type DbPool } from '../src/db.js';
import { pgPostStore, type PostLocale, type PostStore } from '../src/posts.js';
import { DUMP_VERSION, dumpDatabase, readDump, restoreDatabase, type Dump } from '../src/backup.js';
import { seedSiteIdentity } from '../src/site-identity.js';
import { publishTokens } from './publish-tokens.js';

const url = process.env.TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;

interface StoredRow { translation_key: string; locale: string; seo_title: string | null; published_snapshot: Record<string, unknown> | null }

maybe('story search title in PostgreSQL backup and restore (v16)', () => {
  const schema = `seo_title_backup_${randomUUID().replaceAll('-', '')}`;
  let owner: DbPool;
  let pool: DbPool;
  let posts: PostStore;
  let dir: string;
  beforeAll(async () => {
    owner = new pg.Pool({ connectionString: url });
    await owner.query(`CREATE SCHEMA ${schema}`);
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await ensureSchema(pool);
    await seedSiteIdentity(pool);
    posts = pgPostStore(pool);
    dir = await mkdtemp(join(tmpdir(), 'seo-title-backup-'));
  });
  afterAll(async () => {
    await pool?.end();
    if (owner) { await owner.query(`DROP SCHEMA ${schema} CASCADE`); await owner.end(); }
  });

  async function publishedStory(): Promise<string> {
    const id = randomUUID();
    const locale = (code: 'de' | 'en'): PostLocale => ({ locale: code, slug: `${code}-${id}`, title: `Story ${code}`, country: 'Greece', excerpt: 'Excerpt',
      heroImage: { src: 'https://images.test/hero', width: 100, height: 100, alt: 'Hero' }, bodyMarkdown: 'Text', images: {} });
    const pair = await posts.upsertDraft({ translationKey: '', status: 'draft',
      shared: { date: '2026-01-01', countryCode: 'GR', region: 'europe', coordinates: { lat: 38, lng: 23 } }, de: locale('de'), en: locale('en') });
    await posts.publish(pair.translationKey, await publishTokens(posts, pair.translationKey));
    return pair.translationKey;
  }
  const stored = async (): Promise<StoredRow[]> => (await pool.query<StoredRow>(
    'SELECT translation_key, locale, seo_title, published_snapshot FROM posts ORDER BY translation_key, locale')).rows;
  /** The frozen copy is set directly: this suite owns recovery, not the publish path. */
  const freeze = (tk: string, locale: string, value: string) => pool.query(
    "UPDATE posts SET published_snapshot = jsonb_set(published_snapshot, '{seo_title}', to_jsonb($3::text)) WHERE translation_key=$1 AND locale=$2", [tk, locale, value]);
  const working = (tk: string, locale: string, value: string | null) => pool.query(
    'UPDATE posts SET seo_title=$3 WHERE translation_key=$1 AND locale=$2', [tk, locale, value]);
  const tamper = async (raw: Dump, name: string, mutate: (copy: Dump) => void): Promise<string> => {
    const copy = structuredClone(raw);
    mutate(copy);
    const path = join(dir, name);
    await writeFile(path, gzipSync(JSON.stringify(copy)));
    return path;
  };
  const snapshotOf = (post: Record<string, unknown>) => post.published_snapshot as Record<string, unknown>;

  /** Two published stories: one with independent overrides per locale, one with none (legacy-shaped snapshots). */
  async function seeded() {
    await pool.query('DELETE FROM posts');
    const both = await publishedStory();
    const none = await publishedStory();
    // DE: the draft edit differs from what is live. EN: nothing in the draft, something live.
    await working(both, 'de', 'Entwurf DE');
    await freeze(both, 'de', 'Live DE');
    await freeze(both, 'en', 'Live EN');
    // Snapshot key absent, as in every snapshot frozen before the field existed.
    await pool.query("UPDATE posts SET seo_title=NULL, published_snapshot = published_snapshot - 'seo_title' WHERE translation_key=$1", [none]);
    const before = await stored();
    const file = join(dir, await dumpDatabase(pool, dir));
    return { both, none, before, file };
  }

  it('carries working and frozen values of each locale independently through dump, wipe and restore', async () => {
    const { both, none, before, file } = await seeded();
    expect(before.find(r => r.translation_key === both && r.locale === 'de')).toMatchObject({ seo_title: 'Entwurf DE', published_snapshot: { seo_title: 'Live DE' } });
    expect(before.find(r => r.translation_key === both && r.locale === 'en')).toMatchObject({ seo_title: null, published_snapshot: { seo_title: 'Live EN' } });

    const dump = readDump(file);
    expect(dump.version).toBe(DUMP_VERSION);
    const captured = (tk: string, locale: string) => dump.tables.posts.find(p => p.translation_key === tk && p.locale === locale)!;
    expect(captured(both, 'de').seo_title).toBe('Entwurf DE');
    expect(snapshotOf(captured(both, 'de')).seo_title).toBe('Live DE');
    expect(captured(both, 'en').seo_title).toBeNull();
    expect(snapshotOf(captured(both, 'en')).seo_title).toBe('Live EN');
    expect(captured(none, 'de').seo_title).toBeNull();
    expect(Object.hasOwn(snapshotOf(captured(none, 'de')), 'seo_title')).toBe(false);

    await pool.query('DELETE FROM posts');
    await restoreDatabase(pool, file);
    expect(await stored()).toEqual(before);

    // The restored database is itself capturable (the pre-restore undo dump relies on this) and identical.
    const again = readDump(join(dir, await dumpDatabase(pool, dir)));
    // Pair rows share a created_at, so compare in a stable order rather than the dump's tie order.
    const byIdentity = (rows: Record<string, unknown>[]) => [...rows].sort((a, b) => `${a.translation_key}/${a.locale}`.localeCompare(`${b.translation_key}/${b.locale}`));
    expect(byIdentity(again.tables.posts)).toEqual(byIdentity(dump.tables.posts));
  });

  it('refuses malformed values in either copy before any write, leaving both locales untouched', async () => {
    const { before, file } = await seeded();
    expect(before.length).toBe(4);
    const raw = readDump(file);
    const cases: [string, (copy: Dump) => void][] = [
      ['working padded', copy => { copy.tables.posts[0]!.seo_title = ' padded '; }],
      ['working line break', copy => { copy.tables.posts[0]!.seo_title = 'a\nb'; }],
      ['working too long', copy => { copy.tables.posts[0]!.seo_title = 'x'.repeat(121); }],
      ['working not a string', copy => { copy.tables.posts[1]!.seo_title = 7; }],
      ['frozen control character', copy => { snapshotOf(copy.tables.posts[0]!).seo_title = 'a\u0000b'; }],
      ['frozen empty', copy => { snapshotOf(copy.tables.posts[1]!).seo_title = ''; }],
      ['frozen not a string', copy => { snapshotOf(copy.tables.posts[1]!).seo_title = { text: 'x' }; }],
      ['legacy version with a working value', copy => { copy.version = 15; copy.tables.posts[0]!.seo_title = 'Titel'; }],
      ['legacy version with a frozen value', copy => { copy.version = 15; snapshotOf(copy.tables.posts[0]!).seo_title = 'Title'; }],
    ];
    let index = 0;
    for (const [name, mutate] of cases) {
      const path = await tamper(raw, `db-20260101-0000${String(++index).padStart(2, '0')}.json.gz`, mutate);
      await expect(restoreDatabase(pool, path), name).rejects.toThrow(/Invalid story search titles in backup/);
      expect(await stored(), name).toEqual(before);
    }
  });

  it('restores a pre-v16 set with no override: working NULL, snapshots untouched', async () => {
    await pool.query('DELETE FROM posts');
    const tk = await publishedStory();
    await working(tk, 'de', 'Will be replaced');
    const raw = readDump(join(dir, await dumpDatabase(pool, dir)));
    const path = await tamper(raw, 'db-20260102-000000.json.gz', copy => {
      copy.version = 15;
      for (const post of copy.tables.posts) { delete post.seo_title; delete snapshotOf(post).seo_title; }
    });
    const withoutTitle = (snapshot: Record<string, unknown>) => Object.fromEntries(Object.entries(snapshot).filter(([key]) => key !== 'seo_title'));
    const snapshots = (await stored()).map(r => withoutTitle(r.published_snapshot!));
    await working(tk, 'en', 'Also replaced');
    await restoreDatabase(pool, path);
    const after = await stored();
    expect(after.map(r => r.seo_title)).toEqual([null, null]);
    expect(after.map(r => r.published_snapshot)).toEqual(snapshots);
  });
});
