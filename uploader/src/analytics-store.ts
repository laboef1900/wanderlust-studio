/**
 * Postgres storage for private statistics (2026-12-26 spec). No request object, address or
 * user-agent string reaches this module: the caller hands over already-classified fields and a
 * callback that turns today's salt into an opaque 32-byte visitor hash.
 *
 * Model
 * - `analytics_views`: raw rows with a per-day visitor hash, kept for today and the 89 preceding
 *   Europe/Zurich calendar days.
 * - `analytics_daily*`: permanent hash-free rollups (totals, story/language, source, country,
 *   device). A day is rolled up iff its `analytics_daily` row exists; the report reads the rollup
 *   for such days and the raw rows for any other (today, or a past day maintenance has not
 *   reached yet), so no day is ever missing or counted twice.
 * - `analytics_salt`: one watermark row. `day` only advances and `salt` is NULL once expired.
 * - `analytics_missing`: the permanent, bounded (200 distinct paths per day) broken-link table.
 * - `analytics_traffic`: consent-independent overall traffic, one counter per Zurich day, kind and
 *   public path (broken links: one path-less counter). It holds no identifier and no per-request
 *   row, and is independent of the detail tables above: detail history is never added to it.
 *
 * Rollover vs writes: a view inserts only while it holds `FOR SHARE` on the live salt row, and
 * `maintain()` retires that row with an UPDATE (row lock conflicts with FOR SHARE). So expiry
 * waits for in-flight writes, and every later write for the expired day finds no live salt and is
 * dropped. Past days' raw rows are therefore immutable before they are aggregated and pruned.
 */
import { randomBytes } from 'node:crypto';
import type { DbClient, DbPool } from './db.js';
import { zurichDay } from './analytics-maintenance.js';
import { RAW_RETENTION_DAYS } from './retention-periods.js';
import type { AnalyticsStore, Device, Source, Statistics, StatisticsRange, TrafficCount } from './analytics.js';

/** Distinct broken-link paths admitted per Zurich day; repeats of admitted paths always count. */
export const MISSING_PATHS_PER_DAY = 200;
export const TOP_STORIES = 10;
export const TOP_COUNTRIES = 10;
export const TOP_BROKEN_PATHS = 20;
/** Journeys and destinations listed in the overall traffic report. */
export const TOP_TRAFFIC_LISTINGS = 20;

// A view lands only while it can lock the live salt row for its own day: the row's day/salt are
// re-checked after any wait (READ COMMITTED row-lock recheck), so a concurrent expiry yields 0 rows.
const INSERT_VIEW = `INSERT INTO analytics_views
    (day, path, translation_key, locale, referrer, utm_source, utm_medium, utm_campaign, source, country, device, browser, os, visitor)
  SELECT $1::date, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8::text, $9::text, $10::text, $11::text, $12::text, $13::text, $14::bytea
  FROM (SELECT 1 FROM analytics_salt WHERE singleton AND day = $1::date AND salt = $15::bytea FOR SHARE) AS live`;
const SELECT_SALT = 'SELECT salt FROM analytics_salt WHERE singleton AND day = $1::date AND salt IS NOT NULL';
// Creates the day's salt, or advances the watermark from an earlier day (which retires that
// day's salt). Same-day with a salt, or a later watermark: no row, so the caller reads/drops.
const CREATE_SALT = `INSERT INTO analytics_salt AS s (singleton, day, salt) VALUES (true, $1::date, $2::bytea)
  ON CONFLICT (singleton) DO UPDATE SET day = EXCLUDED.day, salt = EXCLUDED.salt
    WHERE s.day < EXCLUDED.day OR (s.day = EXCLUDED.day AND s.salt IS NULL)
  RETURNING salt`;
// Expiry advances the watermark with no salt even when the day had no views. Idempotent.
const EXPIRE_SALT = `INSERT INTO analytics_salt AS s (singleton, day, salt) VALUES (true, $1::date, NULL)
  ON CONFLICT (singleton) DO UPDATE SET day = EXCLUDED.day, salt = NULL WHERE s.day < EXCLUDED.day`;

// Every closed day that has raw rows and no rollup yet, in one statement (one snapshot, one
// transaction): catch-up after downtime and retries recompute exactly the missing days.
const ROLL_UP = `WITH pending AS MATERIALIZED (
    SELECT DISTINCT v.day FROM analytics_views v
    WHERE v.day < $1::date AND NOT EXISTS (SELECT 1 FROM analytics_daily d WHERE d.day = v.day)
  ), closed AS MATERIALIZED (
    SELECT v.day, v.translation_key, v.locale, v.path, v.source, v.country, v.device, v.visitor
    FROM analytics_views v JOIN pending p ON p.day = v.day
  ), daily AS (
    INSERT INTO analytics_daily (day, views, visitors)
    SELECT day, count(*), count(DISTINCT visitor) FROM closed GROUP BY day
    ON CONFLICT (day) DO NOTHING RETURNING day
  ), stories AS (
    INSERT INTO analytics_daily_stories (day, translation_key, locale, path, views)
    SELECT day, translation_key, locale, path, count(*) FROM closed WHERE translation_key IS NOT NULL
    GROUP BY day, translation_key, locale, path
    ON CONFLICT DO NOTHING RETURNING day
  ), dimensions AS (
    INSERT INTO analytics_daily_dimensions (day, dimension, name, views)
    SELECT day, 'source', source, count(*) FROM closed GROUP BY day, source
    UNION ALL SELECT day, 'country', country, count(*) FROM closed GROUP BY day, country
    UNION ALL SELECT day, 'device', device, count(*) FROM closed GROUP BY day, device
    ON CONFLICT DO NOTHING RETURNING day
  )
  SELECT count(*) AS days FROM daily`;
// Never prunes a day that has no rollup.
const PRUNE = `DELETE FROM analytics_views v WHERE v.day <= $1::date - ${RAW_RETENTION_DAYS}
  AND EXISTS (SELECT 1 FROM analytics_daily d WHERE d.day = v.day)`;

const BUMP_MISSING = `WITH bumped AS (
    UPDATE analytics_missing SET hits = hits + 1, last_seen = GREATEST(last_seen, $3::timestamptz)
    WHERE day = $1::date AND path = $2::text RETURNING 1
  )
  SELECT (SELECT count(*) FROM bumped) AS bumped, (SELECT count(*) FROM analytics_missing WHERE day = $1::date) AS paths`;
// Runs under the per-day advisory lock, so the distinct-path count cannot move between the
// check and the insert. Repeats of an admitted path pass even at the cap.
const ADMIT_MISSING = `INSERT INTO analytics_missing AS m (day, path, hits, last_seen)
  SELECT $1::date, $2::text, 1, $3::timestamptz
  WHERE EXISTS (SELECT 1 FROM analytics_missing WHERE day = $1::date AND path = $2::text)
    OR (SELECT count(*) FROM analytics_missing WHERE day = $1::date) < $4::int
  ON CONFLICT (day, path) DO UPDATE SET hits = m.hits + 1, last_seen = GREATEST(m.last_seen, EXCLUDED.last_seen)`;

// The SQL does the calendar arithmetic so month lengths and leap days clamp the way Postgres
// does, and the previous period always abuts the current one.
const BOUNDS = `SELECT to_char(b.start::timestamp, 'YYYY-MM-DD') AS start,
    to_char((CASE $2::text WHEN '7d' THEN b.start - 7 WHEN '30d' THEN b.start - 30
      ELSE (b.start - interval '12 months')::date END)::timestamp, 'YYYY-MM-DD') AS previous_start
  FROM (SELECT CASE $2::text WHEN '7d' THEN $1::date - 6 WHEN '30d' THEN $1::date - 29
      ELSE ($1::date - interval '12 months')::date + 1 END AS start) b`;
const DAILY = `SELECT to_char(g.day::timestamp, 'YYYY-MM-DD') AS day,
    COALESCE(a.views, r.views, 0)::int AS views, COALESCE(a.visitors, r.visitors, 0)::int AS visitors
  FROM (SELECT $1::date + n AS day FROM generate_series(0, $2::date - $1::date) AS n) g
  LEFT JOIN analytics_daily a ON a.day = g.day
  LEFT JOIN (
    SELECT v.day, count(*) AS views, count(DISTINCT v.visitor) AS visitors FROM analytics_views v
    WHERE v.day BETWEEN $1::date AND $2::date AND NOT EXISTS (SELECT 1 FROM analytics_daily d WHERE d.day = v.day)
    GROUP BY v.day
  ) r ON r.day = g.day
  ORDER BY g.day`;
const STORIES = `WITH merged AS (
    SELECT translation_key, locale, path, views FROM analytics_daily_stories WHERE day BETWEEN $1::date AND $2::date
    UNION ALL
    SELECT v.translation_key, v.locale, v.path, 1 FROM analytics_views v
    WHERE v.day BETWEEN $1::date AND $2::date AND v.translation_key IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM analytics_daily d WHERE d.day = v.day)
  ), by_path AS (
    SELECT translation_key, locale, path, sum(views) AS views FROM merged GROUP BY translation_key, locale, path
  ), by_locale AS (
    SELECT p.translation_key, p.locale, sum(p.views) AS views,
      (array_agg(p.path ORDER BY p.views DESC, p.path))[1] AS path
    FROM by_path p GROUP BY p.translation_key, p.locale
  ), top AS (
    SELECT translation_key, sum(views) AS views FROM by_locale GROUP BY translation_key
    ORDER BY sum(views) DESC, translation_key LIMIT $3::int
  )
  SELECT l.translation_key, l.locale, l.path, l.views::bigint AS views, t.views::bigint AS total
  FROM by_locale l JOIN top t USING (translation_key)
  ORDER BY t.views DESC, l.translation_key, l.views DESC, l.locale`;
const DIMENSIONS = `WITH live AS (
    SELECT v.source, v.country, v.device FROM analytics_views v
    WHERE v.day BETWEEN $1::date AND $2::date AND NOT EXISTS (SELECT 1 FROM analytics_daily d WHERE d.day = v.day)
  ), merged AS (
    SELECT dimension, name, views FROM analytics_daily_dimensions WHERE day BETWEEN $1::date AND $2::date
    UNION ALL SELECT 'source', source, 1 FROM live
    UNION ALL SELECT 'country', country, 1 FROM live
    UNION ALL SELECT 'device', device, 1 FROM live
  )
  SELECT dimension, name, sum(views)::bigint AS views FROM merged GROUP BY dimension, name
  ORDER BY dimension, sum(views) DESC, name`;
const BROKEN = `SELECT path, sum(hits)::bigint AS hits, max(last_seen) AS last_seen FROM analytics_missing
  WHERE day BETWEEN $1::date AND $2::date GROUP BY path ORDER BY sum(hits) DESC, max(last_seen) DESC, path LIMIT $3::int`;

// One statement, so a batch lands completely or not at all. Duplicate keys in a batch are summed
// first (ON CONFLICT cannot touch a row twice) and rows are locked in key order, so concurrent
// batches queue instead of deadlocking.
const COUNT_TRAFFIC = `INSERT INTO analytics_traffic AS t (day, kind, path, locale, translation_key, views)
  SELECT b.day, b.kind, b.path, (array_agg(b.locale))[1], (array_agg(b.translation_key))[1], sum(b.views)::bigint
  FROM unnest($1::date[], $2::text[], $3::text[], $4::text[], $5::text[], $6::bigint[])
    AS b(day, kind, path, locale, translation_key, views)
  GROUP BY b.day, b.kind, b.path ORDER BY b.day, b.kind, b.path
  ON CONFLICT (day, kind, path) DO UPDATE
    SET views = t.views + EXCLUDED.views, locale = EXCLUDED.locale, translation_key = EXCLUDED.translation_key`;
const TRAFFIC_DAILY = `SELECT to_char(g.day::timestamp, 'YYYY-MM-DD') AS day,
    COALESCE(sum(t.views) FILTER (WHERE t.kind <> 'missing'), 0)::bigint AS views,
    COALESCE(sum(t.views) FILTER (WHERE t.kind = 'story'), 0)::bigint AS story_views,
    COALESCE(sum(t.views) FILTER (WHERE t.kind = 'missing'), 0)::bigint AS missing
  FROM (SELECT $1::date + n AS day FROM generate_series(0, $2::date - $1::date) AS n) g
  LEFT JOIN analytics_traffic t ON t.day = g.day
  GROUP BY g.day ORDER BY g.day`;
const TRAFFIC_STORIES = `WITH by_path AS (
    SELECT translation_key, locale, path, sum(views) AS views FROM analytics_traffic
    WHERE kind = 'story' AND translation_key IS NOT NULL AND locale IS NOT NULL AND day BETWEEN $1::date AND $2::date
    GROUP BY translation_key, locale, path
  ), by_locale AS (
    SELECT p.translation_key, p.locale, sum(p.views) AS views,
      (array_agg(p.path ORDER BY p.views DESC, p.path))[1] AS path
    FROM by_path p GROUP BY p.translation_key, p.locale
  ), top AS (
    SELECT translation_key, sum(views) AS views FROM by_locale GROUP BY translation_key
    ORDER BY sum(views) DESC, translation_key LIMIT $3::int
  )
  SELECT l.translation_key, l.locale, l.path, l.views::bigint AS views, t.views::bigint AS total
  FROM by_locale l JOIN top t USING (translation_key)
  ORDER BY t.views DESC, l.translation_key, l.views DESC, l.locale`;
const TRAFFIC_LISTING = `SELECT path AS name, sum(views)::bigint AS views FROM analytics_traffic
  WHERE kind = $3::text AND day BETWEEN $1::date AND $2::date
  GROUP BY path ORDER BY sum(views) DESC, path LIMIT $4::int`;
const TRAFFIC_LANGUAGES = `SELECT locale AS name, sum(views)::bigint AS views FROM analytics_traffic
  WHERE kind <> 'missing' AND locale IS NOT NULL AND day BETWEEN $1::date AND $2::date
  GROUP BY locale ORDER BY sum(views) DESC, locale`;
const TRAFFIC_SINCE = `SELECT to_char(min(day)::timestamp, 'YYYY-MM-DD') AS since FROM analytics_traffic`;

export function pgAnalyticsStore(pool: DbPool, now: () => Date = () => new Date()): AnalyticsStore {
  let cached: { day: string; salt: Buffer } | null = null;
  let loading: { day: string; promise: Promise<Buffer | null> } | null = null;

  async function transaction<T>(work: (client: DbClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const value = await work(client);
      await client.query('COMMIT');
      return value;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { client.release(); }
  }

  async function loadSalt(day: string): Promise<Buffer | null> {
    // Plain read first: restarts on the same day reuse the persisted salt without taking locks.
    const existing = await pool.query<{ salt: Buffer }>(SELECT_SALT, [day]);
    if (existing.rows[0]) return existing.rows[0].salt;
    const created = await pool.query<{ salt: Buffer }>(CREATE_SALT, [day, randomBytes(32)]);
    if (created.rows[0]) return created.rows[0].salt;
    // Lost a same-day creation race (read the winner's salt), or the day is already expired.
    return (await pool.query<{ salt: Buffer }>(SELECT_SALT, [day])).rows[0]?.salt ?? null;
  }

  /** One load per day at a time; a failed or expired load is never cached. */
  function liveSalt(day: string): Promise<Buffer | null> {
    if (cached?.day === day) return Promise.resolve(cached.salt);
    if (loading?.day === day) return loading.promise;
    const promise: Promise<Buffer | null> = loadSalt(day)
      .then((salt) => {
        // A late load from just before midnight must not restore yesterday's key.
        if (salt && loading?.promise === promise) cached = { day, salt };
        return salt;
      })
      .finally(() => { if (loading?.promise === promise) loading = null; });
    loading = { day, promise };
    return promise;
  }

  return {
    async view(event, visitor) {
      let day = zurichDay(now());
      for (;;) {
        const salt = await liveSalt(day);
        if (salt) {
          const inserted = await pool.query(INSERT_VIEW, [
            day, event.path, event.translationKey, event.locale, event.referrer, event.utmSource, event.utmMedium, event.utmCampaign,
            event.source, event.country, event.device, event.browser, event.os, visitor(salt), salt,
          ]);
          if (inserted.rowCount === 1) return;
          if (cached?.salt === salt) cached = null;
        }
        // Only a midnight crossed during this write can justify another attempt.
        const today = zurichDay(now());
        if (today <= day) return;
        day = today;
      }
    },

    async missing(path) {
      const at = now();
      const day = zurichDay(at);
      // Known paths (the common case) and a full day are settled without a transaction or lock.
      const fast = await pool.query<{ bumped: string; paths: string }>(BUMP_MISSING, [day, path, at]);
      const row = fast.rows[0];
      if (!row || Number(row.bumped) > 0 || Number(row.paths) >= MISSING_PATHS_PER_DAY) return;
      await transaction(async (client) => {
        // Serializes only unseen paths of one day (at most the cap per day). The key includes the
        // schema so isolated test schemas never queue behind each other.
        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':analytics:missing:' || $1::text, 0))`, [day]);
        await client.query(ADMIT_MISSING, [day, path, at, MISSING_PATHS_PER_DAY]);
      });
    },

    async countTraffic(batch: TrafficCount[]) {
      if (batch.length === 0) return;
      await pool.query(COUNT_TRAFFIC, [
        batch.map((row) => row.day), batch.map((row) => row.kind), batch.map((row) => row.path),
        batch.map((row) => row.locale), batch.map((row) => row.translationKey), batch.map((row) => row.views),
      ]);
    },

    async maintain() {
      const today = zurichDay(now());
      // Retire the salt first, on its own: expiry waits for in-flight writes and then no write
      // for a closed day can succeed, so the raw rows rolled up below are final. A retry (or the
      // next day's run) repeats it harmlessly, and it runs even when nothing was viewed.
      if (cached && cached.day < today) cached = null;
      if (loading && loading.day < today) loading = null;
      await pool.query(EXPIRE_SALT, [today]);
      await transaction(async (client) => {
        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':analytics:maintain', 0))`);
        await client.query(ROLL_UP, [today]);
        await client.query(PRUNE, [today]);
      });
    },

    async report(range: StatisticsRange): Promise<Statistics> {
      const today = zurichDay(now());
      const client = await pool.connect();
      try {
        // One snapshot for the whole report; read-only, so it takes no locks and blocks no writer.
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const bounds = (await client.query<{ start: string; previous_start: string }>(BOUNDS, [today, range])).rows[0]!;
        const days = (await client.query<{ day: string; views: number; visitors: number }>(DAILY, [bounds.previous_start, today])).rows;
        const stories = (await client.query<{ translation_key: string; locale: 'de' | 'en'; path: string; views: string; total: string }>(
          STORIES, [bounds.start, today, TOP_STORIES])).rows;
        const dimensions = (await client.query<{ dimension: string; name: string; views: string }>(DIMENSIONS, [bounds.start, today])).rows;
        const broken = (await client.query<{ path: string; hits: string; last_seen: Date }>(BROKEN, [bounds.start, today, TOP_BROKEN_PATHS])).rows;
        const trafficDays = (await client.query<{ day: string; views: string; story_views: string; missing: string }>(TRAFFIC_DAILY, [bounds.previous_start, today])).rows;
        const trafficStories = (await client.query<{ translation_key: string; locale: 'de' | 'en'; path: string; views: string; total: string }>(
          TRAFFIC_STORIES, [bounds.start, today, TOP_STORIES])).rows;
        const listing = async (kind: 'journey' | 'destination') => (await client.query<{ name: string; views: string }>(
          TRAFFIC_LISTING, [bounds.start, today, kind, TOP_TRAFFIC_LISTINGS])).rows.map((row) => ({ name: row.name, views: Number(row.views) }));
        const journeys = await listing('journey');
        const destinations = await listing('destination');
        const languages = (await client.query<{ name: string; views: string }>(TRAFFIC_LANGUAGES, [bounds.start, today])).rows
          .map((row) => ({ name: row.name, views: Number(row.views) }));
        const since = (await client.query<{ since: string | null }>(TRAFFIC_SINCE)).rows[0]!.since;
        await client.query('COMMIT');

        const current = { views: 0, visitors: 0 };
        const previous = { views: 0, visitors: 0 };
        const daily: Statistics['daily'] = [];
        for (const day of days) {
          // ISO dates order lexically; the previous period ends the day before `start`.
          const totals = day.day < bounds.start ? previous : current;
          totals.views += day.views;
          totals.visitors += day.visitors;
          if (day.day >= bounds.start) daily.push(day);
        }

        const trafficCurrent = { views: 0, storyViews: 0, missing: 0 };
        const trafficPrevious = { views: 0, storyViews: 0, missing: 0 };
        const trafficDaily: Statistics['traffic']['daily'] = [];
        for (const day of trafficDays) {
          const totals = day.day < bounds.start ? trafficPrevious : trafficCurrent;
          totals.views += Number(day.views);
          totals.storyViews += Number(day.story_views);
          totals.missing += Number(day.missing);
          if (day.day >= bounds.start) trafficDaily.push({ day: day.day, views: Number(day.views), missing: Number(day.missing) });
        }
        const trafficGrouped = new Map<string, Statistics['traffic']['stories'][number]>();
        for (const row of trafficStories) {
          let story = trafficGrouped.get(row.translation_key);
          if (!story) trafficGrouped.set(row.translation_key, story = { translationKey: row.translation_key, views: Number(row.total), languages: [] });
          story.languages.push({ locale: row.locale, path: row.path, views: Number(row.views) });
        }

        const grouped = new Map<string, Statistics['stories'][number]>();
        for (const row of stories) {
          let story = grouped.get(row.translation_key);
          if (!story) grouped.set(row.translation_key, story = { translationKey: row.translation_key, views: Number(row.total), languages: [] });
          story.languages.push({ locale: row.locale, path: row.path, views: Number(row.views) });
        }
        const sources: Statistics['sources'] = [];
        const countries: Statistics['countries'] = [];
        const devices: Statistics['devices'] = [];
        for (const row of dimensions) {
          const views = Number(row.views);
          if (row.dimension === 'source') sources.push({ name: row.name as Source, views });
          else if (row.dimension === 'country' && countries.length < TOP_COUNTRIES) countries.push({ name: row.name, views });
          else if (row.dimension === 'device') devices.push({ name: row.name as Device, views });
        }
        return {
          current, previous, daily, stories: [...grouped.values()], sources, countries, devices,
          broken: broken.map((row) => ({ path: row.path, count: Number(row.hits), lastSeen: row.last_seen.toISOString() })),
          traffic: {
            current: trafficCurrent, previous: trafficPrevious, daily: trafficDaily, stories: [...trafficGrouped.values()],
            journeys, destinations, languages, since,
            comparable: since !== null && since <= bounds.previous_start,
          },
        };
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally { client.release(); }
    },
  };
}
