import { idleBuildState } from './build-fixture.js';
import { TEST_TRUST } from './trusted-proxy-fixture.js';
import { describe, expect, it, beforeEach, beforeAll, afterAll, vi } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildServer, type ServerConfig } from '../src/server.js';
import { defaultSettings, validate, type Settings, type SettingsStore } from '../src/settings.js';
import { memoryUserStore } from '../src/users.js';
import { memorySessionStore } from '../src/sessions.js';
import { memoryPostStore } from '../src/posts.js';
import { memoryPageStore } from '../src/pages.js';
import { memoryMediaStore } from '../src/media-store.js';
import type { EncodeQueue } from '../src/encode-queue.js';
import type { DbBackup } from '../src/backup.js';
import { memorySecretsStore } from '../src/secrets.js';
import { SPAM_RETENTION_HOURS } from '../src/retention-periods.js';
import { publishedLocalesFor } from '../src/published-locales.js';
import {
  AUTHOR_SPAM_MESSAGE, SPAM_REPLY_MESSAGE, isRecheckEligible,
  memoryCommentAdminStore, pgCommentAdminStore, withPublicLocaleMetadata, type AdminComment, type CommentAdminStore,
} from '../src/comments-admin.js';
import type { CommentChecks } from '../src/comment-checks.js';
import { createPool, ensureSchema, type DbPool } from '../src/db.js';
import { pgCommentStore } from '../src/comments.js';
import { publishTokens } from './publish-tokens.js';
import { memorySiteIdentityStore } from '../src/site-identity.js';
import { neutralIdentity } from '../../site/src/lib/site-identity.js';
import { memoryLanguageStore } from '../src/language.js';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'cadm-')); });

function fakeSettings(): SettingsStore {
  let cur: Settings = { ...defaultSettings() };
  return { get: () => ({ ...cur }), update: (p) => { cur = validate({ ...cur, ...p }); return { ...cur }; } };
}

/** Only the routes' gate matters here, so Comment check is switched without the Settings page's provider rules. */
function checkSettings(): SettingsStore & { enable(): void } {
  const store = fakeSettings();
  let on = false;
  return { ...store, get: () => ({ ...store.get(), commentCheckEnabled: on }), enable() { on = true; } };
}

const queue: EncodeQueue = {
  withAdmission: (_key, operation) => operation(),
  availableCapacity: () => 100, onCapacity: () => () => {},
  enqueue: () => {}, isActive: () => false, recover: async () => 0, drain: async () => {}, idle: async () => {},
  quiesce: async () => {},
  stats: () => ({ pending: 0, running: 0 }),
};
const backup: DbBackup = {
  dir: '/tmp/none', runNow: async () => ({}), running: () => false, sweepTempFiles: () => [],
  list: () => [], listImageArchives: () => [], state: () => ({}),
  listRouteArchives: () => [], quiesce: async () => {},
};

function pending(over: Partial<AdminComment> = {}): AdminComment {
  return {
    id: randomUUID(), translationKey: 'tk1', locale: 'de', name: 'Reader', email: null,
    body: 'Hello there', status: 'pending', isAuthor: false, createdAt: new Date('2026-09-01T00:00:00Z'),
    decisionSource: null, decisionReason: null, aiVerdict: null, aiConfidence: null, spamAt: null, checkQueued: false, ...over,
  };
}

function build(extra: Partial<ServerConfig> = {}) {
  const users = memoryUserStore();
  const sessions = memorySessionStore();
  const store = memoryCommentAdminStore([], extra.language);
  const app = buildServer({
    trustProxy: TEST_TRUST,
    storageDir: dir, baseUrl: 'https://img.simonswanderlust.com',
    users, sessions, settings: fakeSettings(), secrets: memorySecretsStore(),
    posts: memoryPostStore(), pages: memoryPageStore(),
    media: memoryMediaStore({ baseUrl: 'https://img.simonswanderlust.com' }), encodeQueue: queue,
    imgHost: 'img.simonswanderlust.com', siteDir: join(dir, 'site'),
    builder: { ...idleBuildState, build: async () => ({ ok: true, attemptId: 'r1', release: 'r1' }), hasRelease: () => true, quiesce: async () => {} },
    backupDir: join(dir, 'backup'), dbBackup: backup, dbCheck: async () => {},
    commentsAdmin: store,
    ...extra,
  });
  return { app, users, sessions, store };
}

type B = ReturnType<typeof build>;
async function authed(b: B, isAdmin: boolean, username = isAdmin ? 'admin' : 'author') {
  const u = await b.users.create({ username, password: 'password123456', isAdmin });
  return { sid: await b.sessions.create(u.id, 60_000) };
}

const ID = '11111111-2222-4333-8444-555555555555';
const ROUTES = [
  ['GET', '/moderation/comments'],
  ['POST', `/moderation/comments/${ID}/status`],
  ['POST', `/moderation/comments/${ID}/recheck`],
  ['POST', '/moderation/comments/bulk-delete'],
  ['DELETE', `/moderation/comments/${ID}`],
  ['POST', `/moderation/comments/${ID}/reply`],
] as const;

describe('admin comment moderation routes (SPEC-ADM-001)', () => {
  it('401 unauthenticated and 403 for a non-admin author on EVERY route, including GET', async () => {
    const b = build();
    const author = await authed(b, false);
    for (const [method, url] of ROUTES) {
      const anon = await b.app.inject({ method, url, payload: { status: 'approved', body: 'x' } });
      expect(anon.statusCode, `${method} ${url} anon`).toBe(401);
      const res = await b.app.inject({ method, url, cookies: author, payload: { status: 'approved', body: 'x' } });
      expect(res.statusCode, `${method} ${url} author`).toBe(403);
    }
  });

  it('authz runs BEFORE id validation: a malformed id is still 401/403, not 400', async () => {
    const b = build();
    const author = await authed(b, false);
    expect((await b.app.inject({ method: 'DELETE', url: '/moderation/comments/not-a-uuid' })).statusCode).toBe(401);
    expect((await b.app.inject({ method: 'DELETE', url: '/moderation/comments/not-a-uuid', cookies: author })).statusCode).toBe(403);
  });

  it('a non-UUID id is a 400 for an admin, never a pg error', async () => {
    const b = build();
    const admin = await authed(b, true);
    for (const [method, url] of [
      ['POST', '/moderation/comments/not-a-uuid/status'],
      ['POST', '/moderation/comments/not-a-uuid/recheck'],
      ['DELETE', '/moderation/comments/not-a-uuid'],
      ['POST', '/moderation/comments/not-a-uuid/reply'],
    ] as const) {
      const res = await b.app.inject({ method, url, cookies: admin, payload: { status: 'approved', body: 'x' } });
      expect(res.statusCode, `${method} ${url}`).toBe(400);
      expect(res.json().error).toMatch(/invalid comment id/);
    }
  });

  it('lists the pending queue by default with the admin shape, no-store', async () => {
    const b = build();
    const admin = await authed(b, true);
    b.store.add(pending({ email: 'r@example.com' }));
    b.store.add(pending({ status: 'approved', name: 'Approved one' }));
    const res = await b.app.inject({ method: 'GET', url: '/moderation/comments', cookies: admin });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const list = res.json().comments;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ name: 'Reader', status: 'pending', isAuthor: false, translationKey: 'tk1', locale: 'de', email: 'r@example.com' });
    const approved = await b.app.inject({ method: 'GET', url: '/moderation/comments?status=approved', cookies: admin });
    expect(approved.json().comments.map((c: { name: string }) => c.name)).toEqual(['Approved one']);
    expect((await b.app.inject({ method: 'GET', url: '/moderation/comments?status=spam', cookies: admin })).json())
      .toEqual({ comments: [], hasMore: false });
    expect((await b.app.inject({ method: 'GET', url: '/moderation/comments?status=rejected', cookies: admin })).statusCode).toBe(400);
  });

  it('lists how a comment was judged as plain text, with its deletion date and no worker state', async () => {
    const b = build();
    const admin = await authed(b, true);
    const reason = '<img src=x onerror=alert(1)> see https://spam.example/buy';
    const spamAt = new Date('2026-12-01T00:00:00Z');
    b.store.add(pending({ status: 'spam', decisionSource: 'ai', decisionReason: reason, aiVerdict: 'spam', aiConfidence: 0.97, spamAt }));
    b.store.add(pending({ status: 'spam', createdAt: new Date('2026-09-02T00:00:00Z') }));
    const res = await b.app.inject({ method: 'GET', url: '/moderation/comments?status=spam', cookies: admin });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    const [row, unknown] = res.json().comments;
    expect(SPAM_RETENTION_HOURS).toBe(720);
    expect(row).toMatchObject({
      status: 'spam', decisionSource: 'ai', decisionReason: reason, aiVerdict: 'spam', aiConfidence: 0.97,
      spamAt: spamAt.toISOString(), spamExpiresAt: '2026-12-31T00:00:00.000Z', canRecheck: false,
    });
    // Old spam of unknown entry time has no date to disclose, and no source.
    expect(unknown).toMatchObject({ decisionSource: null, spamAt: null, spamExpiresAt: null });
    for (const key of ['checkDue', 'checkId', 'checkAttempts', 'senderHash']) expect(row).not.toHaveProperty(key);
  });

  it('offers Check again only for undecided pending reader comments, with a worker and the setting on', async () => {
    const settings = checkSettings();
    const checks: CommentChecks = { wake: vi.fn(), recheck: vi.fn(async () => true), test: vi.fn(async () => 'failed' as const) };
    const rows = [
      pending({ name: 'undecided' }),
      pending({ name: 'unsure', decisionSource: 'ai', aiVerdict: 'unsure', aiConfidence: 0.4, decisionReason: 'Too short to tell' }),
      pending({ name: 'manual', decisionSource: 'manual' }),
      pending({ name: 'rule', decisionSource: 'rule', decisionReason: 'Two weak signals together' }),
      pending({ name: 'queued', checkQueued: true }),
      pending({ name: 'author', isAuthor: true }),
    ];
    const eligible = async (b: B, cookies: { sid: string }, status = 'pending') => {
      const res = await b.app.inject({ method: 'GET', url: `/moderation/comments?status=${status}`, cookies });
      return Object.fromEntries(res.json().comments.map((c: { name: string; canRecheck: boolean }) => [c.name, c.canRecheck]));
    };
    const b = build({ settings, commentChecks: checks });
    rows.forEach((row) => b.store.add(row));
    b.store.add(pending({ name: 'approved', status: 'approved' }));
    const admin = await authed(b, true);
    expect(Object.values(await eligible(b, admin))).toEqual([false, false, false, false, false, false]);
    settings.enable();
    expect(await eligible(b, admin)).toEqual({ undecided: true, unsure: true, manual: false, rule: false, queued: false, author: false });
    expect(await eligible(b, admin, 'approved')).toEqual({ approved: false });
    expect(rows.map(isRecheckEligible)).toEqual([true, true, false, false, false, false]);
    // Enabled but nothing to ask: no button.
    const bare = build({ settings });
    bare.store.add(pending({ name: 'undecided' }));
    expect(await eligible(bare, await authed(bare, true))).toEqual({ undecided: false });
  });

  it('queues Check again through the worker only, only while checks are on, and only for what it accepts', async () => {
    const settings = checkSettings();
    const c = pending();
    const recheck = vi.fn(async (id: string) => id === c.id);
    const b = build({ settings, commentChecks: { wake: vi.fn(), recheck, test: vi.fn(async () => 'failed' as const) } });
    b.store.add(c);
    const admin = await authed(b, true);
    const post = (id: string) => b.app.inject({ method: 'POST', url: `/moderation/comments/${id}/recheck`, cookies: admin });
    const off = await post(c.id);
    expect(off.statusCode).toBe(409);
    expect(off.json()).toEqual({ error: 'comment checks are turned off' });
    expect(recheck).not.toHaveBeenCalled();
    settings.enable();
    const queued = await post(c.id);
    expect(queued.statusCode).toBe(202);
    expect(queued.json()).toEqual({ id: c.id, queued: true });
    expect(recheck).toHaveBeenCalledExactlyOnceWith(c.id);
    const refused = await post(ID);
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toEqual({ error: 'this comment cannot be checked now' });
    // A comment row is never altered by the route itself: the worker owns that write.
    expect(b.store.all()[0]).toEqual(c);
    const bare = build({ settings });
    expect((await bare.app.inject({ method: 'POST', url: `/moderation/comments/${c.id}/recheck`, cookies: await authed(bare, true) })).statusCode).toBe(409);
    const closed = build({ settings, commentsAdmin: undefined, commentChecks: { wake: vi.fn(), recheck, test: vi.fn(async () => 'failed' as const) } });
    expect((await closed.app.inject({ method: 'POST', url: `/moderation/comments/${c.id}/recheck`, cookies: await authed(closed, true) })).statusCode).toBe(503);
  });

  it.each(['approved', 'spam'] as const)('pages through tied timestamps for two independent admins without mutating rows (%s)', async (status) => {
    const b = build();
    const admins = [await authed(b, true), await authed(b, true, 'second-admin')];
    const rows = moderationRows(551, status);
    for (const row of [...rows].reverse()) b.store.add(row);
    b.store.add(pending());
    for (const cookies of admins) {
      const ids: string[] = [];
      for (let offset = 0; offset < rows.length; offset += 50) {
        const res = await b.app.inject({ method: 'GET', url: `/moderation/comments?status=${status}&offset=${offset}`, cookies });
        expect(res.statusCode).toBe(200);
        expect(res.headers['cache-control']).toBe('no-store');
        expect(Object.keys(res.json()).sort()).toEqual(['comments', 'hasMore']);
        expect(res.json().comments.length).toBeLessThanOrEqual(50);
        expect(res.json().hasMore).toBe(offset + 50 < rows.length);
        ids.push(...res.json().comments.map((c: AdminComment) => c.id));
      }
      expect(ids).toEqual(rows.map((c) => c.id));
      const beyond = await b.app.inject({ method: 'GET', url: `/moderation/comments?status=${status}&offset=600`, cookies });
      expect(beyond.json()).toEqual({ comments: [], hasMore: false });
    }
    expect(b.store.all()).toHaveLength(552);
  });

  it('rejects invalid offsets generically before listing, but after authorization', async () => {
    const store = memoryCommentAdminStore();
    const list = vi.spyOn(store, 'list');
    const b = build({ commentsAdmin: store });
    const admin = await authed(b, true);
    const author = await authed(b, false);
    for (const query of [
      'offset=', 'offset=-1', 'offset=1.5', 'offset=1e2', 'offset=%2B50',
      'offset=%2050', 'offset=0x32', 'offset=NaN', 'offset=Infinity',
      'offset=0&offset=50', 'offset=9007199254740942', 'offset=9007199254740992',
      'status=rejected&offset=-1', 'status=pending&status=approved',
    ]) {
      const url = '/moderation/comments?' + query;
      expect((await b.app.inject({ method: 'GET', url })).statusCode).toBe(401);
      expect((await b.app.inject({ method: 'GET', url, cookies: author })).statusCode).toBe(403);
      const res = await b.app.inject({ method: 'GET', url, cookies: admin });
      expect(res.statusCode, query).toBe(400);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.json()).toEqual({ error: query.startsWith('status=')
        ? 'status must be pending, approved or spam' : 'invalid pagination' });
    }
    expect(list).not.toHaveBeenCalled();
    const valid = await b.app.inject({ method: 'GET', url: '/moderation/comments?offset=9007199254740941', cookies: admin });
    expect(valid.statusCode).toBe(200);
    expect(list).toHaveBeenCalledWith('pending', Number.MAX_SAFE_INTEGER - 50);
  });

  it('approve flips a pending row to approved in the store; unknown id 404s', async () => {
    const b = build();
    const admin = await authed(b, true);
    const c = pending();
    b.store.add(c);
    const res = await b.app.inject({ method: 'POST', url: `/moderation/comments/${c.id}/status`, cookies: admin, payload: { status: 'approved' } });
    expect(res.statusCode).toBe(200);
    expect(b.store.all().find((x) => x.id === c.id)?.status).toBe('approved');
    expect((await b.app.inject({ method: 'POST', url: `/moderation/comments/${c.id}/status`, cookies: admin, payload: { status: 'rejected' } })).statusCode).toBe(400);
    expect((await b.app.inject({ method: 'POST', url: `/moderation/comments/${ID}/status`, cookies: admin, payload: { status: 'approved' } })).statusCode).toBe(404);
  });

  it('delete removes the row; a second delete 404s and the queue no longer lists it', async () => {
    const b = build();
    const admin = await authed(b, true);
    const c = pending();
    b.store.add(c);
    expect((await b.app.inject({ method: 'DELETE', url: `/moderation/comments/${c.id}`, cookies: admin })).statusCode).toBe(200);
    expect(b.store.all()).toEqual([]);
    expect((await b.app.inject({ method: 'DELETE', url: `/moderation/comments/${c.id}`, cookies: admin })).statusCode).toBe(404);
    expect((await b.app.inject({ method: 'GET', url: '/moderation/comments', cookies: admin })).json().comments).toEqual([]);
  });

  it('reply is inserted approved + isAuthor as a flat sibling, never pending', async () => {
    const identityStore = memorySiteIdentityStore({ ...neutralIdentity(), authorName: 'Ada' });
    const b = build({ identityStore });
    const admin = await authed(b, true, 'simon');
    const c = pending({ translationKey: 'trip-x', locale: 'en' });
    b.store.add(c);
    const res = await b.app.inject({ method: 'POST', url: `/moderation/comments/${c.id}/reply`, cookies: admin, payload: { body: 'Thanks for reading!' } });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ status: 'approved', isAuthor: true, translationKey: 'trip-x', locale: 'de', name: 'Ada', body: 'Thanks for reading!' });
    expect(res.json()).not.toHaveProperty('parentId');
    const rows = b.store.all();
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r.status === 'pending')).toHaveLength(1); // only the reader's row
    expect(rows.find((r) => r.isAuthor)?.status).toBe('approved');
    const edit = identityStore.get().identity;
    await identityStore.update(1, { ...edit, authorName: 'New author' });
    const next = await b.app.inject({ method: 'POST', url: `/moderation/comments/${c.id}/reply`, cookies: admin, payload: { body: 'Welcome again' } });
    expect(next.json().name).toBe('New author');
    expect(b.store.all().filter((row) => row.isAuthor).map((row) => row.name)).toEqual(['Ada', 'New author']);
    expect(JSON.stringify(b.store.all())).not.toContain('simon');
    // Parent gone → 404; empty body → 400.
    expect((await b.app.inject({ method: 'POST', url: `/moderation/comments/${ID}/reply`, cookies: admin, payload: { body: 'x' } })).statusCode).toBe(404);
    expect((await b.app.inject({ method: 'POST', url: `/moderation/comments/${c.id}/reply`, cookies: admin, payload: { body: '   ' } })).statusCode).toBe(400);
  });

  it.each(['de', 'en'] as const)('defaults the actual moderation reply route to %s rather than the parent locale', async (primary) => {
    const secondary = primary === 'de' ? 'en' : 'de';
    const language = memoryLanguageStore({ primary, locales: [primary, secondary] });
    const b = build({ language });
    const admin = await authed(b, true);
    const parent = pending({ locale: secondary });
    b.store.add(parent);
    const response = await b.app.inject({ method: 'POST', url: `/moderation/comments/${parent.id}/reply`,
      cookies: admin, payload: { body: 'Author response' } });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ translationKey: parent.translationKey, locale: primary, isAuthor: true, status: 'approved' });
    expect(b.store.all().find((row) => row.id === parent.id)?.locale).toBe(secondary);
    await b.app.close();
  });

  it('marking spam is a final manual decision; Not spam returns a permanently manual pending comment', async () => {
    const b = build();
    const admin = await authed(b, true);
    const c = pending({ decisionSource: 'ai', decisionReason: 'Looks bulk', aiVerdict: 'unsure', aiConfidence: 0.5, checkQueued: true });
    b.store.add(c);
    const post = (status: string) => b.app.inject({ method: 'POST', url: `/moderation/comments/${c.id}/status`, cookies: admin, payload: { status } });
    const queue = async () => (await b.app.inject({ method: 'GET', url: '/moderation/comments', cookies: admin })).json().comments;
    expect((await post('spam')).json()).toEqual({ id: c.id, status: 'spam' });
    const spam = b.store.all()[0]!;
    expect(spam).toMatchObject({
      status: 'spam', decisionSource: 'manual', decisionReason: null, aiVerdict: null, aiConfidence: null, checkQueued: false,
    });
    expect(spam.spamAt).toBeInstanceOf(Date);
    // Marking spam again is not a new entry: the retention clock keeps its start.
    expect((await post('spam')).statusCode).toBe(200);
    expect(b.store.all()[0]!.spamAt).toEqual(spam.spamAt);
    expect((await post('pending')).statusCode).toBe(200);
    const restored = b.store.all()[0]!;
    expect(restored).toMatchObject({ status: 'pending', decisionSource: 'manual', decisionReason: null, spamAt: null, checkQueued: false });
    expect(isRecheckEligible(restored)).toBe(false);
    expect((await queue())[0]).toMatchObject({ status: 'pending', decisionSource: 'manual', canRecheck: false });
    expect((await post('approved')).statusCode).toBe(200);
    expect(b.store.all()[0]).toMatchObject({ status: 'approved', decisionSource: 'manual' });
  });

  it('never marks an author reply as spam and never lets anyone answer a spam comment', async () => {
    const b = build();
    const admin = await authed(b, true);
    const parent = pending();
    const reply = pending({ isAuthor: true, status: 'approved', name: 'Simon' });
    b.store.add(parent);
    b.store.add(reply);
    const refused = await b.app.inject({ method: 'POST', url: `/moderation/comments/${reply.id}/status`, cookies: admin, payload: { status: 'spam' } });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toEqual({ error: AUTHOR_SPAM_MESSAGE });
    expect(b.store.all().find((row) => row.id === reply.id)).toEqual(reply);
    await b.app.inject({ method: 'POST', url: `/moderation/comments/${parent.id}/status`, cookies: admin, payload: { status: 'spam' } });
    const answered = await b.app.inject({ method: 'POST', url: `/moderation/comments/${parent.id}/reply`, cookies: admin, payload: { body: 'Thanks!' } });
    expect(answered.statusCode).toBe(400);
    expect(answered.json()).toEqual({ error: SPAM_REPLY_MESSAGE });
    expect(b.store.all()).toHaveLength(2);
  });

  it('bulk delete removes only the selected rows still in the status the moderator saw, never an author reply', async () => {
    const b = build();
    const admin = await authed(b, true);
    const [s1, s2, s3] = [1, 2, 3].map(() => pending({ status: 'spam' }));
    const restored = pending({ name: 'Restored by another admin' });
    const reader = pending({ status: 'approved', name: 'Approved reader' });
    const author = pending({ status: 'approved', isAuthor: true, name: 'Simon' });
    for (const row of [s1!, s2!, s3!, restored, reader, author]) b.store.add(row);
    const bulk = (status: string, ids: unknown) => b.app.inject({
      method: 'POST', url: '/moderation/comments/bulk-delete', cookies: admin, payload: { status, ids },
    });
    // The spam view showed s1, s2 and the comment another admin has since restored; one id is gone already.
    const first = await bulk('spam', [s1!.id, s2!.id, restored.id, ID, s1!.id.toUpperCase()]);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ deleted: 2, skipped: 2 });
    expect(b.store.all().map((row) => row.name).sort()).toEqual(['Approved reader', 'Reader', 'Restored by another admin', 'Simon']);
    const second = await bulk('approved', [reader.id, author.id]);
    expect(second.json()).toEqual({ deleted: 1, skipped: 1 });
    expect(b.store.all().some((row) => row.id === author.id)).toBe(true);
    expect((await bulk('spam', [reader.id])).json()).toEqual({ deleted: 0, skipped: 1 });
  });

  it('bulk delete is bounded and validated before anything is deleted, after authorization', async () => {
    const store = memoryCommentAdminStore([pending({ status: 'spam' })]);
    const removeMany = vi.spyOn(store, 'removeMany');
    const b = build({ commentsAdmin: store });
    const admin = await authed(b, true);
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `abcdef00-0000-4000-8000-${i.toString(16).padStart(12, '0')}`);
    for (const payload of [
      undefined, [], {}, { status: 'spam' }, { status: 'spam', ids: 'x' }, { status: 'spam', ids: [] },
      { status: 'spam', ids: ['not-a-uuid'] }, { status: 'spam', ids: [ID, 7] }, { status: 'spam', ids: [null] },
      { status: 'spam', ids: ids(51) }, { status: 'rejected', ids: [ID] }, { ids: [ID] }, { status: ['spam'], ids: [ID] },
    ]) {
      const res = await b.app.inject({ method: 'POST', url: '/moderation/comments/bulk-delete', cookies: admin, payload });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect(removeMany).not.toHaveBeenCalled();
    const full = await b.app.inject({ method: 'POST', url: '/moderation/comments/bulk-delete', cookies: admin, payload: { status: 'spam', ids: ids(50) } });
    expect(full.json()).toEqual({ deleted: 0, skipped: 50 });
    const closed = build({ commentsAdmin: undefined });
    const closedAdmin = await authed(closed, true);
    expect((await closed.app.inject({ method: 'POST', url: '/moderation/comments/bulk-delete', cookies: closedAdmin, payload: { status: 'spam', ids: [ID] } })).statusCode).toBe(503);
    expect((await closed.app.inject({ method: 'POST', url: '/moderation/comments/bulk-delete', cookies: closedAdmin, payload: { status: 'spam', ids: [] } })).statusCode).toBe(400);
  });

  it('answers 503 without a store, but only AFTER authz', async () => {
    const b = build({ commentsAdmin: undefined });
    expect((await b.app.inject({ method: 'GET', url: '/moderation/comments' })).statusCode).toBe(401);
    const admin = await authed(b, true);
    expect((await b.app.inject({ method: 'GET', url: '/moderation/comments', cookies: admin })).statusCode).toBe(503);
  });
});

function moderationRows(count: number, status: 'pending' | 'approved' | 'spam'): AdminComment[] {
  return Array.from({ length: count }, (_, i) => pending({
    id: `abcdef00-0000-4000-8000-${i.toString(16).padStart(12, '0')}`,
    // Ties span several page boundaries, with a timestamp boundary inside a page.
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, Math.floor(i / 123))),
    status, name: `Reader ${i}`,
  }));
}

for (const kind of ['memory', 'postgres'] as const) {
  const suite = kind === 'postgres' && !process.env.TEST_DATABASE_URL ? describe.skip : describe;
  suite(`moderation pagination contract (${kind})`, () => {
    let root: DbPool;
    let pool: DbPool;
    let store: CommentAdminStore;
    const schema = 'moderation_' + randomUUID().replaceAll('-', '');
    beforeAll(async () => {
      if (kind !== 'postgres') return;
      root = createPool(process.env.TEST_DATABASE_URL!);
      await root.query(`CREATE SCHEMA "${schema}"`);
      const url = new URL(process.env.TEST_DATABASE_URL!);
      url.searchParams.set('options', `-c search_path=${schema}`);
      pool = createPool(url.toString());
      await ensureSchema(pool);
    });
    afterAll(async () => {
      if (kind !== 'postgres') return;
      await pool?.end();
      await root?.query(`DROP SCHEMA "${schema}" CASCADE`);
      await root?.end();
    });
    beforeEach(async () => {
      if (kind === 'postgres') await pool.query('DELETE FROM comments');
      store = kind === 'memory' ? memoryCommentAdminStore() : pgCommentAdminStore(pool);
    });
    async function seed(rows: AdminComment[]) {
      if (kind === 'memory') {
        store = memoryCommentAdminStore(rows);
        return;
      }
      await pool.query(
        `INSERT INTO comments (id, translation_key, locale, name, email, body, status, is_author, created_at,
           decision_source, decision_reason, ai_verdict, ai_confidence, spam_at, check_due)
         SELECT id, "translationKey", locale, name, email, body, status, "isAuthor", "createdAt",
           "decisionSource", "decisionReason", "aiVerdict", "aiConfidence", "spamAt", CASE WHEN "checkQueued" THEN now() END
         FROM jsonb_to_recordset($1::jsonb) AS x(id uuid, "translationKey" text, locale text,
           name text, email text, body text, status text, "isAuthor" boolean, "createdAt" timestamptz,
           "decisionSource" text, "decisionReason" text, "aiVerdict" text, "aiConfidence" double precision,
           "spamAt" timestamptz, "checkQueued" boolean)`,
        [JSON.stringify(rows)],
      );
    }
    it.each(['pending', 'approved', 'spam'] as const)('traverses 551 %s rows exactly once in canonical UUID/timestamp order', async (status) => {
      const rows = moderationRows(551, status);
      // Mixed-case UUID spellings must compare as UUIDs, never locale collation.
      await seed([...rows].reverse().map((c, i) => ({ ...c, id: i % 2 ? c.id.toUpperCase() : c.id })));
      const actual: string[] = [];
      for (let offset = 0; offset < 600; offset += 50) {
        const page = await store.list(status, offset);
        expect(page.comments.length).toBeLessThanOrEqual(50);
        expect(page.hasMore).toBe(offset + 50 < rows.length);
        actual.push(...page.comments.map((c) => c.id.toLowerCase()));
      }
      expect(actual).toEqual(rows.map((c) => c.id));
      expect(new Set(actual).size).toBe(551);
      expect(await store.list(status, 600)).toEqual({ comments: [], hasMore: false });
      expect(await store.list(status === 'pending' ? 'approved' : 'pending')).toEqual({ comments: [], hasMore: false });
    });
    it.each([0, 1, 50, 51, 100])('handles an empty or exact page boundary (%s rows)', async (count) => {
      await seed(moderationRows(count, 'pending'));
      const first = await store.list('pending');
      expect(first.comments).toHaveLength(Math.min(count, 50));
      expect(first.hasMore).toBe(count > 50);
      const second = await store.list('pending', 50);
      expect(second.comments).toHaveLength(Math.max(0, count - 50));
      expect(second.hasMore).toBe(false);
    });
    it('rejects unsafe, fractional and nonnumeric offsets before querying', async () => {
      const query = kind === 'postgres' ? vi.spyOn(pool, 'query') : null;
      for (const offset of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER - 49, '50', null, {}]) {
        await expect(store.list('pending', offset as number)).rejects.toThrow('invalid pagination');
      }
      expect(query?.mock.calls ?? []).toHaveLength(0);
      query?.mockRestore();
    });
    it('restarting after boundary mutations reaches shifted rows and an externally emptied page can be left', async () => {
      const rows = moderationRows(101, 'pending');
      await seed(rows);
      expect((await store.list('pending', 50)).comments[0]?.id).toBe(rows[50]!.id);
      await store.remove(rows[49]!.id);
      await store.setStatus(rows[50]!.id, 'approved');
      const restarted = [...(await store.list('pending')).comments, ...(await store.list('pending', 50)).comments];
      expect(restarted.map((c) => c.id)).toEqual(rows.filter((_, i) => i !== 49 && i !== 50).map((c) => c.id));
      expect(await store.list('pending', 100)).toEqual({ comments: [], hasMore: false });
      expect((await store.list('pending', 50)).comments).toHaveLength(49);
    });
    it('records what decided a row, as stored, and only that the worker has a check waiting', async () => {
      const at = new Date('2026-12-01T00:00:00Z');
      await seed([
        pending({ status: 'spam', decisionSource: 'rule', decisionReason: 'Filled trap field', spamAt: at }),
        pending({ createdAt: new Date('2026-09-02T00:00:00Z'), decisionSource: 'ai', aiVerdict: 'unsure', aiConfidence: 0.55, decisionReason: 'Too short to tell' }),
        pending({ createdAt: new Date('2026-09-03T00:00:00Z'), checkQueued: true }),
      ]);
      expect((await store.list('spam')).comments[0]).toMatchObject({
        decisionSource: 'rule', decisionReason: 'Filled trap field', aiVerdict: null, aiConfidence: null, spamAt: at, checkQueued: false,
      });
      const queue = (await store.list('pending')).comments;
      expect(queue[0]).toMatchObject({ decisionSource: 'ai', aiVerdict: 'unsure', aiConfidence: 0.55, decisionReason: 'Too short to tell', spamAt: null, checkQueued: false });
      expect(queue[1]).toMatchObject({ decisionSource: null, checkQueued: true });
    });
    it('a manual status write is final: it clears every automatic fact and any queued check, and times spam entry', async () => {
      const row = pending({ decisionSource: 'ai', decisionReason: 'Looks bulk', aiVerdict: 'spam', aiConfidence: 0.7, checkQueued: true });
      await seed([row]);
      expect(await store.setStatus(row.id, 'spam')).toBe(true);
      const spam = (await store.list('spam')).comments[0]!;
      expect(spam).toMatchObject({ decisionSource: 'manual', decisionReason: null, aiVerdict: null, aiConfidence: null, checkQueued: false });
      expect(spam.spamAt).toBeInstanceOf(Date);
      expect(await store.setStatus(row.id, 'spam')).toBe(true);
      expect((await store.list('spam')).comments[0]!.spamAt).toEqual(spam.spamAt);
      expect(await store.setStatus(row.id, 'pending')).toBe(true);
      expect((await store.list('pending')).comments[0]).toMatchObject({ decisionSource: 'manual', spamAt: null, checkQueued: false });
      expect(await store.setStatus(randomUUID(), 'spam')).toBe(false);
      expect(await store.setStatus('not-a-uuid', 'spam')).toBe(false);
      expect(await store.setStatus(row.id, 'rejected')).toBe(false);
    });
    it('an author reply cannot enter Spam, and a spam comment cannot be answered', async () => {
      const reply = pending({ status: 'approved', isAuthor: true, name: 'Simon' });
      const spam = pending({ status: 'spam', createdAt: new Date('2026-09-02T00:00:00Z') });
      const live = pending({ createdAt: new Date('2026-09-03T00:00:00Z') });
      await seed([reply, spam, live]);
      await expect(store.setStatus(reply.id, 'spam')).rejects.toThrow(AUTHOR_SPAM_MESSAGE);
      expect((await store.list('approved')).comments[0]).toMatchObject({ id: reply.id, status: 'approved', decisionSource: null });
      await expect(store.replyAsAuthor(spam.id, 'Simon', 'Thanks')).rejects.toThrow(SPAM_REPLY_MESSAGE);
      expect(await store.replyAsAuthor(randomUUID(), 'Simon', 'Thanks')).toBeNull();
      expect(await store.replyAsAuthor(live.id, 'Simon', 'Thanks')).toMatchObject({ status: 'approved', isAuthor: true });
      expect((await store.list('approved')).comments).toHaveLength(2);
    });
    it('removeMany deletes only selected rows still in the expected status, never author replies, and is bounded', async () => {
      const spam = [1, 2, 3].map((i) => pending({ status: 'spam', createdAt: new Date(Date.UTC(2026, 0, i)) }));
      const restored = pending({ createdAt: new Date('2026-02-01T00:00:00Z') });
      const author = pending({ status: 'approved', isAuthor: true, createdAt: new Date('2026-02-02T00:00:00Z') });
      await seed([...spam, restored, author]);
      const selection = [spam[0]!.id.toUpperCase(), spam[1]!.id, restored.id, author.id, randomUUID()];
      expect(await store.removeMany(selection, 'spam')).toBe(2);
      expect(await store.removeMany([author.id], 'approved')).toBe(0);
      expect((await store.list('spam')).comments.map((c) => c.id)).toEqual([spam[2]!.id]);
      expect((await store.list('pending')).comments.map((c) => c.id)).toEqual([restored.id]);
      expect((await store.list('approved')).comments.map((c) => c.id)).toEqual([author.id]);
      for (const bad of [[], ['not-a-uuid'], Array.from({ length: 51 }, () => randomUUID())]) {
        await expect(store.removeMany(bad, 'spam')).rejects.toThrow(/invalid (selection|comment id)/);
      }
      expect((await store.list('spam')).comments).toHaveLength(1);
    });

    if (kind === 'postgres') {
      it.each(['delete', 'unapprove'] as const)('reaches oldest/newest through admin GET and %s takes effect on the next public GET without a build', async (action) => {
        const rows = moderationRows(551, 'approved');
        rows[550]!.translationKey = 'tk2';
        await seed(rows);
        const posts = memoryPostStore();
        for (const tk of ['tk1', 'tk2']) {
          const locale = (locale: 'de' | 'en') => ({
            locale, slug: `${tk}-${locale}`, title: 'Trip', excerpt: 'Trip', country: 'Germany',
            heroImage: { src: 'https://img.simonswanderlust.com/x', width: 1, height: 1, alt: 'Photo' },
            bodyMarkdown: 'Story', images: {},
          });
          await posts.upsertDraft({
            translationKey: tk, status: 'draft',
            shared: { date: '2026-01-01', countryCode: 'DE', region: 'europe', coordinates: { lat: 0, lng: 0 } },
            de: locale('de'), en: locale('en'),
          });
          await posts.publish(tk, await publishTokens(posts, tk));
        }
        const rebuild = vi.fn(async () => ({ ok: true, attemptId: 'unused', release: 'unused' }));
        const settings = fakeSettings();
        settings.update({ commentsEnabled: true });
        const b = build({ posts, settings, comments: pgCommentStore(pool), commentsAdmin: store,
          builder: { ...idleBuildState, build: rebuild, hasRelease: () => true, quiesce: async () => {} } });
        const admin = await authed(b, true);
        try {
          const first = (await b.app.inject({ method: 'GET', url: '/moderation/comments?status=approved', cookies: admin })).json();
          const last = (await b.app.inject({ method: 'GET', url: '/moderation/comments?status=approved&offset=550', cookies: admin })).json();
          expect(first.comments[0].id).toBe(rows[0]!.id);
          expect(last.comments[0].id).toBe(rows[550]!.id);
          expect(last.hasMore).toBe(false);
          for (const target of [rows[0]!, rows[550]!]) {
            const url = '/comments?tk=' + target.translationKey;
            const before = (await b.app.inject({ method: 'GET', url })).json();
            expect(before).toMatchObject({ enabled: true });
            expect(before.comments.length).toBeLessThanOrEqual(500);
            expect(before.comments.some((c: { id: string }) => c.id === target.id)).toBe(true);
            expect(Object.keys(before.comments[0]).sort()).toEqual(['authorName', 'body', 'createdAt', 'id', 'isAuthor', 'postedLocale']);
            const result = await b.app.inject(action === 'delete'
              ? { method: 'DELETE', url: `/moderation/comments/${target.id}`, cookies: admin }
              : { method: 'POST', url: `/moderation/comments/${target.id}/status`, cookies: admin, payload: { status: 'pending' } });
            expect(result.statusCode).toBe(200);
            const after = (await b.app.inject({ method: 'GET', url })).json();
            expect(after.comments.some((c: { id: string }) => c.id === target.id)).toBe(false);
          }
          expect(rebuild).not.toHaveBeenCalled();
        } finally { await b.app.close(); }
      });
    }
  });
}
describe('withPublicLocaleMetadata batching', () => {
  it('prefers getPublishedLocalesBatch when provided instead of N+1 queries', async () => {
    const rows = [
      { id: '1', translationKey: 'tk1', locale: 'de' as const, name: 'A', email: null, body: 'hi', status: 'pending' as const, isAuthor: false, createdAt: new Date() },
      { id: '2', translationKey: 'tk2', locale: 'en' as const, name: 'B', email: null, body: 'hi', status: 'pending' as const, isAuthor: false, createdAt: new Date() },
    ];
    const single = vi.fn(async () => []);
    const batch = vi.fn(async () => new Map([['tk1', ['de' as const]], ['tk2', ['de' as const]]]));
    const out = await withPublicLocaleMetadata(rows, { getPublishedLocales: single, getPublishedLocalesBatch: batch });
    expect(batch).toHaveBeenCalledTimes(1);
    expect(single).not.toHaveBeenCalled();
    expect(out.map((r) => r.publicLocale)).toEqual([true, false]);
  });
  it('looks each unique key up once, in the batch or per key, and skips empty input', async () => {
    const keys = ['tk1', 'tk1', 'tk2'];
    const batch = vi.fn(async (list: readonly string[]) => new Map(list.map((key) => [key, ['de' as const]])));
    expect([...(await publishedLocalesFor({ getPublishedLocales: vi.fn(async () => []), getPublishedLocalesBatch: batch }, keys)).keys()]).toEqual(['tk1', 'tk2']);
    expect(batch).toHaveBeenCalledExactlyOnceWith(['tk1', 'tk2']);
    const single = vi.fn(async () => ['en' as const]);
    const viaSingle = await publishedLocalesFor({ getPublishedLocales: single }, keys);
    expect(single).toHaveBeenCalledTimes(2); expect(viaSingle.get('tk2')).toEqual(['en']);
    await publishedLocalesFor({ getPublishedLocales: single, getPublishedLocalesBatch: batch }, []);
    expect(batch).toHaveBeenCalledTimes(1);
  });
});
describe('site identity administration', () => {
  it('allows only admins to change portraits, checks the configured path and preserves unchanged restored entries', async () => {
    const base = 'https://images.example/library';
    const restored = { src: 'https://old.example/library/photos/author', alt: 'Author', width: 640, height: 960 };
    const language = memoryLanguageStore({ primary: 'en', locales: ['en'] });
    const identityStore = memorySiteIdentityStore({ ...neutralIdentity(), aboutPortrait: { en: restored, de: restored } }, language);
    const b = build({ identityStore, language, baseUrl: base + '/' });
    try {
      const admin = await authed(b, true), author = await authed(b, false);
      const hosted = { ...restored, src: `${base}/photos/new` };
      const save = (revision: number, aboutPortrait: object, cookies = admin) => b.app.inject({
        method: 'PUT', url: '/settings/identity', cookies,
        payload: { revision, identity: { ...neutralIdentity(), siteName: 'Updated', aboutPortrait } },
      });
      expect((await save(1, { en: hosted }, author)).statusCode).toBe(403);
      expect((await save(1, { en: { ...restored, alt: ' Author ' } })).statusCode).toBe(200);
      for (const changed of [
        { ...restored, alt: 'Changed' }, { ...restored, src: 'https://third.example/library/author' },
        { ...restored, src: 'https://images.example/library-other/author' },
        { ...restored, src: `${base}/${'a/'.repeat(9)}photo` },
      ]) {
        const refused = await save(2, { en: changed });
        expect(refused.statusCode).toBe(400);
        expect(refused.json()).toMatchObject({ code: 'invalid_identity', field: 'aboutPortrait.en' });
      }
      expect((await save(2, { de: hosted })).statusCode).toBe(400);
      expect((await save(2, { en: hosted })).statusCode).toBe(200);
      expect(identityStore.get().identity.aboutPortrait).toEqual({ de: restored, en: hosted });
      expect((await save(3, {})).statusCode).toBe(200);
      expect((await save(3, { en: hosted })).statusCode).toBe(409);
      expect(identityStore.get().identity.aboutPortrait).toEqual({ de: restored });
    } finally { await b.app.close(); }
  });
  it('checks both actual image roles on save, then exposes normalized canonical and clearing immediately', async () => {
    const identityStore = memorySiteIdentityStore();
    const b = build({ identityStore, baseUrl: 'https://cdn.example/assets', imgHost: 'IMAGES.example:443' });
    const cookies = await authed(b, true);
    try {
      for (const canonicalOrigin of ['https://cdn.example', 'https://images.example/', 'https://user@blog.example']) {
        const response = await b.app.inject({ method: 'PUT', url: '/settings/identity', cookies,
          payload: { revision: 1, identity: { ...neutralIdentity(), canonicalOrigin } } });
        expect(response.statusCode).toBe(400);
        expect(response.json()).toMatchObject({ code: 'invalid_identity', field: 'canonicalOrigin' });
        expect(identityStore.get().revision).toBe(1);
      }
      const response = await b.app.inject({ method: 'PUT', url: '/settings/identity', cookies,
        payload: { revision: 1, identity: { ...neutralIdentity(), canonicalOrigin: 'https://BÜCHER.example:443/' } } });
      expect(response.statusCode).toBe(200);
      const current = await b.app.inject({ url: '/settings/identity', cookies });
      expect(current.json().identity.canonicalOrigin).toBe('https://xn--bcher-kva.example');
      expect((await b.app.inject({ url: '/admin/editor-image-copy.js' })).body).toContain('"canonicalOrigin":"https://xn--bcher-kva.example"');
      const cleared = await b.app.inject({ method: 'PUT', url: '/settings/identity', cookies,
        payload: { revision: 2, identity: neutralIdentity() } });
      expect(cleared.statusCode).toBe(200);
      expect(identityStore.get().identity.canonicalOrigin).toBeNull();
    } finally { await b.app.close(); }
  });
  it('requires admin authorization, returns no-store even on refusals, and never builds on save', async () => {
    let builds = 0;
    const identityStore = memorySiteIdentityStore({ ...neutralIdentity(), canonicalOrigin: 'https://blog.example' });
    const b = build({ identityStore, builder: { ...idleBuildState, build: async () => { builds++; return { ok: true, attemptId: 'r', release: 'r' }; }, hasRelease: () => true, quiesce: async () => {} } });
    const author = await authed(b, false);
    const admin = await authed(b, true);
    const edit = identityStore.get().identity;
    for (const method of ['GET', 'PUT'] as const) {
      for (const [cookies, status] of [[undefined, 401], [author, 403]] as const) {
        const response = await b.app.inject({ method, url: '/settings/identity', cookies, ...(method === 'PUT' ? { payload: { revision: 1, identity: edit } } : {}) });
        expect(response.statusCode).toBe(status);
        expect(response.headers['cache-control']).toBe('no-store');
      }
    }
    const before = await b.app.inject({ url: '/settings/identity', cookies: admin });
    expect(before.json()).toMatchObject({ revision: 1, savedAt: null, seedSource: 'neutral', locales: ['de', 'en'] });
    const save = await b.app.inject({ method: 'PUT', url: '/settings/identity', cookies: admin, payload: { revision: 1, identity: { ...edit, siteName: ' New journal ', tagline: { en: 'Travels' } } } });
    expect(save.statusCode).toBe(200);
    expect(save.headers['cache-control']).toBe('no-store');
    expect(save.json()).toMatchObject({ revision: 2, savedAt: expect.any(String), takesEffect: 'next_build' });
    expect(identityStore.get().identity).toMatchObject({ siteName: 'New journal', canonicalOrigin: 'https://blog.example', tagline: { en: 'Travels' } });
    expect(builds).toBe(0);
    const stale = await b.app.inject({ method: 'PUT', url: '/settings/identity', cookies: admin, payload: { revision: 1, identity: edit } });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toEqual({ code: 'identity_conflict' });
    expect(identityStore.get().identity.siteName).toBe('New journal');
    await b.app.close();
  });

  it('refuses malformed identity values without echoing input or changing cache', async () => {
    const identityStore = memorySiteIdentityStore();
    const b = build({ identityStore });
    const admin = await authed(b, true);
    const edit = identityStore.get().identity;
    for (const partial of [
      { siteName: 'private-input'.repeat(10) }, { socialLinks: [{ label: 'Profile', url: 'javascript:private-input' }] },
      { tagline: { 'private-input': 'private-input' } }, { canonicalOrigin: 'https://private-input.example/path' }, { authorName: null },
      { siteName: '\tprivate-input' }, { siteName: 'private-input\n' }, { authorName: 'private\u0000-input' },
      { tagline: { en: '\rprivate-input' } }, { aboutRole: { de: 'private-input\u202e' } },
      { aboutGear: { en: 'private-input\u200b' } }, { studioDescriptor: { de: 'private-input\t' } },
      { socialLinks: [{ label: '\nprivate-input', url: 'https://example.com' }] },
    ]) {
      const response = await b.app.inject({ method: 'PUT', url: '/settings/identity', cookies: admin, payload: { revision: 1, identity: { ...edit, ...partial } } });
      expect(response.statusCode).toBe(400);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.json()).toMatchObject({ code: 'invalid_identity' });
      expect(response.body).not.toContain('private-input');
      expect(identityStore.get().revision).toBe(1);
    }
    await b.app.close();
  });

  it('serves only the public cached chrome subset without authentication or database reads', async () => {
    const identityStore = memorySiteIdentityStore({ ...neutralIdentity(), siteName: '</script><img onerror=alert(1)>', authorName: 'Not in chrome', studioDescriptor: { en: 'Studio' }, socialLinks: [{ label: 'Private to chrome', url: 'https://example.com' }] });
    const b = build({ identityStore });
    const response = await b.app.inject({ url: '/admin/editor-image-copy.js' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const line = response.body.split('\n').find((entry) => entry.startsWith('window.SiteIdentity = '))!;
    const exposed = JSON.parse(line.slice('window.SiteIdentity = '.length, -1));
    expect(exposed).toEqual({ siteName: '</script><img onerror=alert(1)>', studioDescriptor: { en: 'Studio' }, canonicalOrigin: null });
    expect(exposed).not.toHaveProperty('authorName');
    expect(exposed).not.toHaveProperty('socialLinks');
    await b.app.close();
  });
});
