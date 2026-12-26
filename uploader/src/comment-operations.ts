import { randomBytes } from 'node:crypto';
import { createCommentTokens, type CommentTokens } from './comment-token.js';
import { SPAM_RETENTION_HOURS } from './retention-periods.js';
import type { DbPool } from './db.js';

/** Separate from AI encryption: form protection also works without remote AI. */
export async function pgCommentTokens(pool: DbPool): Promise<CommentTokens> {
  await pool.query(
    `INSERT INTO comment_signing (singleton, secret)
     SELECT true, $1 WHERE NOT EXISTS (SELECT FROM comment_signing)
     ON CONFLICT DO NOTHING`, [randomBytes(32)],
  );
  const { rows } = await pool.query<{ secret: Buffer }>('SELECT secret FROM comment_signing WHERE singleton');
  return createCommentTokens(rows[0]!.secret, async (nonce, expiresAt) => {
    const consumed = await pool.query(
      `INSERT INTO comment_nonces (nonce, expires_at) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [nonce, expiresAt],
    );
    return consumed.rowCount === 1;
  });
}

/** Live status and entry time are checked together, including after a row-lock wait. */
export async function sweepComments(pool: DbPool): Promise<void> {
  await pool.query(`
    DELETE FROM comment_nonces WHERE expires_at <= now();
    DELETE FROM comment_check_usage WHERE utc_day < (now() AT TIME ZONE 'UTC')::date;
    DELETE FROM comments WHERE status = 'spam' AND NOT is_author AND spam_at <= now() - interval '${SPAM_RETENTION_HOURS} hours';
  `);
}
