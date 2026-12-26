import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommentCheckError, type checkComment, type CommentVerdict } from '../src/comment-ai.js';
import { createCommentChecks } from '../src/comment-checks.js';
import { pgCommentTokens, sweepComments } from '../src/comment-operations.js';
import { memoryCommentTokens } from '../src/comment-token.js';
import { registerPublicComments } from '../src/comments-public.js';
import { commentLimiters } from '../src/rate-limit.js';
import { pgCommentStore } from '../src/comments.js';
import { pgCommentAdminStore } from '../src/comments-admin.js';
import { ensureSchema } from '../src/db.js';
import { pgPostStore, type PostLocale } from '../src/posts.js';
import { memorySecretsStore } from '../src/secrets.js';
import { defaultSettings } from '../src/settings.js';
import { publishTokens } from './publish-tokens.js';

const url = process.env.TEST_DATABASE_URL;
const ok: CommentVerdict = { verdict: 'ok', confidence: 1, reason: 'On topic' };
const spam: CommentVerdict = { verdict: 'spam', confidence: 0.9, reason: 'Unrelated promotion' };

describe.skipIf(!url)('durable reader comment checks', () => {
  let pool: pg.Pool;
  let schema: string;
  let tk: string;
  const config = { ...defaultSettings(), commentCheckProviderId: 'chosen', commentCheckModel: 'test' };
  const check = vi.fn<typeof checkComment>();
  const queue = { ruleReason: null, queueCheck: true };

  beforeEach(async () => {
    schema = `checks_${randomUUID().replaceAll('-', '')}`;
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await pool.query(`CREATE SCHEMA ${schema}`);
    await ensureSchema(pool);
    const posts = pgPostStore(pool);
    const locale = (locale: 'de' | 'en'): PostLocale => ({
      locale, slug: `trip-${locale}`, title: `Published ${locale}`, excerpt: 'Excerpt', country: 'Germany',
      bodyMarkdown: 'Story', images: {}, heroImage: { src: 'https://example.org/photo', width: 640, height: 480, alt: 'View' },
    });
    tk = (await posts.upsertDraft({ translationKey: '', status: 'draft', de: locale('de'), en: locale('en'),
      shared: { date: '2026-01-01', countryCode: 'DE', region: 'europe', coordinates: { lat: 48, lng: 11 } },
    })).translationKey;
    await posts.publish(tk, await publishTokens(posts, tk));
    await pool.query(`UPDATE posts SET title = 'Private draft'`);
    config.commentCheckEnabled = true;
    config.commentCheckDailyLimit = 100;
    check.mockReset().mockResolvedValue(ok);
  });

  afterEach(async () => {
    await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool.end();
  });

  function worker() {
    return createCommentChecks({ pool, settings: { get: () => ({ ...config }) }, secrets: memorySecretsStore(),
      check, signal: new AbortController().signal, isWritable: () => true });
  }
  function reader(body = 'Sehr schön!', locale: 'de' | 'en' = 'de') {
    return { translationKey: tk, locale, name: 'Reader Name', body };
  }
  async function row(id: string) {
    return (await pool.query('SELECT * FROM comments WHERE id=$1', [id])).rows[0];
  }

  it('honors a previously issued token after restart but allows only one simultaneous redemption', async () => {
    const first = await pgCommentTokens(pool);
    const token = first.issue(tk);
    const second = await pgCommentTokens(pool);
    const attempts = await Promise.all([second.redeem(token, tk), first.redeem(token, tk)]);
    expect(attempts.map(a => a.ok).sort()).toEqual([false, true]);
    await sweepComments(pool);
    expect(await (await pgCommentTokens(pool)).redeem(token, tk)).toEqual({ ok: false });
  });

  it('does not spend retries on an invalid credential', async () => {
    const { id } = await pgCommentStore(pool).create(reader(), queue);
    check.mockRejectedValue(new CommentCheckError('credential', true));
    const controls = worker();
    controls.wake();
    await controls.idle();
    expect(await row(id)).toMatchObject({ status: 'pending', check_attempts: 1, check_due: null, ai_verdict: null });
    await controls.quiesce();
  });

  it('returns success while the saved row is still awaiting a provider response', async () => {
    const app = Fastify();
    const controls = worker();
    const origin = 'https://blog.example';
    let now = Date.now();
    const limits = commentLimiters();
    const result = Promise.withResolvers<CommentVerdict>();
    const started = Promise.withResolvers<void>();
    check.mockImplementationOnce(() => { started.resolve(); return result.promise; });
    registerPublicComments(app, {
      posts: pgPostStore(pool), comments: pgCommentStore(pool), settings: { get: () => config },
      tokens: memoryCommentTokens({ now: () => now }), wakeChecks: controls.wake,
      allowedOrigin: () => origin, commentsEnabled: () => true, ipLimiter: limits.ip, globalLimiter: limits.global,
    });
    try {
      const form = await app.inject({ method: 'GET', url: `/comments?tk=${tk}` });
      expect(form.json().checks).toBe(true);
      now += 5000;
      const response = await app.inject({ method: 'POST', url: '/comments', headers: { origin, 'user-agent': 'Private UA' },
        remoteAddress: '192.0.2.17', payload: { translationKey: tk, postedLocale: 'de', token: form.json().token,
          authorName: 'Private Reader', body: 'Der Weg war zu steil.' } });
      expect(response.statusCode).toBe(201);
      expect(response.json()).toEqual({ ok: true });
      await started.promise;
      expect(check.mock.calls[0]?.[2]).toEqual({ title: 'Published de', language: 'de', text: 'Der Weg war zu steil.' });
      const { rows } = await pool.query('SELECT id, status FROM comments');
      expect(rows[0].status).toBe('pending');
      result.resolve(spam);
      await controls.idle();
      expect(await row(rows[0].id)).toMatchObject({ status: 'spam', decision_source: 'ai' });
    } finally {
      result.resolve(ok);
      await controls.quiesce();
      await app.close();
    }
  });

  it('queues only non-spam, sends the published locale title without reader metadata, never approves or replies', async () => {
    const store = pgCommentStore(pool);
    const held = await store.create(reader('Ad'), { ruleReason: 'Honeypot', queueCheck: true });
    const de = await store.create(reader(), queue);
    const en = await store.create(reader('Can you share the route?', 'en'), queue);
    const controls = worker();
    controls.wake();
    controls.wake();
    await controls.idle();
    expect(check.mock.calls.map((call) => call[2])).toEqual(expect.arrayContaining([
      { text: de.body, title: 'Published de', language: 'de' },
      { text: en.body, title: 'Published en', language: 'en' },
    ]));
    expect(check).toHaveBeenCalledTimes(2);
    expect(await row(held.id)).toMatchObject({ status: 'spam', decision_source: 'rule', check_attempts: 0 });
    expect(await row(de.id)).toMatchObject({ status: 'pending', ai_verdict: 'ok', body: de.body, name: de.name, sender_hash: null });
    expect(await store.listApproved(tk)).toEqual([]);
    expect(await controls.recheck(held.id)).toBe(false);
    await controls.quiesce();
  });

  it.each([
    [spam, 'spam'], [{ ...spam, confidence: 0.8999 }, 'pending'],
    [{ ...spam, verdict: 'unsure' as const, confidence: 1 }, 'pending'], [ok, 'pending'],
  ] as const)('applies only high-confidence spam: %j', async (result, status) => {
    const { id } = await pgCommentStore(pool).create(reader(), queue);
    check.mockResolvedValue(result);
    const controls = worker();
    controls.wake();
    await controls.idle();
    expect(await row(id)).toMatchObject({ status, decision_source: 'ai', decision_reason: result.reason,
      ai_verdict: result.verdict, ai_confidence: result.confidence, spam_at: status === 'spam' ? expect.any(Date) : null });
    await controls.quiesce();
  });

  it('bounds transient failures to two retries across restarts and honors an explicit fresh cycle', async () => {
    const { id } = await pgCommentStore(pool).create(reader(), queue);
    check.mockRejectedValue(new CommentCheckError('timeout', false));
    for (let attempt = 1; attempt <= 3; attempt++) {
      const controls = worker();
      controls.wake();
      await controls.idle();
      expect(await row(id)).toMatchObject({ check_attempts: attempt, status: 'pending', decision_source: null,
        ai_verdict: null, check_due: attempt < 3 ? expect.any(Date) : null });
      await controls.quiesce();
      await pool.query('UPDATE comments SET check_due=now() WHERE check_due IS NOT NULL');
    }
    const controls = worker();
    controls.wake();
    await controls.idle();
    expect(check).toHaveBeenCalledTimes(3);
    check.mockResolvedValue(ok);
    expect(await controls.recheck(id)).toBe(true);
    await controls.idle();
    expect(await row(id)).toMatchObject({ ai_verdict: 'ok', check_attempts: 1 });
    await controls.quiesce();
  });

  it('resumes interrupted work without a fourth attempt or a draft title fallback', async () => {
    const store = pgCommentStore(pool);
    const interrupted = await store.create(reader(), queue);
    const exhausted = await store.create(reader(), queue);
    const removed = await store.create(reader('Lost publication', 'en'), queue);
    await pool.query(`UPDATE comments SET check_due=NULL, check_id=$1, check_attempts=CASE WHEN id=$2 THEN 3 ELSE 1 END
      WHERE locale='de'`, [randomUUID(), exhausted.id]);
    await pool.query(`UPDATE posts SET status='draft', published_snapshot=NULL WHERE locale='en'`);
    const controls = worker();
    controls.wake();
    await controls.idle();
    expect(check).toHaveBeenCalledTimes(1);
    expect(await row(interrupted.id)).toMatchObject({ ai_verdict: 'ok', check_attempts: 2 });
    for (const { id } of [exhausted, removed]) {
      expect(await row(id)).toMatchObject({ status: 'pending', check_id: null, check_due: null, ai_verdict: null });
    }
    await controls.quiesce();
  });

  it('shares one durable daily cap across competing samples, automatic calls and Check again', async () => {
    config.commentCheckDailyLimit = 1;
    const first = worker();
    expect(await Promise.all([first.test(), first.test()])).toEqual(expect.arrayContaining([ok, 'limit']));
    await first.quiesce();
    const { id } = await pgCommentStore(pool).create(reader(), queue);
    const controls = worker();
    controls.wake();
    await controls.idle();
    expect(await controls.recheck(id)).toBe(true);
    await controls.idle();
    expect(check).toHaveBeenCalledTimes(1);
    expect(await row(id)).toMatchObject({ status: 'pending', check_due: null, ai_verdict: null });
    await pool.query(`UPDATE comment_check_usage SET utc_day=utc_day-1`);
    expect(await controls.recheck(id)).toBe(true);
    await controls.idle();
    expect(check).toHaveBeenCalledTimes(2);
    await controls.quiesce();
  });

  it('does not send previously queued comments while disabled or automatically backfill after enabling', async () => {
    const { id } = await pgCommentStore(pool).create(reader(), queue);
    config.commentCheckEnabled = false;
    const controls = worker();
    controls.wake();
    await controls.idle();
    expect(await controls.recheck(id)).toBe(false);
    config.commentCheckEnabled = true;
    controls.wake();
    await controls.idle();
    expect(check).not.toHaveBeenCalled();
    await controls.quiesce();
  });

  it.each(['approved', 'spam', 'pending'] as const)('a manual %s decision beats a late verdict, even after returning to Pending', async (status) => {
    const { id } = await pgCommentStore(pool).create(reader(), queue);
    const admin = pgCommentAdminStore(pool);
    const started = Promise.withResolvers<void>();
    const response = Promise.withResolvers<CommentVerdict>();
    check.mockImplementationOnce(async () => { started.resolve(); return response.promise; });
    const controls = worker();
    controls.wake();
    await started.promise;
    if (status === 'pending') await admin.setStatus(id, 'spam');
    expect(await admin.setStatus(id, status)).toBe(true);
    response.resolve(status === 'spam' ? ok : spam);
    await controls.idle();
    expect(await row(id)).toMatchObject({ status, decision_source: 'manual', check_id: null, check_due: null, ai_verdict: null });
    expect(await controls.recheck(id)).toBe(false);
    await controls.quiesce();
  });

  it('counts 720 hours from the latest Spam entry, not the submission, and never erases restored rows', async () => {
    const store = pgCommentStore(pool);
    const admin = pgCommentAdminStore(pool);
    const [old, recent, restored, returned] = await Promise.all(['old', 'recent', 'restored', 'returned'].map(body =>
      store.create(reader(body), { ruleReason: 'Spam', queueCheck: false }).then(r => r.id))) as [string, string, string, string];
    await pool.query(`UPDATE comments SET created_at = now() - interval '90 days',
      spam_at = now() - CASE WHEN id=$1 THEN interval '719 hours' ELSE interval '720 hours' END`, [recent]);
    await admin.setStatus(restored, 'pending');
    await admin.setStatus(returned, 'pending');
    await admin.setStatus(returned, 'spam');
    await sweepComments(pool);
    expect(await row(old)).toBeUndefined();
    expect(await row(recent)).toMatchObject({ status: 'spam' });
    expect(await row(restored)).toMatchObject({ status: 'pending', spam_at: null });
    expect(await row(returned)).toMatchObject({ status: 'spam' });
  });
});
