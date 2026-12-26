import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BackupError, DUMP_VERSION, SEO_TITLE_DUMP_VERSION, SUPPORTED_DUMP_VERSIONS, dumpDatabase, readDump, type Connectable, type Dump,
} from '../src/backup.js';
import { identityDumpRow } from './site-identity-fixture.js';
import { DEFAULT_NAVIGATION } from '../../site/src/lib/navigation.js';

const stamp = '2026-12-26T12:00:00.000Z';
let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'seo-title-backup-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

interface Titles { working?: unknown; frozen?: unknown }
const row = (locale: 'de' | 'en', { working, frozen }: Titles): Record<string, unknown> => ({
  translation_key: 'story', locale, omitted: false, status: 'published', published_at: stamp,
  published_snapshot: { title: `Live ${locale}`, ...(frozen === undefined ? {} : { seo_title: frozen }) },
  ...(working === undefined ? {} : { seo_title: working }),
});
function fixture(de: Titles, en: Titles, version = DUMP_VERSION): Dump {
  return { version, createdAt: stamp, tables: {
    users: [], post_routes: [], site_identity: [identityDumpRow()], site_identity_assets: [],
    journeys: [], journey_locales: [], journey_members: [],
    pages: [], site_nav: [{ id: 1, config: DEFAULT_NAVIGATION, updated_at: stamp }],
    site_language: [{ id: true, primary_locale: 'de', enabled_locales: ['de', 'en'], locked_at: stamp, updated_at: stamp }],
    posts: [row('de', de), row('en', en)],
  } };
}
async function save(dump: Dump): Promise<string> {
  const path = join(dir, 'db-20261226-120000.json.gz');
  await writeFile(path, gzipSync(JSON.stringify(dump)));
  return path;
}
const read = async (dump: Dump): Promise<Dump> => readDump(await save(dump));
const invalid = /Invalid story search titles in backup/;

describe('story search title in dump v16', () => {
  it('is the first version to carry it, and every older version stays restorable', () => {
    expect(SEO_TITLE_DUMP_VERSION).toBe(16);
    expect(DUMP_VERSION).toBeGreaterThanOrEqual(SEO_TITLE_DUMP_VERSION);
    expect(SUPPORTED_DUMP_VERSIONS).toContain(SEO_TITLE_DUMP_VERSION);
  });

  it('keeps working and published overrides independent per locale', async () => {
    const dump = fixture({ working: 'Entwurf DE', frozen: 'Live DE' }, { working: null, frozen: 'Live EN' });
    expect(await read(dump)).toEqual(dump);
    const swapped = fixture({ working: null, frozen: null }, { working: 'Draft EN', frozen: undefined });
    expect(await read(swapped)).toEqual(swapped);
  });

  it('accepts exactly 120 code points and refuses 121', async () => {
    const edge = '\u{1F600}'.repeat(120);
    expect(await read(fixture({ working: edge, frozen: edge }, {}))).toEqual(fixture({ working: edge, frozen: edge }, {}));
    await expect(read(fixture({ working: edge + 'x' }, {}))).rejects.toThrow(invalid);
    await expect(read(fixture({}, { frozen: edge + 'x' }))).rejects.toThrow(invalid);
  });

  const hostile: [string, unknown][] = [
    ['padded', ' Title'], ['trailing space', 'Title '], ['empty', ''], ['line break', 'a\nb'], ['carriage return', 'a\rb'],
    ['line separator', 'a\u2028b'], ['NUL', 'a\u0000b'], ['tab', 'a\tb'], ['DEL', 'a\u007fb'], ['lone surrogate', 'a\ud800b'],
    ['too long', 'x'.repeat(121)], ['number', 5], ['boolean', true], ['object', { text: 'x' }], ['array', ['x']],
  ];
  it.each(hostile)('refuses a malformed working value in either locale: %s', async (_name, value) => {
    await expect(read(fixture({ working: value }, {}))).rejects.toThrow(invalid);
    await expect(read(fixture({}, { working: value }))).rejects.toThrow(invalid);
  });
  it.each(hostile)('refuses a malformed frozen value in either locale: %s', async (_name, value) => {
    await expect(read(fixture({ frozen: value }, {}))).rejects.toThrow(invalid);
    await expect(read(fixture({}, { frozen: value }))).rejects.toThrow(invalid);
  });

  it('treats a snapshot without the key (every historical snapshot) as no override', async () => {
    const dump = fixture({ working: 'Entwurf' }, {});
    expect(await read(dump)).toEqual(dump);
  });

  it.each([14, 15])('reads a v%i set that has no override, with or without null keys', async version => {
    const none = fixture({}, {}, version);
    expect(await read(none)).toEqual(none);
    const nulls = fixture({ working: null, frozen: null }, { working: null, frozen: null }, version);
    expect(await read(nulls)).toEqual(nulls);
  });

  it.each([14, 15])('refuses a v%i set that carries an override in either copy', async version => {
    for (const [de, en] of [[{ working: 'Titel' }, {}], [{}, { frozen: 'Title' }]] as const) {
      await expect(read(fixture(de, en, version))).rejects.toThrow(invalid);
    }
  });
});

describe('story search title capture', () => {
  const language = { id: true, primary_locale: 'de', enabled_locales: ['de', 'en'], locked_at: null, updated_at: stamp };
  const fakeDb = (posts: Record<string, unknown>[], seoTitleColumn = true): Connectable => {
    const query = async (sql: string) => ({
      rows: sql.includes("attname='seo_title'") ? [{ present: seoTitleColumn }]
        : sql.includes('FROM pg_attribute') ? [{ present: true }]
        : sql.includes('to_regclass') ? [{ present: true, journeys: true, locales: true, members: true }]
        : sql.includes('FROM site_language') ? [language]
        : sql.includes('FROM site_nav') ? [{ id: 1, config: DEFAULT_NAVIGATION, updated_at: stamp }]
        : /FROM journey(?:s|_locales|_members)/.test(sql) ? []
        : sql.includes('FROM users') || sql.includes('FROM pages') || sql.includes('FROM media') || sql.includes('FROM app_secrets')
          || sql.includes('FROM comments') || sql.includes('FROM post_routes') || sql.includes('FROM site_identity_assets') ? []
        : sql.includes('FROM site_identity') ? [identityDumpRow()]
        : posts,
    });
    return { query, connect: async () => ({ query, release() {} }) };
  };
  const written = async (): Promise<Dump> => {
    const [name] = await readdir(dir);
    return JSON.parse(gunzipSync(await readFile(join(dir, name!))).toString('utf8')) as Dump;
  };
  const pair = (de: Titles, en: Titles) => [row('de', de), row('en', en)];

  it('writes both values of both locales into a v16 set', async () => {
    const posts = pair({ working: 'Entwurf DE', frozen: 'Live DE' }, { working: null, frozen: 'Live EN' });
    await dumpDatabase(fakeDb(posts), dir, new Date(stamp));
    const dump = await written();
    expect(dump.version).toBe(DUMP_VERSION);
    expect(dump.tables.posts).toEqual(posts);
  });

  it('refuses a non-canonical stored value in either copy and publishes no file', async () => {
    for (const posts of [pair({ working: ' padded ' }, {}), pair({}, { frozen: 'a\nb' }), pair({ working: 'x'.repeat(121) }, {})]) {
      await expect(dumpDatabase(fakeDb(posts), dir, new Date(stamp))).rejects.toThrow(BackupError);
      expect(await readdir(dir)).toEqual([]);
    }
  });

  it('labels a pre-migration capture without the column as v15 and drops the empty keys', async () => {
    await dumpDatabase(fakeDb(pair({ working: null, frozen: null }, { working: null, frozen: null }), false), dir, new Date(stamp), { preLanguageMigration: true });
    const dump = await written();
    expect(dump.version).toBe(SEO_TITLE_DUMP_VERSION - 1);
    for (const post of dump.tables.posts) {
      expect(Object.hasOwn(post, 'seo_title')).toBe(false);
      expect(Object.hasOwn(post.published_snapshot as object, 'seo_title')).toBe(false);
    }
  });

  it('never captures a real override as a legacy recovery set', async () => {
    for (const posts of [pair({ working: 'Titel' }, {}), pair({}, { frozen: 'Title' })]) {
      await expect(dumpDatabase(fakeDb(posts, false), dir, new Date(stamp), { preLanguageMigration: true })).rejects.toThrow(/legacy recovery set/);
      expect(await readdir(dir)).toEqual([]);
    }
  });
});
