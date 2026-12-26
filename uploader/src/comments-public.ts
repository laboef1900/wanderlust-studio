import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { CommentError, cleanBody, cleanName, type CommentStore, type PublicComment } from './comments.js';
import { commentRuleReason } from './comment-rules.js';
import type { CommentTokens } from './comment-token.js';
import type { Locale, PostStore, StoredPostPair } from './posts.js';
import type { RateLimiter } from './rate-limit.js';
import type { SettingsStore } from './settings.js';

/**
 * Public reader-comment API (SPEC-API-001, issue #206; protection added by
 * docs/superpowers/specs/2026-12-26-comment-spam.md).
 *
 * @ai-warning These routes declare NO session preHandler: a reader's request
 * (even one carrying the admin's `sid` cookie) must never query the session
 * store (#129). Nothing here may log a comment field — name, body, the
 * honeypot, the form token and the translation key are reader data on this
 * path (spec invariant 11), which is also why store failures are caught HERE
 * rather than left to the global error handler (it logs `req.url`, which on
 * GET carries the key). Never log or persist an address or a hash of one.
 *
 * POST order is load-bearing and pinned by tests: per-address + process rate
 * limit (429) → Origin/Referer origin equality (403) → validation (400
 * `invalid_comment`) → published pair (404) → committed locale (400) → flags
 * (409 `comments_disabled`) → filled honeypot (decisive, skips the token) →
 * form token (428 `token_required`, with a fresh token, for a missing, forged,
 * expired, other-story or replayed one) → rules (honeypot, under-four-second
 * age, combined weak-signal score) → insert → 201 `{ ok: true }`, identical
 * for every accepted comment, without echoing the input or the new id.
 * Rule-spam rows are stored as Spam and never queued for the AI check.
 *
 * Email is deliberately NOT read off the body (spec decision 3: no email is
 * collected); `create` is always called with `email: null`.
 */
export interface PublicCommentsOptions {
  comments?: CommentStore;
  /** Issues the GET token and redeems it (once) on POST. */
  tokens: CommentTokens;
  /** Read per request: the Comment check switch and the owner's spam words. */
  settings: Pick<SettingsStore, 'get'>;
  /** Nudges the background check after a comment was queued; synchronous, never blocks. */
  wakeChecks: () => void;
  posts: PostStore;
  /** One serialized allowed origin per request; null refuses the submission. */
  allowedOrigin: (req: FastifyRequest) => string | null;
  /** Site-wide comments switch; false answers 409 and `enabled: false`. */
  commentsEnabled: () => boolean;
  /** Per-IP limiter — its OWN map, never the login limiter. */
  ipLimiter: RateLimiter;
  /** Process-wide limiter (single key). */
  globalLimiter: RateLimiter;
}

/** Honeypot field name: hidden from humans, filled by naive bots. */
export const HONEYPOT_FIELD = 'website';
/** JSON body cap for POST /comments (spec decision 6). */
export const COMMENT_BODY_LIMIT = 4096;
/** Hard cap on rows one GET returns (spec misuse case 9). */
export const GET_LIMIT = 500;
/** Translation keys are UUIDs today; 128 is generous and bounds the lookup. */
export const TK_MAX = 128;

const isLocale = (v: unknown): v is Locale => v === 'de' || v === 'en';
const isKey = (v: unknown): v is string =>
  typeof v === 'string' && v.length >= 1 && v.length <= TK_MAX && !/\p{C}/u.test(v);

/** The ONLY public serialization. Never status, never email, never anything else. */
export interface PublicCommentJson {
  id: string;
  authorName: string;
  body: string;
  createdAt: string;
  isAuthor: boolean;
  postedLocale: Locale;
}

export function toPublic(c: PublicComment, postedLocale: Locale): PublicCommentJson {
  return {
    id: c.id, authorName: c.name, body: c.body,
    createdAt: new Date(c.createdAt).toISOString(), isAuthor: c.isAuthor, postedLocale,
  };
}

/**
 * Parse HTTP URLs without WHATWG's repair of malformed authority syntax.
 * Credentials (including empty userinfo), whitespace and escaped authorities
 * are never acceptable on this CSRF boundary.
 */
function httpUrl(value: unknown, originOnly: boolean): URL | null {
  if (typeof value !== 'string' || /[\s\p{C}\\]/u.test(value)) return null;
  const match = /^https?:\/\/([^/?#]+)([/?#].*)?$/i.exec(value);
  if (!match || !/^(?:\[[\da-f:.]+\]|[^:@%[\]]+)(?::\d+)?$/i.test(match[1]!)) return null;
  if (originOnly && match[2] !== undefined && match[2] !== '/') return null;
  try {
    const url = new URL(value);
    return url.hostname && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

/** Strict origin URL, normalized for equality; never a path-bearing URL. */
export function commentOrigin(value: unknown): string | null {
  return httpUrl(value, true)?.origin ?? null;
}

/** Trusted protocol plus raw Host only — never Fastify's forwarded hostname. */
export function commentAuthorityOrigin(protocol: string, host: unknown): string | null {
  if ((protocol !== 'http' && protocol !== 'https') || typeof host !== 'string' || /[/?#]/.test(host)) return null;
  return commentOrigin(`${protocol}://${host}`);
}

/** Origin wins when present, even when malformed; only absence permits Referer. */
export function requestOrigin(headers: { origin?: unknown; referer?: unknown }): string | null {
  if (headers.origin !== undefined && headers.origin !== '') return commentOrigin(headers.origin);
  return httpUrl(headers.referer, false)?.origin ?? null;
}

const NOT_FOUND = { error: 'not_found' } as const;

export function registerPublicComments(app: FastifyInstance, opts: PublicCommentsOptions): void {
  const unavailable = (reply: FastifyReply) => reply.code(503).send({ error: 'comments_unavailable' });
  // Sanitized 500. Nothing about the failure is logged beyond where it happened:
  // an error message can carry a reader field, an address, a token or a credential (invariant 11).
  const failed = (reply: FastifyReply, where: string) => {
    console.error(`comments: ${where} failed`);
    return reply.code(500).send({ error: 'internal server error' });
  };
  const isEnabled = (pair: StoredPostPair) => opts.commentsEnabled() && pair.shared.commentsEnabled !== false;

  app.get('/comments', async (req, reply) => {
    const q = (req.query ?? {}) as { tk?: unknown };
    if (!isKey(q.tk)) return reply.code(400).send({ error: 'invalid_key' });
    if (!opts.comments) return unavailable(reply);
    const tk = q.tk;
    let pair: StoredPostPair | null;
    let rows: PublicCommentJson[];
    try {
      const locales = await opts.posts.getPublishedLocales(tk);
      if (locales.length === 0) return reply.code(404).send(NOT_FOUND);
      pair = await opts.posts.get(tk);
      if (!pair) return reply.code(404).send(NOT_FOUND);
      const perLocale = await Promise.all(locales.map(async (loc) =>
        (await opts.comments!.listApproved(tk, loc)).map((c) => ({ c, loc }))));
      rows = perLocale.flat()
        .sort((a, b) => new Date(a.c.createdAt).getTime() - new Date(b.c.createdAt).getTime())
        .slice(0, GET_LIMIT)
        .map(({ c, loc }) => toPublic(c, loc));
    } catch {
      return failed(reply, 'GET');
    }
    // The form token and the "this thread is checked" detail exist only for an open thread.
    const enabled = isEnabled(pair);
    return reply.header('cache-control', 'no-store').send({
      enabled,
      token: enabled ? opts.tokens.issue(tk) : null,
      checks: enabled && opts.settings.get().commentCheckEnabled === true,
      comments: rows,
    });
  });

  const limit = async (req: FastifyRequest, reply: FastifyReply) => {
    // Per-IP first so one flooder cannot drain the global budget alone.
    if (!opts.ipLimiter.check(req.ip) || !opts.globalLimiter.check('global')) {
      return reply.code(429).send({ error: 'rate_limited' });
    }
  };

  app.post('/comments', { onRequest: limit, bodyLimit: COMMENT_BODY_LIMIT }, async (req, reply) => {
    const raw = req.body;
    const b = (raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
    // 2. Origin equality (never a prefix), Referer as the fallback.
    const allowedOrigin = opts.allowedOrigin(req);
    if (allowedOrigin === null || requestOrigin(req.headers) !== allowedOrigin) {
      return reply.code(403).send({ error: 'forbidden' });
    }
    // 3. Validation — one generic code; the island maps it to i18n copy.
    const tk = b.translationKey;
    const postedLocale = b.postedLocale;
    if (!isKey(tk) || !isLocale(postedLocale)) return reply.code(400).send({ error: 'invalid_comment' });
    let name: string;
    let body: string;
    try {
      name = cleanName(b.authorName);
      body = cleanBody(b.body);
    } catch (e) {
      if (e instanceof CommentError) return reply.code(400).send({ error: 'invalid_comment' });
      throw e;
    }
    if (!opts.comments) return unavailable(reply);
    let queued = false;
    try {
      // 4. Committed publication precedes locale membership, which precedes flags.
      const locales = await opts.posts.getPublishedLocales(tk);
      if (locales.length === 0) return reply.code(404).send(NOT_FOUND);
      if (!locales.includes(postedLocale)) return reply.code(400).send({ error: 'invalid_comment' });
      const pair = await opts.posts.get(tk);
      if (!pair) return reply.code(404).send(NOT_FOUND);
      if (!isEnabled(pair)) return reply.code(409).send({ error: 'comments_disabled' });
      // 5. A filled honeypot is decisive: that sender gets no token round trip.
      const pot = b[HONEYPOT_FIELD];
      const honeypotFilled = pot !== undefined && pot !== null && (typeof pot !== 'string' || pot.trim() !== '');
      // Consume a genuine token even on a honeypot hit. Only a reader needs a
      // fresh form and an explicit resend if the token was absent or invalid.
      const redeemed = await opts.tokens.redeem(b.token, tk);
      if (!redeemed.ok && !honeypotFilled) {
        return reply.header('cache-control', 'no-store').code(428).send({ error: 'token_required', token: opts.tokens.issue(tk) });
      }
      const tokenAgeMs = redeemed.ok ? redeemed.ageMs : null;
      // 7. Rules, then the row: Spam with its reason, or Pending (queued when checks are on).
      const settings = opts.settings.get();
      const ruleReason = commentRuleReason({
        name, body, spamWords: settings.commentSpamWords, honeypotFilled, tokenAgeMs,
      });
      queued = settings.commentCheckEnabled === true && ruleReason === null;
      await opts.comments.create(
        { translationKey: tk, locale: postedLocale, name, body, email: null },
        { ruleReason, queueCheck: queued },
      );
    } catch (e) {
      if (e instanceof CommentError) return reply.code(400).send({ error: 'invalid_comment' });
      return failed(reply, 'POST');
    }
    if (queued) {
      // The row is committed; a failing nudge must not turn into a retry-and-duplicate.
      try { opts.wakeChecks(); } catch { console.error('comments: wake failed'); }
    }
    return reply.code(201).send({ ok: true });
  });
}
