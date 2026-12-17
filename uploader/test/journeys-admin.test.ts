import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildServer, type ServerConfig } from '../src/server.js';
import { memoryJourneyStore, type JourneyDraft } from '../src/journeys.js';
import { memoryPostStore } from '../src/posts.js';
import { memoryPageStore } from '../src/pages.js';
import { emptyMediaExif } from '../src/exif.js';
import { memoryMediaStore } from '../src/media-store.js';
import { memoryUserStore } from '../src/users.js';
import { memorySessionStore } from '../src/sessions.js';
import { memorySecretsStore } from '../src/secrets.js';
import { memorySiteIdentityStore } from '../src/site-identity.js';
import { createWorkLock } from '../src/work-lock.js';
import { defaultSettings, validate } from '../src/settings.js';
import { TEST_TRUST } from './trusted-proxy-fixture.js';
import type { BuildOutcome } from '../src/build.js';
import { buildFailureMessage } from '../src/build-state.js';
import { idleBuildState } from './build-fixture.js';
import { createUploadService } from '../src/upload-service.js';
import { memoryUploadReceiptStore } from '../src/upload-receipts.js';

const release = '1793000000000-1-0001';
const successfulBuild: BuildOutcome = { ok: true, attemptId: release, release, liveRelease: release };
const failedBuild: BuildOutcome = { ok: false, attemptId: '1793000001000-1-0002', liveRelease: release,
  code: 'build_failed', error: 'private database hostname', cause: new Error('private database hostname') };

const imageBase = 'https://images.example';
const disposers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const dispose of disposers.splice(0)) await dispose(); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'journey-admin-'));
  const posts = memoryPostStore(); const media = memoryMediaStore({ baseUrl: imageBase });
  const journeys = memoryJourneyStore(posts, posts.language, media, imageBase);
  const users = memoryUserStore(), sessions = memorySessionStore();
  const author = await users.create({ username: 'journey-author', password: 'password123456', isAdmin: false });
  const admin = await users.create({ username: 'journey-admin', password: 'password123456', isAdmin: true });
  const cookies = { author: { sid: await sessions.create(author.id, 60_000) }, admin: { sid: await sessions.create(admin.id, 60_000) } };
  let settings = defaultSettings(), writable = true;
  const build = vi.fn(async (): Promise<BuildOutcome> => successfulBuild);
  const config: ServerConfig = {
    trustProxy: TEST_TRUST, storageDir: root, siteDir: join(root, 'site'), backupDir: join(root, 'backup'), baseUrl: imageBase, imgHost: 'images.example',
    users, sessions, posts, pages: memoryPageStore(posts.language), media, journeys, secrets: memorySecretsStore(), isWritable: () => writable,
    identityStore: memorySiteIdentityStore(), workLock: createWorkLock(),
    settings: { get: () => settings, update: patch => { settings = validate({ ...settings, ...patch }); return settings; } },
    builder: { ...idleBuildState, build, hasRelease: () => true, quiesce: async () => {} }, dbCheck: async () => {},
    dbBackup: { dir: root, runNow: async () => ({}), running: () => false, state: () => ({}), sweepTempFiles: () => [], list: () => [], listImageArchives: () => [], listRouteArchives: () => [], quiesce: async () => {} },
    encodeQueue: { withAdmission: (_key, operation) => operation(), availableCapacity: () => 100, onCapacity: () => () => {},
      enqueue() {}, isActive: () => false, recover: async () => 0, drain: async () => {}, idle: async () => {}, quiesce: async () => {}, stats: () => ({ pending: 0, running: 0 }) },
  };
  config.uploads = createUploadService({ receipts: memoryUploadReceiptStore(), media, queue: config.encodeQueue,
    storageDir: root, baseUrl: imageBase, settings: config.settings, isWritable: () => writable });
  const app = buildServer(config);
  disposers.push(async () => { await config.uploads!.quiesce(); await app.close(); await rm(root, { recursive: true, force: true }); });
  const keys: string[] = [];
  for (let i = 0; i < 3; i++) {
    const loc = (locale: 'de' | 'en') => ({ locale, slug: locale + '-story-' + i, title: 'Story ' + i, excerpt: '', country: 'X', bodyMarkdown: '', images: {}, heroImage: { src: imageBase + '/hero', width: 640, height: 400, alt: 'Landscape' } });
    const post = await posts.upsertDraft({ translationKey: '', status: 'draft', shared: { date: '2026-01-01', countryCode: 'DE', region: 'europe', coordinates: { lat: 1, lng: 1 } }, de: loc('de'), en: loc('en') }); keys.push(post.translationKey);
  }
  await media.upsert({ key: 'hero', width: 640, height: 400, origBytes: 1, status: 'ready',
    exif: emptyMediaExif(), uploadedBy: null });
  const locale = { title: 'Journey', slug: 'journey', intro: 'A plain intro', heroImage: { src: imageBase + '/hero', width: 640, height: 400, alt: 'Landscape', focus: { x: 20, y: 80 } }, omitted: false };
  const draft: JourneyDraft = { de: structuredClone(locale), en: structuredClone(locale), members: keys };
  return { app, journeys, posts, media, cookies, draft, build, fence() { writable = false; } };
}

describe('journey admin boundary and ownership', () => {
  it('enforces the complete role matrix before UUID validation', async () => {
    const f = await fixture();
    for (const [method, url] of [['GET', '/journey-admin'], ['GET', '/journey-admin/not-uuid'], ['POST', '/journey-admin'], ['PUT', '/journey-admin/not-uuid'], ['POST', '/journey-admin/not-uuid/publish'], ['POST', '/journey-admin/not-uuid/unpublish'], ['DELETE', '/journey-admin/not-uuid']] as const) {
      expect((await f.app.inject({ method, url })).statusCode).toBe(401);
    }
    for (const [method, url] of [['POST', '/journey-admin/not-uuid/publish'], ['POST', '/journey-admin/not-uuid/unpublish'], ['DELETE', '/journey-admin/not-uuid']] as const) {
      expect((await f.app.inject({ method, url, cookies: f.cookies.author })).statusCode).toBe(403);
      expect((await f.app.inject({ method, url, cookies: f.cookies.admin })).statusCode).toBe(404);
    }
    const created = await f.app.inject({ method: 'POST', url: '/journey-admin', cookies: f.cookies.author, payload: f.draft }); expect(created.statusCode).toBe(201);
    const row = created.json(); expect((await f.app.inject({ method: 'GET', url: '/journey-admin/' + row.id, cookies: f.cookies.author })).statusCode).toBe(200);
    const saved = await f.app.inject({ method: 'PUT', url: '/journey-admin/' + row.id, cookies: f.cookies.author, payload: { ...f.draft, members: [...f.draft.members].reverse(), baseUpdatedAt: row.updatedAt } });
    expect(saved.statusCode).toBe(200); expect(saved.json().members).toEqual([...f.draft.members].reverse()); expect(saved.json().updatedAt).not.toBe(row.updatedAt); expect(f.build).not.toHaveBeenCalled();
    expect((await f.app.inject({ method: 'PUT', url: '/journey-admin/' + row.id, cookies: f.cookies.author, payload: { ...f.draft, baseUpdatedAt: row.updatedAt } })).json().code).toBe('conflict');
    expect((await f.app.inject({ method: 'GET', url: '/journey-admin?member=' + f.draft.members[0], cookies: f.cookies.author })).json().id).toBe(row.id);
  });
  it('rejects client history, unknown fields, invalid tokens, duplicate/unknown members and bodies over 64 KiB', async () => {
    const f = await fixture();
    for (const payload of [{ ...f.draft, status: 'published' }, { ...f.draft, de: { ...f.draft.de, publishedAt: null } }, { ...f.draft, members: ['unknown'] }, { ...f.draft, members: [f.draft.members[0], f.draft.members[0]] }]) {
      expect((await f.app.inject({ method: 'POST', url: '/journey-admin', cookies: f.cookies.author, payload })).statusCode).toBe(400);
    }
    expect((await f.app.inject({ method: 'POST', url: '/journey-admin', cookies: f.cookies.author, payload: { ...f.draft, junk: 'x'.repeat(65536) } })).statusCode).toBe(413);
    const row = await f.journeys.create(f.draft);
    for (const baseUpdatedAt of [null, '', '2026-01-01', '2026-02-30T00:00:00.000Z']) expect((await f.app.inject({ method: 'POST', url: `/journey-admin/${row.id}/publish`, cookies: f.cookies.admin, payload: { baseUpdatedAt } })).statusCode).toBe(400);
    expect(f.build).not.toHaveBeenCalled();
  });
  it('commits before awaiting one builder and returns the persisted token on failed builds without raw errors', async () => {
    const f = await fixture(); const row = await f.journeys.create(f.draft);
    const barrier = Promise.withResolvers<BuildOutcome>();
    f.build.mockImplementation(async () => { expect((await f.journeys.get(row.id))?.status).toBe('published'); return barrier.promise; });
    const publishing = f.app.inject({ method: 'POST', url: `/journey-admin/${row.id}/publish`, cookies: f.cookies.admin, payload: { baseUpdatedAt: row.updatedAt.toISOString() } });
    await vi.waitFor(() => expect(f.build).toHaveBeenCalledOnce()); barrier.resolve(failedBuild);
    const failed = await publishing;
    expect(failed.statusCode).toBe(200);
    expect(Object.keys(failed.json()).sort()).toEqual(['build', 'saved']);
    expect(failed.json().build).toEqual({ ok: false, attemptId: failedBuild.attemptId, liveRelease: release,
      code: 'build_failed', error: buildFailureMessage('build_failed') });
    expect(failed.body).not.toContain('private database');
    expect(failed.json().saved.status).toBe('published');
    expect(failed.json().saved.updatedAt).toBe((await f.journeys.get(row.id))?.updatedAt.toISOString());
    f.build.mockResolvedValueOnce({ ...failedBuild, code: 'build_timeout', liveRelease: null });
    const unpublish = await f.app.inject({ method: 'POST', url: `/journey-admin/${row.id}/unpublish`, cookies: f.cookies.admin });
    expect(unpublish.statusCode).toBe(200);
    expect(unpublish.json().build).toEqual({ ok: false, attemptId: failedBuild.attemptId, liveRelease: null,
      code: 'build_timeout', error: buildFailureMessage('build_timeout') });
    expect(unpublish.body).not.toContain('private database');
    expect(unpublish.json().saved.status).toBe('draft');
    expect(unpublish.json().saved.updatedAt).toBe((await f.journeys.get(row.id))?.updatedAt.toISOString());
  });
  it('requires a replacement hero even after unpublishing retains the journey snapshot', async () => {
    const f = await fixture();
    const draft = structuredClone(f.draft);
    await f.media.upsert({ key: 'original', width: 640, height: 400, origBytes: 1, status: 'ready',
      exif: emptyMediaExif(), uploadedBy: null });
    draft.de.heroImage!.src = imageBase + '/original';
    let row = await f.journeys.create(draft);
    row = await f.journeys.publish(row.id, row.updatedAt);
    row = await f.journeys.save(row.id, f.draft, row.updatedAt);
    for (const published of [true, false]) {
      if (!published) await f.journeys.unpublish(row.id);
      const refusal = await f.app.inject({ method: 'DELETE', url: '/media/items/original', cookies: f.cookies.admin });
      expect(refusal.statusCode).toBe(409);
      expect(refusal.json().usedIn).toEqual([{ kind: 'journey', key: row.id, title: 'Journey', working: false, published }]);
      expect(refusal.json().error).toContain(published ? 'published journey snapshot' : 'retained journey snapshot');
      expect(refusal.json().error).toMatch(/republish the journey with a different hero photo/);
      expect(refusal.json().error).not.toMatch(/or unpublish/);
    }
    await f.journeys.publish(row.id, (await f.journeys.get(row.id))!.updatedAt);
    const usage = await f.app.inject({ method: 'GET', url: '/media/items/original', cookies: f.cookies.admin });
    expect(usage.json().usedIn).toEqual([]);
  });

  it('protects working and retained heroes and deletes a published journey without changing any story', async () => {
    const f = await fixture(); let row = await f.journeys.create(f.draft); row = await f.journeys.publish(row.id, row.updatedAt);
    const before = await Promise.all(f.draft.members.map(key => f.posts.get(key)));
    const copy = structuredClone(f.draft); copy.de.heroImage = copy.en.heroImage = null; row = await f.journeys.save(row.id, copy, row.updatedAt);
    const usage = await f.app.inject({ method: 'GET', url: '/media/items/hero', cookies: f.cookies.author });
    expect(usage.json().usedIn).toContainEqual({ kind: 'journey', key: row.id, title: 'Journey', published: true, working: false });
    expect((await f.app.inject({ method: 'DELETE', url: '/media/items/hero', cookies: f.cookies.admin })).statusCode).toBe(409);
    const deleted = await f.app.inject({ method: 'DELETE', url: '/journey-admin/' + row.id, cookies: f.cookies.admin });
    expect(deleted.statusCode).toBe(200); expect(deleted.json()).toMatchObject({ deleted: true, build: successfulBuild });
    expect(deleted.json()).not.toHaveProperty('persisted'); expect(f.build).toHaveBeenCalledOnce();
    expect(await Promise.all(f.draft.members.map(key => f.posts.get(key)))).toEqual(before);
  });
  it.each([false, true])('acknowledges deletion without inventing a build (published=%s)', async (published) => {
    const f = await fixture(); let row = await f.journeys.create(f.draft);
    if (published) row = await f.journeys.publish(row.id, row.updatedAt);
    f.build.mockResolvedValue(failedBuild);
    const response = await f.app.inject({ method: 'DELETE', url: '/journey-admin/' + row.id, cookies: f.cookies.admin });
    expect(response.statusCode).toBe(200); expect(response.json().deleted).toBe(true);
    expect(response.body).not.toContain('private database');
    expect(await f.journeys.get(row.id)).toBeNull();
    if (published) {
      expect(response.json().build).toEqual({ ok: false, attemptId: failedBuild.attemptId, liveRelease: release,
        code: 'build_failed', error: buildFailureMessage('build_failed') });
      expect(f.build).toHaveBeenCalledOnce();
    } else {
      expect(response.json()).not.toHaveProperty('build');
      expect(f.build).not.toHaveBeenCalled();
    }
    expect((await f.app.inject({ method: 'DELETE', url: '/journey-admin/' + row.id, cookies: f.cookies.admin })).statusCode).toBe(404);
    expect(f.build).toHaveBeenCalledTimes(published ? 1 : 0);
  });
  it('lists each journey with its per-locale omission so the catalogue can tell an omitted translation from a written one', async () => {
    const f = await fixture();
    const bilingual = await f.journeys.create(f.draft);
    const germanOnly = await f.journeys.create({ ...structuredClone(f.draft), de: { ...structuredClone(f.draft.de), slug: 'nur-deutsch' },
      en: { ...structuredClone(f.draft.en), title: 'Kept but not requested', slug: 'kept', omitted: true }, members: [] });
    const listed = await f.app.inject({ method: 'GET', url: '/journey-admin', cookies: f.cookies.author });
    expect(listed.statusCode).toBe(200);
    interface ListedJourney { id: string; titles: { de: string; en: string }; omitted: { de: boolean; en: boolean } }
    const { journeys: rows } = listed.json<{ journeys: ListedJourney[] }>();
    expect(rows.find((row) => row.id === bilingual.id)).toMatchObject({ omitted: { de: false, en: false } });
    expect(rows.find((row) => row.id === germanOnly.id)).toMatchObject({ titles: { en: 'Kept but not requested' }, omitted: { de: false, en: true } });
  });
  it('fences every mutating route and quiesces an admitted rebuild', async () => {
    const f = await fixture(); const row = await f.journeys.create(f.draft);
    const barrier = Promise.withResolvers<BuildOutcome>(); f.build.mockImplementation(() => barrier.promise);
    const publishing = f.app.inject({ method: 'POST', url: `/journey-admin/${row.id}/publish`, cookies: f.cookies.admin, payload: { baseUpdatedAt: row.updatedAt.toISOString() } });
    await vi.waitFor(() => expect(f.build).toHaveBeenCalledOnce()); let drained = false; const quiescing = f.app.quiesceMutations().then(() => { drained = true; });
    expect(drained).toBe(false); f.fence();
    for (const [method, url] of [['POST', '/journey-admin'], ['PUT', '/journey-admin/' + row.id], ['POST', `/journey-admin/${row.id}/publish`], ['POST', `/journey-admin/${row.id}/unpublish`], ['DELETE', '/journey-admin/' + row.id]] as const) expect((await f.app.inject({ method, url, cookies: f.cookies.admin })).statusCode).toBe(503);
    barrier.resolve(successfulBuild); await publishing; await quiescing; expect(drained).toBe(true);
  });
});

describe('journey admin list lookups', () => {
  async function counts(f: Awaited<ReturnType<typeof fixture>>) {
    const modeReads = vi.spyOn(f.posts.language, 'get');
    const batch = vi.spyOn(f.posts, 'getPublishedLocalesBatch').mockImplementation(async keys => new Map(keys.map(key => [key, ['de' as const, 'en' as const]]))); const single = vi.spyOn(f.posts, 'getPublishedLocales').mockResolvedValue(['de', 'en']);
    const res = await f.app.inject({ method: 'GET', url: '/journey-admin', cookies: f.cookies.author });
    expect(res.statusCode).toBe(200);
    return { body: res.json().journeys as { id: string; status: string; live: { de: boolean; en: boolean } }[], modeReads: modeReads.mock.calls.length, batch, single };
  }
  it('reads the language mode once and published locales once for the whole listing', async () => {
    const f = await fixture(); const [a, b, c] = f.draft.members as [string, string, string];
    const loc = (n: number) => ({ ...f.draft.de, slug: 'journey-' + n });
    const first = await f.journeys.create({ de: loc(1), en: loc(1), members: [a] });
    const second = await f.journeys.create({ de: loc(2), en: loc(2), members: [b] });
    await f.journeys.create({ de: loc(3), en: loc(3), members: [c] });
    await f.journeys.publish(first.id, first.updatedAt); await f.journeys.publish(second.id, second.updatedAt);
    const seen = await counts(f);
    expect(seen.body).toHaveLength(3);
    expect(seen.body.filter(row => row.status === 'published').every(row => row.live.de)).toBe(true);
    expect(seen.modeReads).toBe(1);
    expect(seen.batch).toHaveBeenCalledTimes(1);
    expect([...seen.batch.mock.calls[0]![0]].sort()).toEqual([a, b].sort());
    expect(seen.single).not.toHaveBeenCalled();
  });
  it('reads no published locales for an empty or draft-only listing', async () => {
    const f = await fixture();
    const empty = await counts(f);
    expect(empty.body).toEqual([]); expect(empty.modeReads).toBeLessThanOrEqual(1); expect(empty.batch).not.toHaveBeenCalled(); expect(empty.single).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    const [a, b] = f.draft.members as [string, string];
    await f.journeys.create({ ...f.draft, members: [a] }); await f.journeys.create({ de: { ...f.draft.de, slug: 'other' }, en: { ...f.draft.en, slug: 'other' }, members: [b] });
    const drafts = await counts(f);
    expect(drafts.body).toHaveLength(2); expect(drafts.modeReads).toBe(1); expect(drafts.batch).not.toHaveBeenCalled(); expect(drafts.single).not.toHaveBeenCalled();
  });
  it('uses the per-key fallback when the store has no batch method', async () => {
    const f = await fixture(); const [a, b] = f.draft.members as [string, string];
    const row = await f.journeys.create({ ...f.draft, members: [a, b] }); await f.journeys.publish(row.id, row.updatedAt);
    Object.defineProperty(f.posts, 'getPublishedLocalesBatch', { value: undefined });
    const single = vi.spyOn(f.posts, 'getPublishedLocales').mockResolvedValue(['de', 'en']);
    const res = await f.app.inject({ method: 'GET', url: '/journey-admin', cookies: f.cookies.author });
    expect(res.json().journeys[0].live).toEqual({ de: true, en: true }); expect(single).toHaveBeenCalledTimes(2);
  });
});
