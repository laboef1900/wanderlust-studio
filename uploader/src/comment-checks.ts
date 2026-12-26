import { randomUUID } from 'node:crypto';
import { checkComment, CommentCheckError, type CommentSample, type CommentVerdict } from './comment-ai.js';
import type { DbPool } from './db.js';
import type { SecretsStore } from './secrets.js';
import type { SettingsStore } from './settings.js';

type SampleResult = CommentVerdict | 'limit' | 'failed';

export interface CommentChecks {
  wake(): void;
  recheck(id: string): Promise<boolean>;
  test(): Promise<SampleResult>;
}

interface Dependencies {
  pool: DbPool;
  settings: Pick<SettingsStore, 'get'>;
  secrets: SecretsStore;
  signal: AbortSignal;
  isWritable: () => boolean;
  check?: typeof checkComment;
}

interface Claim {
  id: string;
  check_id: string;
  check_attempts: number;
  body: string;
  locale: CommentSample['language'];
  title: string | null;
}

// The same eligibility predicate protects claims, explicit retries and results.
// A human can return a row to pending, but never to this queue.
const ELIGIBLE = `status = 'pending' AND NOT is_author AND (decision_source IS NULL OR decision_source = 'ai')`;

async function claim(pool: DbPool): Promise<Claim | undefined> {
  const { rows } = await pool.query<Claim>(
    `WITH next AS (
       SELECT id FROM comments WHERE check_due <= now() AND ${ELIGIBLE}
         AND check_attempts < 3 AND check_id IS NULL
       ORDER BY check_due, id LIMIT 1 FOR UPDATE SKIP LOCKED
     )
     UPDATE comments c SET check_id = $1, check_attempts = check_attempts + 1, check_due = NULL
     FROM next WHERE c.id = next.id
     RETURNING c.id, c.check_id, c.check_attempts, c.body, c.locale,
       (SELECT p.published_snapshot->>'title' FROM posts p CROSS JOIN site_language l
        WHERE l.id AND p.translation_key = c.translation_key AND p.locale = c.locale
          AND p.locale = ANY(l.enabled_locales) AND p.status = 'published'
          AND EXISTS (SELECT 1 FROM posts primary_post WHERE primary_post.translation_key = p.translation_key
            AND primary_post.locale = l.primary_locale AND primary_post.status = 'published'
            AND primary_post.published_snapshot IS NOT NULL)) AS title`, [randomUUID()],
  );
  return rows[0];
}

/** Reserve BEFORE network I/O. Failed or interrupted calls may still be billable. */
async function reserve(pool: DbPool, limit: number): Promise<boolean> {
  const result = await pool.query(
    `INSERT INTO comment_check_usage (utc_day, used) VALUES ((now() AT TIME ZONE 'UTC')::date, 1)
     ON CONFLICT (utc_day) DO UPDATE SET used = comment_check_usage.used + 1
     WHERE comment_check_usage.used < $1`, [limit],
  );
  return result.rowCount === 1;
}

/** The worker cannot publish, edit reader fields, delete rows or create replies. */
async function finish(pool: DbPool, job: Claim, result: CommentVerdict | null, retry: boolean): Promise<void> {
  const spam = result?.verdict === 'spam' && result.confidence >= 0.9;
  const delay = retry && job.check_attempts < 3 ? (job.check_attempts === 1 ? 30 : 120) : null;
  await pool.query(
    `UPDATE comments SET check_id = NULL, check_due = now() + $3 * interval '1 second',
       decision_source = CASE WHEN $4::text IS NOT NULL THEN 'ai' END,
       ai_verdict = $4, ai_confidence = $5, decision_reason = $6,
       status = CASE WHEN $7 THEN 'spam' ELSE 'pending' END,
       spam_at = CASE WHEN $7 THEN now() END
     WHERE id = $1 AND check_id = $2 AND ${ELIGIBLE}`,
    [job.id, job.check_id, delay, result?.verdict, result?.confidence, result?.reason, spam],
  );
}

/** One consumer under the app's exclusive storage ownership. No DB lease or
 * transaction is held over inference. Only durable due times drive retries. */
export function createCommentChecks({ pool, settings, secrets, signal, isWritable, check = checkComment }: Dependencies) {
  const stop = new AbortController();
  const shutdown = AbortSignal.any([signal, stop.signal]);
  const active = () => !shutdown.aborted && isWritable();
  let running: Promise<void> | undefined;
  let requested = false;
  let recover = true;
  let timer: NodeJS.Timeout | undefined;

  function schedule(ms: number) {
    if (active()) timer = setTimeout(wake, Math.max(1, Math.ceil(ms))).unref();
  }

  async function processJob(job: Claim) {
    let result: CommentVerdict | null = null;
    let retry = false;
    const config = settings.get();
    if (job.title && config.commentCheckEnabled && await reserve(pool, config.commentCheckDailyLimit)) {
      if (!active()) return;
      const current = settings.get();
      if (current.commentCheckEnabled && current.commentCheckProviderId === config.commentCheckProviderId) {
        try {
          result = await check(current, secrets, { text: job.body, title: job.title, language: job.locale }, shutdown);
        } catch (error) {
          retry = !(error instanceof CommentCheckError && error.permanent);
        }
      }
    }
    if (active()) await finish(pool, job, result, retry);
  }

  async function drain() {
    if (recover) {
      // At boot or after losing the DB mid-attempt, the previous claim has
      // already consumed an attempt. A third interrupted call is terminal.
      await pool.query(`UPDATE comments SET check_id = NULL,
          check_due = CASE WHEN check_attempts < 3 THEN now() END
        WHERE check_id IS NOT NULL AND ${ELIGIBLE}`);
      recover = false;
    }
    while (active()) {
      requested = false;
      if (!settings.get().commentCheckEnabled) {
        await pool.query(`UPDATE comments SET check_due = NULL WHERE check_due IS NOT NULL`);
        return;
      }
      const job = await claim(pool);
      if (!active()) return;
      if (!job) {
        const { rows } = await pool.query<{ delay: number | null }>(
          `SELECT extract(epoch FROM (min(check_due) - now()))::float8 * 1000 AS delay
           FROM comments WHERE check_due IS NOT NULL AND ${ELIGIBLE}`,
        );
        if (rows[0]!.delay !== null) schedule(rows[0]!.delay);
        return;
      }
      await processJob(job);
    }
  }

  function wake() {
    if (!active()) return;
    if (running) { requested = true; return; }
    clearTimeout(timer);
    running = drain().catch(() => {
      recover = true;
      console.error('Comment check queue unavailable.');
      schedule(30_000);
    }).finally(() => {
      running = undefined;
      if (requested) wake();
    });
  }

  async function recheck(id: string): Promise<boolean> {
    if (!active() || !settings.get().commentCheckEnabled) return false;
    const result = await pool.query(
      `UPDATE comments SET check_due = now(), check_attempts = 0,
         decision_source = NULL, decision_reason = NULL, ai_verdict = NULL, ai_confidence = NULL
       WHERE id = $1 AND ${ELIGIBLE} AND check_id IS NULL AND check_due IS NULL`, [id],
    );
    if (result.rowCount === 1) wake();
    return result.rowCount === 1;
  }

  async function test(): Promise<SampleResult> {
    const config = settings.get();
    if (!active() || !config.commentCheckProviderId || !config.commentCheckModel) return 'failed';
    if (!await reserve(pool, config.commentCheckDailyLimit)) return 'limit';
    const current = settings.get();
    if (!active() || current.commentCheckProviderId !== config.commentCheckProviderId) return 'failed';
    try {
      return await check(current, secrets, {
        text: 'Thanks for the route! Is the pass open in May?', title: 'Walking in the Alps', language: 'en',
      }, shutdown);
    } catch { return 'failed'; }
  }

  return {
    wake, recheck, test,
    async idle() { while (running) await running; },
    async quiesce() {
      stop.abort();
      clearTimeout(timer);
      await running;
    },
  };
}
