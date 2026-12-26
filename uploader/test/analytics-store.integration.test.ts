import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnalyticsStore, PageView, TrafficCount } from '../src/analytics.js';
import { MISSING_PATHS_PER_DAY, TOP_STORIES, pgAnalyticsStore } from '../src/analytics-store.js';
import { ensureSchema, type DbPool } from '../src/db.js';
import { assertBootstrapOnlyTarget } from '../src/onboarding-bootstrap.js';

const url = process.env.TEST_DATABASE_URL;
const guard = () => {};

function clockAt(start: string) {
  let at = new Date(start);
  return { now: () => new Date(at), set(value: string) { at = new Date(value); } };
}
function traffic(overrides: Partial<TrafficCount> = {}): TrafficCount {
  return { day: '2026-12-26', path: '/de/lissabon/', kind: 'story', locale: 'de', translationKey: 'lisbon', views: 1, ...overrides };
}
const visitorOf = (id: string) => (salt: Buffer) => createHmac('sha256', salt).update(id).digest();
function page(overrides: Partial<PageView> = {}): PageView {
  return {
    path: '/de/lissabon/', translationKey: 'lisbon', locale: 'de', referrer: null, utmSource: null, utmMedium: null, utmCampaign: null,
    source: 'direct', country: 'CH', device: 'desktop', browser: 'Firefox', os: 'macOS', ...overrides,
  };
}
/** One view per visitor id, in order. */
async function record(store: AnalyticsStore, overrides: Partial<PageView>, ids: readonly string[]): Promise<void> {
  for (const id of ids) await store.view(page(overrides), visitorOf(id));
}
/** A pool whose first matching statement inside a checked-out transaction fails; everything else is real. */
function failOnce(target: DbPool, match: RegExp): DbPool {
  let armed = true;
  return new Proxy(target, {
    get(source, property) {
      if (property === 'connect') {
        return async () => {
          const client = await source.connect();
          return new Proxy(client, {
            get(connection, member) {
              if (member === 'query') {
                return async (...args: unknown[]) => {
                  const sql = typeof args[0] === 'string' ? args[0] : '';
                  if (armed && match.test(sql)) { armed = false; throw new Error('injected maintenance failure'); }
                  return Reflect.apply(connection.query, connection, args);
                };
              }
              const value: unknown = Reflect.get(connection, member);
              return typeof value === 'function' ? value.bind(connection) : value;
            },
          });
        };
      }
      const value: unknown = Reflect.get(source, property);
      return typeof value === 'function' ? value.bind(source) : value;
    },
  });
}

describe.skipIf(!url)('private statistics store (PostgreSQL)', () => {
  let owner: pg.Pool;
  let pool: DbPool;
  let schema: string;
  const query = async (sql: string, values?: unknown[]) => (await pool.query(sql, values)).rows;

  beforeEach(async () => {
    owner = new pg.Pool({ connectionString: url });
    schema = `analytics_${randomUUID().replaceAll('-', '')}`;
    await owner.query(`CREATE SCHEMA ${schema}`);
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await ensureSchema(pool);
  });
  afterEach(async () => {
    await pool.end();
    await owner.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await owner.end();
  });

  async function aggregateState(): Promise<string[]> {
    const state: string[] = [];
    for (const table of ['analytics_daily', 'analytics_daily_stories', 'analytics_daily_dimensions']) {
      state.push(...(await query(`SELECT row_to_json(t)::text AS row FROM ${table} t ORDER BY 1`)).map((row) => row.row));
    }
    return state;
  }

  describe('schema and onboarding bootstrap guard', () => {
    it('admits the schema, including one that predates statistics, and refuses stored statistics', async () => {
      await assertBootstrapOnlyTarget(pool, guard);
      await pool.query('DROP TABLE analytics_salt, analytics_views, analytics_daily, analytics_daily_stories, analytics_daily_dimensions, analytics_missing, analytics_traffic');
      await assertBootstrapOnlyTarget(pool, guard);
      await ensureSchema(pool);
      await assertBootstrapOnlyTarget(pool, guard);

      // An idle install's maintenance leaves only a salt-less watermark, which is not data.
      const store = pgAnalyticsStore(pool);
      await store.maintain();
      await assertBootstrapOnlyTarget(pool, guard);
      await record(store, {}, ['a']);
      await expect(assertBootstrapOnlyTarget(pool, guard)).rejects.toThrow(/empty bootstrap-only target/);

      await pool.query('TRUNCATE analytics_views, analytics_salt');
      await assertBootstrapOnlyTarget(pool, guard);
      await store.countTraffic([traffic()]);
      await expect(assertBootstrapOnlyTarget(pool, guard)).rejects.toThrow(/empty bootstrap-only target/);
    });

    it.each([
      ['a changed column type', 'ALTER TABLE analytics_daily ALTER COLUMN views TYPE bigint', /unknown table shape/],
      ['an extra column', 'ALTER TABLE analytics_views ADD COLUMN ip text', /unknown table shape/],
      ['a changed default', 'ALTER TABLE analytics_missing ALTER COLUMN hits SET DEFAULT 0', /unknown table shape/],
      ['a dropped visitor check', 'ALTER TABLE analytics_views DROP CONSTRAINT analytics_views_visitor_check', /missing bootstrap constraints/],
      ['a dropped salt check', 'ALTER TABLE analytics_salt DROP CONSTRAINT analytics_salt_salt_check', /missing bootstrap constraints/],
      ['a dropped singleton check', 'ALTER TABLE analytics_salt DROP CONSTRAINT analytics_salt_singleton_check', /missing bootstrap constraints/],
      ['an extra index', 'CREATE INDEX analytics_extra_idx ON analytics_missing (last_seen)', /unknown or modified bootstrap indexes/],
      ['a changed index', 'DROP INDEX analytics_views_day_idx; CREATE INDEX analytics_views_day_idx ON analytics_views (day DESC)', /unknown or modified bootstrap indexes/],
      ['a changed traffic counter type', 'ALTER TABLE analytics_traffic ALTER COLUMN views TYPE integer', /unknown table shape/],
      ['an extra traffic column', 'ALTER TABLE analytics_traffic ADD COLUMN visitor bytea', /unknown table shape/],
      ['a dropped traffic kind check', 'ALTER TABLE analytics_traffic DROP CONSTRAINT analytics_traffic_kind_check', /missing bootstrap constraints/],
      ['a dropped traffic locale check', 'ALTER TABLE analytics_traffic DROP CONSTRAINT analytics_traffic_locale_check', /missing bootstrap constraints/],
      ['a dropped traffic views check', 'ALTER TABLE analytics_traffic DROP CONSTRAINT analytics_traffic_views_check', /missing bootstrap constraints/],
      ['a dropped missing-path check', 'ALTER TABLE analytics_traffic DROP CONSTRAINT analytics_traffic_check', /missing bootstrap constraints/],
      ['an extra traffic index', 'CREATE INDEX analytics_traffic_extra_idx ON analytics_traffic (path)', /unknown or modified bootstrap indexes/],
    ] as const)('refuses %s', async (_name, statement, message) => {
      await pool.query(statement);
      await expect(assertBootstrapOnlyTarget(pool, guard)).rejects.toThrow(message);
    });
  });

  describe('privacy', () => {
    it('keeps addresses, user agents and salts out of every table, and hashes out of every rollup', async () => {
      const address = '203.0.113.77';
      const agent = 'Mozilla/5.0 (X11; Linux x86_64) SentinelBrowser/9.9';
      const clock = clockAt('2026-12-25T10:00:00Z');
      const store = pgAnalyticsStore(pool, clock.now);
      let salt = Buffer.alloc(0);
      const hash = (live: Buffer) => { salt = Buffer.from(live); return createHmac('sha256', live).update(`${address}|${agent}|site`).digest(); };
      await store.view(page({ referrer: 'news.example', utmSource: 'newsletter', utmMedium: 'email', utmCampaign: 'winter' }), hash);
      await store.missing('/de/old-link/');
      const visitorHex = createHmac('sha256', salt).update(`${address}|${agent}|site`).digest('hex');

      const dump = async (table: string) => (await query(`SELECT row_to_json(t)::text AS row FROM ${table} t`)).map((row) => row.row).join('\n');
      const tables = ['analytics_salt', 'analytics_views', 'analytics_daily', 'analytics_daily_stories', 'analytics_daily_dimensions', 'analytics_missing', 'analytics_traffic'];
      for (const table of tables) {
        const content = await dump(table);
        expect(content).not.toContain(address);
        expect(content).not.toContain('SentinelBrowser');
      }
      const columns = (await query(`SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name LIKE 'analytics\\_%'`))
        .map((row) => row.column_name as string);
      expect(columns.filter((name) => /(^|_)(ip|ua|agent|address|client|cookie|session)(_|$)/.test(name))).toEqual([]);
      expect(await dump('analytics_views')).toContain(visitorHex);
      expect(await dump('analytics_salt')).toContain(salt.toString('hex'));

      clock.set('2026-12-26T10:00:00Z');
      await store.maintain();
      const rolled = await dump('analytics_daily') + await dump('analytics_daily_stories') + await dump('analytics_daily_dimensions') + await dump('analytics_missing');
      expect(rolled).not.toContain(visitorHex);
      expect(rolled).not.toContain(salt.toString('hex'));
      expect(await query('SELECT count(*)::int AS n FROM analytics_salt WHERE salt IS NOT NULL')).toEqual([{ n: 0 }]);
      for (const table of tables) expect(await dump(table)).not.toContain(salt.toString('hex'));
      expect(JSON.stringify(await store.report('7d'))).not.toContain(visitorHex);
    });
  });

  describe('visitor salt', () => {
    it('persists one random 32-byte salt per day across restarts and retires it at maintenance, views or not', async () => {
      const clock = clockAt('2026-12-24T10:00:00Z');
      const seen: Buffer[] = [];
      const spy = (id: string) => (salt: Buffer) => { seen.push(Buffer.from(salt)); return visitorOf(id)(salt); };
      const store = pgAnalyticsStore(pool, clock.now);
      await store.view(page(), spy('a'));
      await store.view(page(), spy('b'));
      expect(seen[0]).toHaveLength(32);
      expect(seen[1]).toEqual(seen[0]);

      const restarted = pgAnalyticsStore(pool, clock.now);
      await restarted.view(page(), spy('a'));
      expect(seen[2]).toEqual(seen[0]);
      await restarted.maintain();
      expect(await query(`SELECT to_char(day, 'YYYY-MM-DD') AS day, salt FROM analytics_salt`)).toEqual([{ day: '2026-12-24', salt: seen[0] }]);
      await restarted.view(page(), spy('a'));
      expect(seen[3]).toEqual(seen[0]);

      // A new day with no views: maintenance alone deletes the salt but keeps the watermark.
      clock.set('2026-12-25T00:30:00Z');
      await store.maintain();
      expect(await query(`SELECT to_char(day, 'YYYY-MM-DD') AS day, salt FROM analytics_salt`)).toEqual([{ day: '2026-12-25', salt: null }]);

      // Visitors do not carry over: the same visitor hashes differently on the new day.
      await store.view(page(), spy('a'));
      expect(seen[4]).toHaveLength(32);
      expect(seen[4]).not.toEqual(seen[0]);
      expect(visitorOf('a')(seen[4]!)).not.toEqual(visitorOf('a')(seen[0]!));
      expect(await query('SELECT count(*)::int AS n FROM analytics_salt')).toEqual([{ n: 1 }]);
      expect((await query('SELECT salt FROM analytics_salt'))[0]!.salt).toEqual(seen[4]);
    });

    it('never recreates the salt of an expired day, and drops its late events', async () => {
      const clock = clockAt('2026-12-24T10:00:00Z');
      const store = pgAnalyticsStore(pool, clock.now);
      await record(store, {}, ['a']);
      clock.set('2026-12-25T10:00:00Z');
      await store.maintain();

      // 23:00 in Zurich on the day that already expired, through a warm and a cold store.
      clock.set('2026-12-24T22:00:00Z');
      for (const late of [store, pgAnalyticsStore(pool, clock.now)]) await record(late, {}, ['a', 'b']);
      expect(await query('SELECT count(*)::int AS n FROM analytics_views')).toEqual([{ n: 1 }]);
      expect(await query(`SELECT to_char(day, 'YYYY-MM-DD') AS day, salt FROM analytics_salt`)).toEqual([{ day: '2026-12-25', salt: null }]);
    });

    it('lets maintenance on a fresh database set the watermark before any view', async () => {
      const clock = clockAt('2026-12-25T10:00:00Z');
      const store = pgAnalyticsStore(pool, clock.now);
      await store.maintain();
      expect(await query(`SELECT to_char(day, 'YYYY-MM-DD') AS day, salt FROM analytics_salt`)).toEqual([{ day: '2026-12-25', salt: null }]);
      clock.set('2026-12-24T10:00:00Z');
      await record(store, {}, ['a']);
      expect(await query('SELECT count(*)::int AS n FROM analytics_views')).toEqual([{ n: 0 }]);
      clock.set('2026-12-25T10:00:00Z');
      await record(store, {}, ['a']);
      expect(await query('SELECT count(*)::int AS n FROM analytics_views')).toEqual([{ n: 1 }]);
    });

    it('agrees on one salt when many first views, even from several store instances, race', async () => {
      const clock = clockAt('2026-12-25T10:00:00Z');
      const salts: Buffer[] = [];
      const spy = (id: string) => (salt: Buffer) => { salts.push(Buffer.from(salt)); return visitorOf(id)(salt); };
      const stores = [1, 2, 3].map(() => pgAnalyticsStore(pool, clock.now));
      await Promise.all(stores.flatMap((store, s) => Array.from({ length: 12 }, (_, i) => store.view(page(), spy(`v${(s * 12 + i) % 9}`)))));
      expect(await query('SELECT count(*)::int AS n FROM analytics_salt')).toEqual([{ n: 1 }]);
      expect(salts).toHaveLength(36);
      expect(new Set(salts.map((salt) => salt.toString('hex'))).size).toBe(1);
      const report = await stores[0]!.report('7d');
      expect(report.current).toEqual({ views: 36, visitors: 9 });
    });
  });

  describe('views and reports', () => {
    it('counts each visitor once per day and sums the daily distincts, not period uniques', async () => {
      const clock = clockAt('2026-12-24T10:00:00Z');
      const store = pgAnalyticsStore(pool, clock.now);
      await record(store, {}, ['a', 'a', 'a', 'b']);
      clock.set('2026-12-25T10:00:00Z');
      await record(store, {}, ['a', 'a']);

      const live = await store.report('7d');
      expect(live.current).toEqual({ views: 6, visitors: 3 });
      expect(live.daily.filter((day) => day.views > 0)).toEqual([
        { day: '2026-12-24', views: 4, visitors: 2 }, { day: '2026-12-25', views: 2, visitors: 1 },
      ]);
      await store.maintain();
      expect(await store.report('7d')).toEqual(live);
    });

    it('zero-fills an empty report and compares with the preceding period', async () => {
      const clock = clockAt('2026-12-26T10:00:00Z');
      const store = pgAnalyticsStore(pool, clock.now);
      const empty = await store.report('7d');
      expect(empty.daily.map((day) => day.day)).toEqual(['2026-12-20', '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25', '2026-12-26']);
      expect(empty).toMatchObject({ current: { views: 0, visitors: 0 }, previous: { views: 0, visitors: 0 }, stories: [], sources: [], countries: [], devices: [], broken: [] });

      clock.set('2026-12-13T10:00:00Z');
      await record(store, {}, ['a']);
      clock.set('2026-12-19T10:00:00Z');
      await record(store, {}, ['a', 'b']);
      clock.set('2026-12-20T10:00:00Z');
      await record(store, {}, ['a']);
      clock.set('2026-12-26T10:00:00Z');
      await record(store, {}, ['c']);
      const week = await store.report('7d');
      expect(week.current).toEqual({ views: 2, visitors: 2 });
      expect(week.previous).toEqual({ views: 3, visitors: 3 });
      expect(week.daily).toHaveLength(7);
      expect((await store.report('30d')).daily).toHaveLength(30);
    });

    it.each([
      ['spring forward (23-hour day)', '2026-03-30T12:00:00Z', [
        ['2026-03-28T22:59:59Z', '2026-03-28'], ['2026-03-28T23:00:00Z', '2026-03-29'],
        ['2026-03-29T21:59:59Z', '2026-03-29'], ['2026-03-29T22:00:00Z', '2026-03-30'],
      ], ['2026-03-24', '2026-03-25', '2026-03-26', '2026-03-27', '2026-03-28', '2026-03-29', '2026-03-30'], [
        { day: '2026-03-28', views: 1, visitors: 1 }, { day: '2026-03-29', views: 2, visitors: 1 }, { day: '2026-03-30', views: 1, visitors: 1 },
      ]],
      ['fall back (25-hour day)', '2026-10-26T12:00:00Z', [
        ['2026-10-24T21:59:59Z', '2026-10-24'], ['2026-10-24T22:00:00Z', '2026-10-25'],
        ['2026-10-25T22:59:59Z', '2026-10-25'], ['2026-10-25T23:00:00Z', '2026-10-26'],
      ], ['2026-10-20', '2026-10-21', '2026-10-22', '2026-10-23', '2026-10-24', '2026-10-25', '2026-10-26'], [
        { day: '2026-10-24', views: 1, visitors: 1 }, { day: '2026-10-25', views: 2, visitors: 1 }, { day: '2026-10-26', views: 1, visitors: 1 },
      ]],
    ] as const)('assigns views to the Zurich calendar day across %s', async (_name, today, events, days, expected) => {
      const clock = clockAt(events[0][0]);
      const store = pgAnalyticsStore(pool, clock.now);
      for (const [instant] of events) {
        clock.set(instant);
        await record(store, {}, ['a']);
      }
      clock.set(today);
      const live = await store.report('7d');
      expect(live.daily.map((day) => day.day)).toEqual(days);
      expect(live.daily.filter((day) => day.views > 0)).toEqual(expected);
      await store.maintain();
      expect(await store.report('7d')).toEqual(live);
    });

    it('rolls up stories by translation key and language, and sources, countries and devices, identically live and rolled', async () => {
      const clock = clockAt('2026-12-25T10:00:00Z');
      const store = pgAnalyticsStore(pool, clock.now);
      const lisbonDe = { path: '/de/lissabon/', translationKey: 'lisbon', locale: 'de', source: 'search', country: 'CH', device: 'desktop' } as const;
      const lisbonEn = { path: '/en/lisbon/', translationKey: 'lisbon', locale: 'en', source: 'social', country: 'US', device: 'mobile' } as const;
      await record(store, lisbonDe, ['a', 'a', 'b']);
      await record(store, lisbonEn, ['a', 'c']);
      await record(store, { path: '/de/porto/', translationKey: 'porto', locale: 'de', source: 'other', country: 'DE', device: 'tablet' }, ['d']);
      await record(store, { path: '/de/', translationKey: null, locale: null, source: 'direct', country: 'unknown', device: 'desktop' }, ['e', 'e', 'f', 'g']);
      clock.set('2026-12-26T10:00:00Z');
      // The German page was renamed: the most-viewed path represents the language.
      await record(store, { ...lisbonDe, path: '/de/lissabon-neu/' }, ['a']);
      await record(store, lisbonEn, ['c']);

      const live = await store.report('7d');
      expect(live.current).toEqual({ views: 12, visitors: 9 });
      expect(live.stories).toEqual([
        { translationKey: 'lisbon', views: 7, languages: [{ locale: 'de', path: '/de/lissabon/', views: 4 }, { locale: 'en', path: '/en/lisbon/', views: 3 }] },
        { translationKey: 'porto', views: 1, languages: [{ locale: 'de', path: '/de/porto/', views: 1 }] },
      ]);
      expect(live.sources).toEqual([{ name: 'direct', views: 4 }, { name: 'search', views: 4 }, { name: 'social', views: 3 }, { name: 'other', views: 1 }]);
      expect(live.countries).toEqual([{ name: 'CH', views: 4 }, { name: 'unknown', views: 4 }, { name: 'US', views: 3 }, { name: 'DE', views: 1 }]);
      expect(live.devices).toEqual([{ name: 'desktop', views: 8 }, { name: 'mobile', views: 3 }, { name: 'tablet', views: 1 }]);

      await store.maintain();
      expect(await store.report('7d')).toEqual(live);
      // Only yesterday is closed: one day rolled up, today still live.
      expect(await query(`SELECT to_char(day, 'YYYY-MM-DD') AS day, views, visitors FROM analytics_daily`)).toEqual([{ day: '2026-12-25', views: 10, visitors: 7 }]);
    });

    it('limits top stories and still expands each by language', async () => {
      const clock = clockAt('2026-12-26T10:00:00Z');
      const store = pgAnalyticsStore(pool, clock.now);
      for (let i = 0; i < TOP_STORIES + 2; i++) {
        await record(store, { path: `/de/story-${i}/`, translationKey: `story-${String(i).padStart(2, '0')}` }, Array.from({ length: i + 1 }, (_, n) => `v${n}`));
      }
      const { stories } = await store.report('30d');
      expect(stories).toHaveLength(TOP_STORIES);
      expect(stories[0]).toMatchObject({ translationKey: 'story-11', views: 12 });
      expect(stories.some((story) => story.translationKey === 'story-00')).toBe(false);
      expect(stories.some((story) => story.translationKey === 'story-01')).toBe(false);
    });

    it('stores nothing when the database rejects the visitor hash', async () => {
      const store = pgAnalyticsStore(pool, clockAt('2026-12-26T10:00:00Z').now);
      await expect(store.view(page(), () => Buffer.alloc(31))).rejects.toThrow();
      expect(await query('SELECT count(*)::int AS n FROM analytics_views')).toEqual([{ n: 0 }]);
    });
  });

  describe('maintenance', () => {
    it('catches up after downtime, keeps 90 raw days, never loses a pruned day, and is idempotent', async () => {
      const clock = clockAt('2024-12-26T11:00:00Z');
      const store = pgAnalyticsStore(pool, clock.now);
      // The app was down: every one of these days is closed and unrolled when maintenance first runs.
      const days = ['2024-12-26', '2024-12-27', '2025-12-26', '2025-12-27', '2026-09-26', '2026-09-27', '2026-09-28', '2026-12-25', '2026-12-26'];
      for (const day of days) {
        clock.set(`${day}T11:00:00Z`);
        await record(store, { translationKey: day === '2026-12-25' ? 'lisbon' : null, locale: day === '2026-12-25' ? 'de' : null }, ['a', 'a', 'b']);
      }
      const before = await store.report('12m');
      await store.maintain();

      expect(await query(`SELECT DISTINCT to_char(day, 'YYYY-MM-DD') AS day FROM analytics_views ORDER BY 1`))
        .toEqual([{ day: '2026-09-28' }, { day: '2026-12-25' }, { day: '2026-12-26' }]);
      const rolled = (await query(`SELECT to_char(day, 'YYYY-MM-DD') AS day, views, visitors FROM analytics_daily ORDER BY day`)).map((row) => row.day);
      expect(rolled).toEqual(days.slice(0, -1));
      expect(await store.report('12m')).toEqual(before);

      // 12 months ending today start 2025-12-27; the preceding period is 2024-12-27 .. 2025-12-26.
      expect(before.current).toEqual({ views: 18, visitors: 12 });
      expect(before.previous).toEqual({ views: 6, visitors: 4 });
      expect(before.daily).toHaveLength(365);
      expect([before.daily[0]!.day, before.daily.at(-1)!.day]).toEqual(['2025-12-27', '2026-12-26']);
      expect(before.stories).toEqual([{ translationKey: 'lisbon', views: 3, languages: [{ locale: 'de', path: '/de/lissabon/', views: 3 }] }]);
      expect((await store.report('7d')).current).toEqual({ views: 6, visitors: 4 });
      expect((await store.report('30d')).current).toEqual({ views: 6, visitors: 4 });

      const state = await aggregateState();
      await store.maintain();
      await pgAnalyticsStore(pool, clock.now).maintain();
      expect(await aggregateState()).toEqual(state);
      expect(await query('SELECT count(*)::int AS n FROM analytics_views')).toEqual([{ n: 9 }]);
      expect(await store.report('12m')).toEqual(before);
    });

    it('rolls a failed run back whole and finishes it on retry', async () => {
      const clock = clockAt('2026-01-05T11:00:00Z');
      const store = pgAnalyticsStore(pool, clock.now);
      await record(store, {}, ['a', 'b']);
      clock.set('2026-01-06T11:00:00Z');
      await record(store, {}, ['a']);
      clock.set('2026-06-10T11:00:00Z');

      const failing = pgAnalyticsStore(failOnce(pool, /^DELETE FROM analytics_views/), clock.now);
      await expect(failing.maintain()).rejects.toThrow('injected maintenance failure');
      expect(await query('SELECT count(*)::int AS n FROM analytics_daily')).toEqual([{ n: 0 }]);
      expect(await query('SELECT count(*)::int AS n FROM analytics_views')).toEqual([{ n: 3 }]);

      await failing.maintain();
      expect(await query(`SELECT to_char(day, 'YYYY-MM-DD') AS day, views, visitors FROM analytics_daily ORDER BY day`))
        .toEqual([{ day: '2026-01-05', views: 2, visitors: 2 }, { day: '2026-01-06', views: 1, visitors: 1 }]);
      expect(await query('SELECT count(*)::int AS n FROM analytics_views')).toEqual([{ n: 0 }]);
      expect((await store.report('12m')).current).toEqual({ views: 3, visitors: 3 });
    });

    it('waits for an in-flight write before retiring the salt, and rolls that write up', async () => {
      const clock = clockAt('2026-06-10T10:00:00Z');
      const store = pgAnalyticsStore(pool, clock.now);
      await record(store, {}, ['a']);

      // A writer that already holds the live salt, as view() does for the length of its INSERT.
      const writer = await pool.connect();
      try {
        await writer.query('BEGIN');
        await writer.query('SELECT salt FROM analytics_salt WHERE singleton FOR SHARE');
        clock.set('2026-06-11T10:00:00Z');
        const maintaining = store.maintain();
        await vi.waitFor(async () => {
          const waiting = await owner.query(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE 'INSERT INTO analytics_salt%'`);
          expect(waiting.rowCount).toBeGreaterThan(0);
        }, { timeout: 5000 });
        await writer.query(`INSERT INTO analytics_views (day, path, source, country, device, browser, os, visitor)
          VALUES ('2026-06-10', '/de/', 'direct', 'CH', 'desktop', 'Firefox', 'macOS', $1)`, [randomBytes(32)]);
        await writer.query('COMMIT');
        await maintaining;
      } catch (error) {
        await writer.query('ROLLBACK');
        throw error;
      } finally { writer.release(); }
      expect(await query(`SELECT to_char(day, 'YYYY-MM-DD') AS day, views, visitors FROM analytics_daily`)).toEqual([{ day: '2026-06-10', views: 2, visitors: 2 }]);
    });

    it('never rolls a day up before its last write when rollover races concurrent views', async () => {
      const clock = clockAt('2026-06-10T21:59:00Z');
      const store = pgAnalyticsStore(pool, clock.now);
      await record(store, {}, ['warm']);
      const early = Array.from({ length: 30 }, (_, i) => store.view(page(), visitorOf(`early-${i}`)));
      clock.set('2026-06-10T22:00:01Z');
      const rollover = store.maintain();
      const late = Array.from({ length: 30 }, (_, i) => store.view(page(), visitorOf(`late-${i}`)));
      await Promise.all([...early, rollover, ...late]);
      await store.maintain();

      const raw = await query(`SELECT to_char(day, 'YYYY-MM-DD') AS day, count(*)::int AS views FROM analytics_views GROUP BY day ORDER BY day`);
      const rolled = await query(`SELECT to_char(day, 'YYYY-MM-DD') AS day, views FROM analytics_daily ORDER BY day`);
      expect(raw.reduce((sum, row) => sum + row.views, 0)).toBe(61);
      expect(rolled).toEqual([{ day: '2026-06-10', views: raw[0]!.views }]);
      expect(await query('SELECT count(*)::int AS n FROM analytics_salt WHERE salt IS NOT NULL AND day < $1::date', ['2026-06-11'])).toEqual([{ n: 0 }]);
    });
  });

  describe('broken links', () => {
    it('upserts a count and last seen per Zurich day and sums them over the range', async () => {
      const clock = clockAt('2026-12-26T22:58:00Z');
      const store = pgAnalyticsStore(pool, clock.now);
      await store.missing('/de/gone/');
      clock.set('2026-12-26T22:59:00Z');
      await store.missing('/de/gone/');
      await store.missing('/de/other/');
      // 23:00Z is already the 27th in Zurich.
      clock.set('2026-12-26T23:00:00Z');
      await store.missing('/de/gone/');
      expect(await query(`SELECT to_char(day, 'YYYY-MM-DD') AS day, path, hits FROM analytics_missing ORDER BY day, path`)).toEqual([
        { day: '2026-12-26', path: '/de/gone/', hits: 2 }, { day: '2026-12-26', path: '/de/other/', hits: 1 }, { day: '2026-12-27', path: '/de/gone/', hits: 1 },
      ]);

      clock.set('2026-12-27T12:00:00Z');
      expect((await store.report('7d')).broken).toEqual([
        { path: '/de/gone/', count: 3, lastSeen: '2026-12-26T23:00:00.000Z' },
        { path: '/de/other/', count: 1, lastSeen: '2026-12-26T22:59:00.000Z' },
      ]);
      await store.maintain();
      expect((await store.report('7d')).broken).toHaveLength(2);
    });

    it('admits at most 200 distinct paths a day, keeps counting admitted ones, and resets daily', async () => {
      const clock = clockAt('2026-12-26T10:00:00Z');
      const store = pgAnalyticsStore(pool, clock.now);
      for (let i = 0; i < MISSING_PATHS_PER_DAY + 25; i++) await store.missing(`/gone-${i}/`);
      await store.missing('/gone-0/');
      await store.missing(`/gone-${MISSING_PATHS_PER_DAY}/`);
      expect(await query('SELECT count(*)::int AS n FROM analytics_missing')).toEqual([{ n: 200 }]);
      expect(await query(`SELECT hits FROM analytics_missing WHERE path = '/gone-0/'`)).toEqual([{ hits: 2 }]);
      expect(await query(`SELECT 1 FROM analytics_missing WHERE path = $1`, [`/gone-${MISSING_PATHS_PER_DAY}/`])).toEqual([]);

      clock.set('2026-12-27T10:00:00Z');
      await store.missing(`/gone-${MISSING_PATHS_PER_DAY}/`);
      expect(await query(`SELECT count(*)::int AS n FROM analytics_missing WHERE day = '2026-12-27'`)).toEqual([{ n: 1 }]);
    });

    it('holds the cap under concurrent submissions, including repeats', async () => {
      const store = pgAnalyticsStore(pool, clockAt('2026-12-26T10:00:00Z').now);
      const submitted = Array.from({ length: 400 }, (_, i) => `/gone-${i % 300}/`);
      await Promise.all(submitted.map((path) => store.missing(path)));
      const rows = await query('SELECT path, hits FROM analytics_missing');
      expect(rows).toHaveLength(MISSING_PATHS_PER_DAY);
      const issued = new Map<string, number>();
      for (const path of submitted) issued.set(path, (issued.get(path) ?? 0) + 1);
      for (const row of rows) {
        expect(row.hits).toBeGreaterThanOrEqual(1);
        expect(row.hits).toBeLessThanOrEqual(issued.get(row.path)!);
      }

      const admitted = rows[0]!.path as string;
      const hits = rows[0]!.hits as number;
      await Promise.all(Array.from({ length: 20 }, () => store.missing(admitted)));
      expect(await query('SELECT hits FROM analytics_missing WHERE path = $1', [admitted])).toEqual([{ hits: hits + 20 }]);
      await store.missing('/never-admitted/');
      expect(await query('SELECT count(*)::int AS n FROM analytics_missing')).toEqual([{ n: MISSING_PATHS_PER_DAY }]);
    });
  });

  describe('overall traffic', () => {
    const counters = async () => query(`SELECT to_char(day, 'YYYY-MM-DD') AS day, kind, path, locale, translation_key, views::int AS views
      FROM analytics_traffic ORDER BY day, kind, path`);

    it('upserts a batch with repeated keys and ignores an empty one', async () => {
      const store = pgAnalyticsStore(pool, clockAt('2026-12-26T10:00:00Z').now);
      await store.countTraffic([]);
      expect(await counters()).toEqual([]);
      await store.countTraffic([traffic({ views: 2 }), traffic({ path: '/en/lisbon/', locale: 'en', views: 1 }), traffic({ views: 3 })]);
      await store.countTraffic([traffic({ views: 4 }), traffic({ kind: 'missing', path: '', locale: null, translationKey: null, views: 2 })]);
      expect(await counters()).toEqual([
        { day: '2026-12-26', kind: 'missing', path: '', locale: null, translation_key: null, views: 2 },
        { day: '2026-12-26', kind: 'story', path: '/de/lissabon/', locale: 'de', translation_key: 'lisbon', views: 9 },
        { day: '2026-12-26', kind: 'story', path: '/en/lisbon/', locale: 'en', translation_key: 'lisbon', views: 1 },
      ]);
    });

    it('loses and double counts nothing under concurrent overlapping batches', async () => {
      const store = pgAnalyticsStore(pool, clockAt('2026-12-26T10:00:00Z').now);
      const keys = ['/de/a/', '/de/b/', '/de/c/', '/de/d/'];
      const writers = 24;
      await Promise.all(Array.from({ length: writers }, (_, n) => {
        // Rotated and reversed orders would deadlock row-by-row upserts; every batch also repeats a key.
        const order = [...keys.slice(n % keys.length), ...keys.slice(0, n % keys.length)];
        if (n % 2) order.reverse();
        return store.countTraffic([...order, order[0]!].map((path) => traffic({ path, kind: 'page', locale: 'de', translationKey: null, views: 1 })));
      }));
      const rows = await counters();
      expect(rows.map((row) => row.path)).toEqual(keys);
      const total = rows.reduce((sum, row) => sum + (row.views as number), 0);
      expect(total).toBe(writers * (keys.length + 1));
    });

    it('lands a batch completely or not at all', async () => {
      const store = pgAnalyticsStore(pool, clockAt('2026-12-26T10:00:00Z').now);
      await store.countTraffic([traffic({ views: 2 })]);
      await expect(store.countTraffic([
        traffic({ views: 5 }),
        traffic({ path: '/de/porto/' }),
        traffic({ kind: 'missing', path: '/de/leaked-path/', locale: null, translationKey: null }),
      ])).rejects.toThrow();
      await expect(store.countTraffic([traffic({ views: 0 })])).rejects.toThrow();
      await expect(store.countTraffic([traffic({ kind: 'blog' as TrafficCount['kind'] })])).rejects.toThrow();
      await expect(store.countTraffic([traffic({ locale: 'fr' as TrafficCount['locale'] })])).rejects.toThrow();
      expect(await counters()).toEqual([{ day: '2026-12-26', kind: 'story', path: '/de/lissabon/', locale: 'de', translation_key: 'lisbon', views: 2 }]);
    });

    it('reports periods, zero-fills days, keeps broken links out of views and dates the first count', async () => {
      const store = pgAnalyticsStore(pool, clockAt('2026-12-26T10:00:00Z').now);
      expect((await store.report('7d')).traffic).toEqual({
        current: { views: 0, storyViews: 0, missing: 0 }, previous: { views: 0, storyViews: 0, missing: 0 },
        daily: ['20', '21', '22', '23', '24', '25', '26'].map((day) => ({ day: `2026-12-${day}`, views: 0, missing: 0 })),
        stories: [], journeys: [], destinations: [], languages: [], since: null, comparable: false,
      });

      await store.countTraffic([
        traffic({ views: 3 }),
        traffic({ path: '/en/lisbon/', locale: 'en', views: 2 }),
        traffic({ day: '2026-12-25', path: '/de/porto/', translationKey: 'porto' }),
        traffic({ kind: 'journey', path: '/de/reisen/portugal/', translationKey: null, views: 4 }),
        traffic({ kind: 'destination', path: '/de/ziele/portugal/', translationKey: null, views: 5 }),
        traffic({ day: '2026-12-25', kind: 'page', path: '/en/about/', locale: 'en', translationKey: null, views: 6 }),
        traffic({ kind: 'missing', path: '', locale: null, translationKey: null, views: 7 }),
        traffic({ day: '2026-12-14', kind: 'page', path: '/de/', translationKey: null, views: 2 }),
        traffic({ day: '2026-12-10', kind: 'page', path: '/de/', translationKey: null, views: 1 }),
      ]);

      const week = (await store.report('7d')).traffic;
      expect(week.current).toEqual({ views: 21, storyViews: 6, missing: 7 });
      expect(week.previous).toEqual({ views: 2, storyViews: 0, missing: 0 });
      expect(week.daily.filter((day) => day.views || day.missing)).toEqual([
        { day: '2026-12-25', views: 7, missing: 0 }, { day: '2026-12-26', views: 14, missing: 7 },
      ]);
      expect(week.daily).toHaveLength(7);
      expect(week.stories).toEqual([
        { translationKey: 'lisbon', views: 5, languages: [{ locale: 'de', path: '/de/lissabon/', views: 3 }, { locale: 'en', path: '/en/lisbon/', views: 2 }] },
        { translationKey: 'porto', views: 1, languages: [{ locale: 'de', path: '/de/porto/', views: 1 }] },
      ]);
      expect(week.journeys).toEqual([{ name: '/de/reisen/portugal/', views: 4 }]);
      expect(week.destinations).toEqual([{ name: '/de/ziele/portugal/', views: 5 }]);
      expect(week.languages).toEqual([{ name: 'de', views: 13 }, { name: 'en', views: 8 }]);
      // The first count lies before the previous period: `since` is global, the periods are not.
      expect(week.since).toBe('2026-12-10');
      expect(week.comparable).toBe(true);

      const month = (await store.report('30d')).traffic;
      expect(month.current).toEqual({ views: 24, storyViews: 6, missing: 7 });
      expect(month.comparable).toBe(false);
      expect(month.daily).toHaveLength(30);
    });

    it('stays independent of consent-gated detail history in both directions', async () => {
      const clock = clockAt('2026-12-24T10:00:00Z');
      const store = pgAnalyticsStore(pool, clock.now);
      await record(store, {}, ['a', 'b', 'c']);
      await store.missing('/de/gone/');
      clock.set('2026-12-26T10:00:00Z');

      const before = await store.report('7d');
      expect(before.current).toEqual({ views: 3, visitors: 3 });
      expect(before.traffic).toMatchObject({ current: { views: 0, storyViews: 0, missing: 0 }, stories: [], since: null });

      await store.countTraffic([traffic({ views: 2 })]);
      await store.maintain();
      const after = await store.report('7d');
      const { traffic: counted, ...detail } = after;
      const { traffic: _unchanged, ...detailBefore } = before;
      expect(detail).toEqual(detailBefore);
      expect(counted.current).toEqual({ views: 2, storyViews: 2, missing: 0 });
      expect(counted.since).toBe('2026-12-26');

      // Detail housekeeping never rewrites the overall counters.
      expect(await counters()).toHaveLength(1);
    });
  });
});
