import { randomUUID } from 'node:crypto';
import type { DbPool } from './db.js';
import type { Locale, PostStore } from './posts.js';
import { cleanBody, cleanName, CommentError, setManualCommentStatus, type CommentStatus } from './comments.js';
import { publishedLocalesFor } from './published-locales.js';
import { DEFAULT_LANGUAGE, type LanguageStore } from './language.js';

/**
 * Admin-side comment moderation (spec 2026-09-14-comments-design.md, phase 3,
 * SPEC-ADM-001; reader-spam decisions in 2026-12-26-comment-spam.md). Deliberately
 * a SEPARATE type from the public `PublicComment`: the admin shape carries the
 * email, `isAuthor` and the moderation facts, and must never be handed to
 * anything that renders public output.
 *
 * Author replies are FLAT siblings: they copy the parent's translation_key,
 * default to the current primary locale, and carry no parent pointer (threading
 * is out of scope). They are inserted `approved` with `is_author = true` — they never
 * pass through the pending queue, are never spam, and nothing replies to spam.
 * A status write here is always a MANUAL decision: it is final, so a late
 * automatic result cannot undo it (`setManualCommentStatus` owns that SQL).
 * @ai-warning Every route using this store must be `requireAdmin`; `name`,
 * `email`, `body` and `decisionReason` (a provider's words) are untrusted text —
 * paint them with textContent, never as HTML or links.
 */
export type DecisionSource = 'rule' | 'ai' | 'manual';
export type AiVerdict = 'ok' | 'spam' | 'unsure';

/** What the Comments page may show about how a status came to be. */
export interface ModerationFacts {
  decisionSource: DecisionSource | null;
  /** Plain text. Rule and AI reasons only; a manual decision has none. */
  decisionReason: string | null;
  aiVerdict: AiVerdict | null;
  /** Finite 0–1, only alongside `aiVerdict`. */
  aiConfidence: number | null;
  /** When it entered Spam; null for any other status, or for old spam of unknown entry time. */
  spamAt: Date | null;
  /** A check is waiting or running. The worker's own claim state is never exposed. */
  checkQueued: boolean;
}

export interface AdminComment extends ModerationFacts {
  id: string;
  translationKey: string;
  locale: Locale;
  name: string;
  email: string | null;
  body: string;
  status: CommentStatus;
  isAuthor: boolean;
  createdAt: Date;
}

/** A hand-built row: every moderation fact defaults to "no decision yet". */
export type AdminCommentSeed = Omit<AdminComment, keyof ModerationFacts> & Partial<ModerationFacts>;

const NO_FACTS: ModerationFacts = {
  decisionSource: null, decisionReason: null, aiVerdict: null, aiConfidence: null, spamAt: null, checkQueued: false,
};
const fromSeed = (c: AdminCommentSeed): AdminComment => ({ ...NO_FACTS, ...c });

/** Housekeeping deletes spam this long after it entered Spam; the page discloses the date. */
export const SPAM_RETENTION_HOURS = 720;

export function spamExpiry(c: Pick<AdminComment, 'status' | 'spamAt'>): Date | null {
  return c.status === 'spam' && c.spamAt ? new Date(c.spamAt.getTime() + SPAM_RETENTION_HOURS * 3_600_000) : null;
}

/**
 * A reader's pending comment nobody has settled and no check is already working on. Only an
 * undecided or AI-judged one can be asked again: a rule or a moderator has decided it, and
 * the worker leaves those alone.
 */
export function isRecheckEligible(c: Pick<AdminComment, 'status' | 'isAuthor' | 'decisionSource' | 'checkQueued'>): boolean {
  return c.status === 'pending' && !c.isAuthor && !c.checkQueued
    && (c.decisionSource === null || c.decisionSource === 'ai');
}

/** Admin-only visibility metadata; retain every moderation row, including hidden locales. */
export async function withPublicLocaleMetadata<T extends Pick<AdminComment, 'translationKey' | 'locale'>>(
  rows: T[],
  posts: Pick<PostStore, 'getPublishedLocales'> & Partial<Pick<PostStore, 'getPublishedLocalesBatch'>>,
): Promise<(T & { publicLocale: boolean })[]> {
  const locales = await publishedLocalesFor(posts, rows.map((row) => row.translationKey));
  return rows.map((row) => ({ ...row, publicLocale: (locales.get(row.translationKey) ?? []).includes(row.locale) }));
}
export interface CommentAdminStore {
  list(status: CommentStatus, offset?: number): Promise<{ comments: AdminComment[]; hasMore: boolean }>;
  /**
   * A manual, final decision. false when the id is unknown; throws CommentError
   * when an author reply is sent to Spam.
   */
  setStatus(id: string, status: CommentStatus): Promise<boolean>;
  remove(id: string): Promise<boolean>;
  /**
   * Deletes only the selected rows that still have `status` and are not author
   * replies, so a row someone else restored or decided meanwhile survives.
   * Returns how many went; throws CommentError for an unbounded or malformed selection.
   */
  removeMany(ids: readonly string[], status: CommentStatus): Promise<number>;
  /** null when the parent is unknown; throws CommentError when the parent is spam. */
  replyAsAuthor(parentId: string, authorName: string, body: unknown): Promise<AdminComment | null>;
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MODERATION_PAGE_SIZE = 50;
/** One bulk delete covers at most one page. */
export const MODERATION_BULK_LIMIT = MODERATION_PAGE_SIZE;

export const AUTHOR_SPAM_MESSAGE = 'author replies cannot be marked as spam';
export const SPAM_REPLY_MESSAGE = 'spam comments cannot be replied to';

export function isModerationOffset(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value)
    && value >= 0 && value <= Number.MAX_SAFE_INTEGER - MODERATION_PAGE_SIZE;
}

function assertOffset(offset: number): void {
  if (!isModerationOffset(offset)) throw new CommentError('invalid pagination');
}

/** The statuses the Comments page lists and a moderator may set. */
export function isModerationStatus(v: unknown): v is CommentStatus {
  return v === 'pending' || v === 'approved' || v === 'spam';
}

/** Unique lowercase ids, or a CommentError for an empty, oversized or malformed selection. */
export function normalizeSelection(ids: readonly unknown[]): string[] {
  const unique = new Set<string>();
  for (const id of ids) {
    if (typeof id !== 'string' || !UUID_RE.test(id)) throw new CommentError('invalid comment id');
    unique.add(id.toLowerCase());
  }
  if (unique.size === 0 || unique.size > MODERATION_BULK_LIMIT) throw new CommentError('invalid selection');
  return [...unique];
}

export { CommentError };

export function memoryCommentAdminStore(seed: AdminCommentSeed[] = [], language?: Pick<LanguageStore, 'get'>): CommentAdminStore & { all(): AdminComment[]; add(c: AdminCommentSeed): void } {
  const rows: AdminComment[] = seed.map(fromSeed);
  return {
    async list(status, offset = 0) {
      assertOffset(offset);
      const page = rows.filter((r) => r.status === status)
        .sort((a, b) => {
          const time = a.createdAt.getTime() - b.createdAt.getTime();
          const aId = a.id.toLowerCase();
          const bId = b.id.toLowerCase();
          return time || (aId < bId ? -1 : aId > bId ? 1 : 0);
        })
        .slice(offset, offset + MODERATION_PAGE_SIZE + 1);
      return {
        comments: page.slice(0, MODERATION_PAGE_SIZE).map((r) => ({ ...r })),
        hasMore: page.length > MODERATION_PAGE_SIZE,
      };
    },
    async setStatus(id, status) {
      if (!isModerationStatus(status)) return false;
      const r = rows.find((x) => x.id === id);
      if (!r) return false;
      if (r.isAuthor && status === 'spam') throw new CommentError(AUTHOR_SPAM_MESSAGE);
      // The same write as setManualCommentStatus: final, and nothing automatic survives it.
      Object.assign(r, {
        status, decisionSource: 'manual', decisionReason: null, aiVerdict: null, aiConfidence: null,
        checkQueued: false, spamAt: status === 'spam' ? r.spamAt ?? new Date() : null,
      } satisfies Partial<AdminComment>);
      return true;
    },
    async remove(id) {
      const i = rows.findIndex((x) => x.id === id);
      if (i < 0) return false;
      rows.splice(i, 1);
      return true;
    },
    async removeMany(ids, status) {
      const selected = new Set(normalizeSelection(ids));
      let removed = 0;
      for (let i = rows.length - 1; i >= 0; i--) {
        const r = rows[i]!;
        if (selected.has(r.id.toLowerCase()) && r.status === status && !r.isAuthor) { rows.splice(i, 1); removed++; }
      }
      return removed;
    },
    async replyAsAuthor(parentId, authorName, rawBody) {
      const body = cleanBody(rawBody);
      const name = cleanName(authorName);
      const p = rows.find((x) => x.id === parentId);
      if (!p) return null;
      if (p.status === 'spam') throw new CommentError(SPAM_REPLY_MESSAGE);
      const reply: AdminComment = {
        ...NO_FACTS,
        id: randomUUID(), translationKey: p.translationKey,
        locale: (language ? await language.get() : DEFAULT_LANGUAGE).primary, name, email: null,
        body, status: 'approved', isAuthor: true, createdAt: new Date(),
      };
      rows.push(reply);
      return { ...reply };
    },
    all() { return rows.map((r) => ({ ...r })); },
    add(c) { rows.push(fromSeed(c)); },
  };
}

interface Row {
  id: string; translation_key: string; locale: Locale; name: string; email: string | null;
  body: string; status: CommentStatus; is_author: boolean; created_at: Date;
  decision_source: DecisionSource | null; decision_reason: string | null;
  ai_verdict: AiVerdict | null; ai_confidence: number | null; spam_at: Date | null; check_queued: boolean;
}
const toAdmin = (r: Row): AdminComment => ({
  id: r.id, translationKey: r.translation_key, locale: r.locale, name: r.name, email: r.email,
  body: r.body, status: r.status, isAuthor: r.is_author, createdAt: r.created_at,
  decisionSource: r.decision_source, decisionReason: r.decision_reason,
  aiVerdict: r.ai_verdict, aiConfidence: r.ai_confidence, spamAt: r.spam_at, checkQueued: r.check_queued,
});
// The worker's claim columns are reduced to one boolean here; they never leave the server.
const COLS = `id, translation_key, locale, name, email, body, status, is_author, created_at,
  decision_source, decision_reason, ai_verdict, ai_confidence, spam_at,
  (check_due IS NOT NULL OR check_id IS NOT NULL) AS check_queued`;

/**
 * Additive, idempotent migration for the `is_author` flag (NOT NULL DEFAULT
 * false, so existing reader rows need no rewrite). Also safe to run from
 * ensureSchema; the store runs it once lazily so it works before that wiring.
 * The moderation columns belong to ensureSchema (db.ts).
 */
export async function ensureCommentAdminSchema(pool: DbPool): Promise<void> {
  await pool.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS is_author boolean NOT NULL DEFAULT false`);
}

export function pgCommentAdminStore(pool: DbPool): CommentAdminStore {
  let ready: Promise<void> | null = null;
  const init = () => {
    ready ??= ensureCommentAdminSchema(pool).catch((e) => { ready = null; throw e; });
    return ready;
  };
  return {
    async list(status, offset = 0) {
      assertOffset(offset);
      await init();
      const { rows } = await pool.query<Row>(
        `SELECT ${COLS} FROM comments WHERE status = $1 ORDER BY created_at ASC, id ASC LIMIT ${MODERATION_PAGE_SIZE + 1} OFFSET $2`,
        [status, offset],
      );
      return { comments: rows.slice(0, MODERATION_PAGE_SIZE).map(toAdmin), hasMore: rows.length > MODERATION_PAGE_SIZE };
    },
    async setStatus(id, status) {
      if (!UUID_RE.test(id) || !isModerationStatus(status)) return false;
      await init();
      if (await setManualCommentStatus(pool, id, status)) return true;
      if (status !== 'spam') return false;
      // The write refused: an unknown id answers false, an author reply says why.
      const { rows } = await pool.query<{ is_author: boolean }>(`SELECT is_author FROM comments WHERE id = $1`, [id]);
      if (rows[0]?.is_author) throw new CommentError(AUTHOR_SPAM_MESSAGE);
      return false;
    },
    async remove(id) {
      if (!UUID_RE.test(id)) return false;
      await init();
      const res = await pool.query(`DELETE FROM comments WHERE id = $1`, [id]);
      return (res.rowCount ?? 0) > 0;
    },
    async removeMany(ids, status) {
      const selected = normalizeSelection(ids);
      await init();
      const res = await pool.query(
        `DELETE FROM comments WHERE id = ANY($1::uuid[]) AND status = $2 AND NOT is_author`,
        [selected, status],
      );
      return res.rowCount ?? 0;
    },
    async replyAsAuthor(parentId, authorName, rawBody) {
      const body = cleanBody(rawBody);
      const name = cleanName(authorName);
      if (!UUID_RE.test(parentId)) return null;
      await init();
      // status and is_author are literals: a reply is never pending, and a spam parent is no parent.
      const { rows } = await pool.query<Row>(
        `INSERT INTO comments (id, translation_key, locale, name, email, body, status, is_author)
         SELECT $1, translation_key, (SELECT primary_locale FROM site_language WHERE id = true),
           $2, NULL, $3, 'approved', true FROM comments WHERE id = $4 AND status <> 'spam'
         RETURNING ${COLS}`,
        [randomUUID(), name, body, parentId],
      );
      if (rows[0]) return toAdmin(rows[0]);
      const spam = await pool.query(`SELECT 1 FROM comments WHERE id = $1 AND status = 'spam'`, [parentId]);
      if ((spam.rowCount ?? 0) > 0) throw new CommentError(SPAM_REPLY_MESSAGE);
      return null;
    },
  };
}
