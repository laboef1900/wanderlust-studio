import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { COMMENT_TOKEN_TTL_MS, createCommentTokens, memoryCommentTokens } from '../src/comment-token.js';

const T0 = Date.UTC(2026, 11, 26, 12);
const clock = () => {
  let t = T0;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
};
const parts = (token: string) => token.split('.') as [string, string, string, string];

describe('comment tokens', () => {
  it('redeems once and reports the token age', async () => {
    const c = clock();
    const tokens = memoryCommentTokens({ now: c.now });
    const token = tokens.issue('story-a');
    c.advance(4321);
    expect(await tokens.redeem(token, 'story-a')).toEqual({ ok: true, ageMs: 4321 });
    expect(await tokens.redeem(token, 'story-a')).toEqual({ ok: false });
  });

  it('is bound to its own story: another story refuses it and does not burn it', async () => {
    const tokens = memoryCommentTokens();
    const token = tokens.issue('story-a');
    expect(await tokens.redeem(token, 'story-b')).toEqual({ ok: false });
    expect((await tokens.redeem(token, 'story-a')).ok).toBe(true);
  });

  it('is valid up to, not including, 24 hours after issue', async () => {
    const c = clock();
    const tokens = memoryCommentTokens({ now: c.now });
    const edge = tokens.issue('s');
    const late = tokens.issue('s');
    c.advance(COMMENT_TOKEN_TTL_MS - 1);
    expect(await tokens.redeem(edge, 's')).toEqual({ ok: true, ageMs: COMMENT_TOKEN_TTL_MS - 1 });
    c.advance(1);
    expect(await tokens.redeem(late, 's')).toEqual({ ok: false });
  });

  it('refuses a token from the future, and is valid at age zero', async () => {
    const c = clock();
    const issuer = createCommentTokens(Buffer.alloc(32, 7), async () => true, () => c.now() + 1);
    const verifier = createCommentTokens(Buffer.alloc(32, 7), async () => true, c.now);
    expect(await verifier.redeem(issuer.issue('s'), 's')).toEqual({ ok: false });
    expect(await verifier.redeem(verifier.issue('s'), 's')).toEqual({ ok: true, ageMs: 0 });
  });

  it('refuses a token signed with another key', async () => {
    const mine = createCommentTokens(randomBytes(32), async () => true);
    const theirs = createCommentTokens(randomBytes(32), async () => true);
    expect(await mine.redeem(theirs.issue('s'), 's')).toEqual({ ok: false });
  });

  it('refuses every tampered part and every non-token without touching the nonce store', async () => {
    const consume = vi.fn(async () => true);
    const c = clock();
    const tokens = createCommentTokens(Buffer.alloc(32, 1), consume, c.now);
    const token = tokens.issue('s');
    const [v, nonce, issued, mac] = parts(token);
    const flip = (s: string) => (s[0] === 'A' ? 'B' : 'A') + s.slice(1);
    const bad: unknown[] = [
      undefined, null, 42, {}, ['x'], '', 'ct1', 'garbage',
      `${v}.${flip(nonce)}.${issued}.${mac}`,
      `${v}.${nonce}.${Number(issued) - 1}.${mac}`,
      `${v}.${nonce}.${Number(issued) + 1}.${mac}`,
      `${v}.${nonce}.${issued}.${flip(mac)}`,
      `${v}.${nonce}.${issued}.${mac.slice(1)}`,
      `ct2.${nonce}.${issued}.${mac}`,
      `${token}.extra`,
      ` ${token}`,
      `${token}${'A'.repeat(200)}`,
      `${v}.${nonce}.${'9'.repeat(16)}.${mac}`,
    ];
    for (const value of bad) expect(await tokens.redeem(value, 's'), String(value)).toEqual({ ok: false });
    expect(consume).not.toHaveBeenCalled();
    expect((await tokens.redeem(token, 's')).ok).toBe(true);
    expect(consume).toHaveBeenCalledTimes(1);
  });

  it('hands the nonce store the nonce and the 24 hour expiry — nothing else', async () => {
    const consume = vi.fn(async () => true);
    const c = clock();
    const tokens = createCommentTokens(Buffer.alloc(32, 1), consume, c.now);
    const token = tokens.issue('private-story-key');
    await tokens.redeem(token, 'private-story-key');
    expect(consume).toHaveBeenCalledWith(parts(token)[1], new Date(T0 + COMMENT_TOKEN_TTL_MS));
    expect(JSON.stringify(consume.mock.calls)).not.toContain('private-story-key');
    expect(token).not.toContain('private-story-key');
  });

  it('lets exactly one of several concurrent redemptions win', async () => {
    const spent = new Set<string>();
    // A store that yields before answering would let a naive check-then-set race.
    const tokens = createCommentTokens(Buffer.alloc(32, 1), async (nonce) => {
      await Promise.resolve();
      if (spent.has(nonce)) return false;
      spent.add(nonce);
      return true;
    });
    const token = tokens.issue('s');
    const results = await Promise.all(Array.from({ length: 8 }, () => tokens.redeem(token, 's')));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });

  it('keeps the same nonce store verdict after a restart with the same key', async () => {
    const key = randomBytes(32);
    const spent = new Set<string>();
    const consume = async (nonce: string) => (spent.has(nonce) ? false : (spent.add(nonce), true));
    const before = createCommentTokens(key, consume);
    const token = before.issue('s');
    const after = createCommentTokens(key, consume);
    expect((await after.redeem(token, 's')).ok).toBe(true);
    expect((await before.redeem(token, 's')).ok).toBe(false);
  });

  it('propagates a nonce store failure instead of accepting the token', async () => {
    const tokens = createCommentTokens(Buffer.alloc(32, 1), async () => { throw new Error('database unavailable'); });
    await expect(tokens.redeem(tokens.issue('s'), 's')).rejects.toThrow('database unavailable');
  });

  it('issues distinct tokens and refuses a weak signing key', () => {
    const tokens = memoryCommentTokens();
    expect(tokens.issue('s')).not.toBe(tokens.issue('s'));
    expect(() => createCommentTokens(Buffer.alloc(31), async () => true)).toThrow(RangeError);
  });

  it('forgets only expired nonces, so an unexpired replay is still refused', async () => {
    const c = clock();
    const tokens = memoryCommentTokens({ now: c.now });
    const first = tokens.issue('s');
    expect((await tokens.redeem(first, 's')).ok).toBe(true);
    c.advance(COMMENT_TOKEN_TTL_MS - 1000);
    // Later redemptions sweep the store; the still-valid spent nonce must survive that.
    for (let i = 0; i < 5; i++) expect((await tokens.redeem(tokens.issue('s'), 's')).ok).toBe(true);
    expect(await tokens.redeem(first, 's')).toEqual({ ok: false });
  });
});
