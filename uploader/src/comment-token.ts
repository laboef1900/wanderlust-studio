import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Signed one-use story tokens for the public comment form (comment-spam spec,
 * contract 1). The island fetches one with the thread (`GET /comments?tk=`);
 * `POST /comments` redeems it exactly once.
 *
 * A token is `ct1.<nonce>.<issuedAtMs>.<mac>`: a random nonce and the issue
 * time, both bound by an HMAC to the translation key. It carries no reader
 * data and no network identifier, and nothing about an issued token is
 * stored: only the *redeemed* nonce is remembered (durably in production, via
 * the injected `consume`) so that a token works once and expires at 24 hours.
 *
 * @ai-warning Never log a token, a nonce or the signing key. A token proves
 * only "this form was loaded for this story at this time": it is not
 * authentication.
 */

/** A token is valid for 24 hours from its issue time. */
export const COMMENT_TOKEN_TTL_MS = 86_400_000;

const MIN_KEY_BYTES = 32;
const NONCE_BYTES = 16;
const MAX_TOKEN_LENGTH = 128;
const TOKEN_RE = /^ct1\.([A-Za-z0-9_-]{22})\.(\d{1,15})\.([A-Za-z0-9_-]{43})$/;

export type CommentTokenCheck =
  /** Valid, unexpired, for this story, and not redeemed before — now consumed. */
  | { ok: true; ageMs: number }
  /** Absent, malformed, forged, expired, for another story, or already used. */
  | { ok: false };

export interface CommentTokens {
  /** A fresh token for one story. Synchronous: it only signs. */
  issue(translationKey: string): string;
  /** Verifies and consumes `token` for `translationKey`; a replay fails. */
  redeem(token: unknown, translationKey: string): Promise<CommentTokenCheck>;
}

/**
 * @param key signing key, at least 32 bytes; production persists it so tokens
 *   survive a restart (it is operational state, never backed up or logged).
 * @param consume records `nonce` as spent until `expiresAt` and resolves true
 *   only for the first caller — it MUST be atomic, since two concurrent
 *   redemptions of one token race here.
 */
export function createCommentTokens(
  key: Buffer,
  consume: (nonce: string, expiresAt: Date) => Promise<boolean>,
  now: () => number = Date.now,
): CommentTokens {
  if (key.length < MIN_KEY_BYTES) throw new RangeError(`comment token key must be at least ${MIN_KEY_BYTES} bytes`);
  const sign = (translationKey: string, nonce: string, issuedAt: number): Buffer =>
    createHmac('sha256', key).update(JSON.stringify(['comment-token/1', translationKey, nonce, issuedAt])).digest();
  return {
    issue(translationKey) {
      const nonce = randomBytes(NONCE_BYTES).toString('base64url');
      const issuedAt = now();
      return `ct1.${nonce}.${issuedAt}.${sign(translationKey, nonce, issuedAt).toString('base64url')}`;
    },
    async redeem(token, translationKey) {
      if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return { ok: false };
      const m = TOKEN_RE.exec(token);
      if (!m) return { ok: false };
      const nonce = m[1]!;
      const issuedAt = Number(m[2]);
      const given = Buffer.from(m[3]!, 'base64url');
      const expected = sign(translationKey, nonce, issuedAt);
      // Authenticity first: only a genuine token may touch the nonce store.
      if (!Number.isSafeInteger(issuedAt) || given.length !== expected.length || !timingSafeEqual(given, expected)) {
        return { ok: false };
      }
      const ageMs = now() - issuedAt;
      if (ageMs < 0 || ageMs >= COMMENT_TOKEN_TTL_MS) return { ok: false };
      if (!(await consume(nonce, new Date(issuedAt + COMMENT_TOKEN_TTL_MS)))) return { ok: false };
      return { ok: true, ageMs };
    },
  };
}

/** Bound on remembered nonces; the global submission ceiling keeps real use far below it. */
const MEMORY_MAX_NONCES = 50_000;

/**
 * Process-local tokens for tests and the default server: a random key per
 * call and an in-memory spent-nonce set. Tokens do not survive a restart.
 */
export function memoryCommentTokens({ key = randomBytes(MIN_KEY_BYTES), now = Date.now }: { key?: Buffer; now?: () => number } = {}): CommentTokens {
  const spent = new Map<string, number>();
  return createCommentTokens(key, async (nonce, expiresAt) => {
    const t = now();
    // Insertion order is (near) expiry order: sweep expired entries from the front.
    for (const [n, exp] of spent) {
      if (exp > t && spent.size < MEMORY_MAX_NONCES) break;
      spent.delete(n);
    }
    if (spent.has(nonce)) return false;
    spent.set(nonce, expiresAt.getTime());
    return true;
  }, now);
}
