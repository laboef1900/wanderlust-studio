import { createHmac, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeReleaseManifest } from '../../site/src/lib/publication-manifest.js';
import type { AnalyticsStore, PageView, Statistics } from '../src/analytics.js';
import { countryLookup } from '../src/analytics-input.js';
import { buildRoutesFixture } from './build-routes-fixture.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

const ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
const origin = 'http://blog.test';
const headers = { host: 'blog.test', origin, 'content-type': 'text/plain;charset=UTF-8', 'user-agent': ua };
const daily = [{ day: '2026-12-24', views: 3, visitors: 2 }];
const report: Statistics = { current: daily[0]!, previous: { views: 0, visitors: 0 }, daily,
  traffic: { since: '2026-12-24', current: { views: 7, storyViews: 3, missing: 1 }, previous: { views: 0, storyViews: 0, missing: 0 },
    daily: [{ day: '2026-12-24', views: 7, missing: 1 }], stories: [], journeys: [], destinations: [], languages: [], comparable: false },
  stories: [], sources: [], countries: [], devices: [], broken: [] };

async function setup(isWritable = () => true) {
  const salt = randomBytes(32);
  const events: Array<PageView & { id: Buffer }> = [];
  const missing: string[] = [];
  const store: AnalyticsStore = {
    countTraffic: vi.fn(async () => {}),
    view: async (event, visitor) => { events.push({ ...event, id: visitor(salt) }); },
    missing: async path => { missing.push(path); },
    report: vi.fn(async () => report), maintain: vi.fn(),
  };
  let first = true;
  const fixture = await buildRoutesFixture(cleanup, { analytics: store, isWritable, runBuild: async (root, manifest) => {
    await mkdir(join(root, 'en', 'alps'), { recursive: true });
    await writeFile(join(root, 'index.html'), '<html data-site-primary="de" data-site-locales="de,en"></html>');
    await writeFile(join(root, '404.html'), '<html>Not found</html>');
    for (const path of ['en/journeys/alps', 'reiseziele/europa']) {
      await mkdir(join(root, path), { recursive: true });
      await writeFile(join(root, path, 'index.html'), '<html></html>');
    }
    await writeFile(join(root, 'en', 'alps', 'index.html'), '<html></html>');
    if (first) {
      await mkdir(join(root, 'alpen'));
      await writeFile(join(root, 'alpen', 'index.html'), '<html></html>');
    }
    await writeReleaseManifest([
      { translationKey: 'mountains', locale: 'de', slug: 'alpen', digest: '0'.repeat(64), gallery: [] },
      { translationKey: 'mountains', locale: 'en', slug: 'alps', digest: '1'.repeat(64), gallery: [] },
    ], manifest);
    first = false;
  } });
  const { app, cookies, builder } = fixture;
  expect((await builder.build('rebuild')).ok).toBe(true);
  const setting = async (analyticsEnabled: unknown) => app.inject({ method: 'POST', url: '/settings', cookies, payload: { analyticsEnabled } });
  const script = async () => (await app.inject({ url: '/api/analytics.js', headers })).body;
  expect(await script()).toBe('');
  expect((await setting(true)).json().analyticsEnabled).toBe(true);
  async function post(payload: unknown, options: { headers?: Record<string, string>; missing?: boolean; remote?: string; cookies?: { sid: string } } = {}) {
    const res = await app.inject({ method: 'POST', url: options.missing ? '/api/analytics/404' : '/api/analytics',
      remoteAddress: options.remote ?? '127.0.0.1', headers: { ...headers, ...options.headers }, cookies: options.cookies,
      payload: typeof payload === 'string' ? payload : JSON.stringify(payload) });
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect(res.headers['set-cookie']).toBeUndefined();
  }
  return { ...fixture, store, events, missing, salt, post, setting, script };
}

describe('public analytics', () => {
  it('counts only delivered public HTML without waiting for consent or retaining missing paths', async () => {
    const { app, cookies, store, events, missing, setting } = await setup();
    const get = (url: string, extra: Record<string, string> = {}) =>
      app.inject({ url, headers: { ...headers, accept: 'text/html', ...extra } });
    const flush = () => app.inject({ url: '/api/statistics?range=7d', cookies });
    await setting(false);
    await get('/');
    await setting(true);
    const excluded: Record<string, string>[] = [{ dnt: '1' }, { 'sec-gpc': '1' }, { purpose: 'prefetch' },
      { 'sec-purpose': 'prefetch;prerender' }, { 'user-agent': 'Googlebot/2.1' }, { 'user-agent': '' },
      { 'sec-fetch-dest': 'image' }, { host: 'images.test' }];
    for (const h of excluded) {
      await get('/', h);
      await get('/not-here/', h);
    }
    await app.inject({ url: '/', headers, cookies });
    await app.inject({ url: '/', headers, method: 'HEAD' });
    for (const url of ['/admin/', '/login', '/health', '/preview/', '/api/unknown', '/rss.xml', '/image.jpg', '/?preview=1', '/en/alps', '/404.html']) await get(url);
    await flush();
    expect(store.countTraffic).not.toHaveBeenCalled();
    for (const url of ['/en/alps/?utm_source=secret', '/en/alps/index.html', '/en/journeys/alps/', '/reiseziele/europa/', '/']) {
      expect((await get(url)).statusCode).toBe(200);
    }
    expect((await get('/lost-secret/?q=private')).statusCode).toBe(404);
    await flush();
    expect(store.countTraffic).toHaveBeenCalledOnce();
    const counts = vi.mocked(store.countTraffic).mock.calls[0]![0];
    expect(counts).toHaveLength(5);
    expect(counts).toEqual(expect.arrayContaining([
      { day: expect.any(String), path: '/en/alps/', kind: 'story', translationKey: 'mountains', locale: 'en', views: 2 },
      { day: expect.any(String), path: '', kind: 'missing', translationKey: null, locale: null, views: 1 },
      expect.objectContaining({ path: '/', kind: 'page', locale: 'de' }),
      expect.objectContaining({ kind: 'journey', locale: 'en' }),
      expect.objectContaining({ kind: 'destination', locale: 'de' }),
    ]));
    expect(events).toEqual([]);
    expect(missing).toEqual([]);
    await app.quiesceMutations();
    await get('/');
    await flush();
    expect(store.countTraffic).toHaveBeenCalledOnce();
  });

  it('flushes without a dashboard visit and keeps new counts separate during a slow write', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const first = Promise.withResolvers<void>();
    try {
      const { app, store } = await setup();
      const save = vi.mocked(store.countTraffic).mockReturnValueOnce(first.promise);
      const miss = () => app.inject({ url: '/gone/', headers: { ...headers, accept: 'text/html' } });
      await miss();
      await miss();
      await vi.advanceTimersByTimeAsync(5000);
      expect(save).toHaveBeenCalledWith([expect.objectContaining({ kind: 'missing', views: 2 })]);
      await miss();
      await vi.advanceTimersByTimeAsync(5000);
      expect(save).toHaveBeenCalledOnce();
      first.resolve();
      await vi.advanceTimersByTimeAsync(5000);
      expect(save).toHaveBeenLastCalledWith([expect.objectContaining({ kind: 'missing', views: 1 })]);
    } finally {
      first.resolve();
      vi.useRealTimers();
    }
  });

  it.each([true, false])('drains pending counts only while storage ownership is valid (%s)', async (owned) => {
    let writable = true;
    const { app, store } = await setup(() => writable);
    await app.inject({ url: '/alpen/', headers });
    writable = owned;
    await app.quiesceMutations();
    expect(store.countTraffic).toHaveBeenCalledTimes(owned ? 1 : 0);
  });

  it('isolates an ambiguous counter write and saves later traffic without replaying it', async () => {
    const { app, cookies, store } = await setup();
    vi.mocked(store.countTraffic).mockRejectedValueOnce(new Error('private metadata'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const path of ['/', '/alpen/']) {
      expect((await app.inject({ url: path, headers })).statusCode).toBe(200);
      expect((await app.inject({ url: '/api/statistics?range=7d', cookies })).statusCode).toBe(200);
    }
    expect(store.countTraffic).toHaveBeenCalledTimes(2);
    expect(vi.mocked(store.countTraffic).mock.calls[1]![0]).toEqual([expect.objectContaining({ path: '/alpen/', views: 1 })]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private metadata');
  });

  it('reads a local country file, with unknown for unmapped clients, absent or invalid files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'analytics-country-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, 'country.mmdb');
    expect(await countryLookup(file)('203.0.113.1')).toBe('unknown');
    await writeFile(file, 'not a database');
    expect(await countryLookup(file)('203.0.113.1')).toBe('unknown');
    // One MMDB tree node: lower half unmapped, upper half points to { country: { iso_code: 'CH' } }.
    const str = (value: string) => [0x40 + value.length, ...Buffer.from(value)];
    await writeFile(file, Buffer.from([
      0, 0, 1, 0, 0, 17, ...Buffer.alloc(16),
      0xe1, ...str('country'), 0xe1, ...str('iso_code'), ...str('CH'),
      0xab, 0xcd, 0xef, ...Buffer.from('MaxMind.com'), 0xe3,
      ...str('node_count'), 0xc1, 1, ...str('record_size'), 0xa1, 24, ...str('ip_version'), 0xa1, 4,
    ]));
    const country = countryLookup(file);
    expect(await country('203.0.113.1')).toBe('CH');
    expect(await country('10.0.0.1')).toBe('unknown');
  });

  it('uses the immediate trusted Traefik address only, with no IP or full UA on the storage or log boundary', async () => {
    const { post, events, salt, store, app } = await setup();
    const logs = [vi.spyOn(console, 'error'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'log'), vi.spyOn(console, 'info')];
    const remote = '198.51.100.17';
    const forwarded = '203.0.113.56';
    const proxy = { 'x-forwarded-for': `192.0.2.1, ${forwarded}` };
    await post({ path: '/alpen/?secret=x', referrer: 'www.google.ch' }, { headers: proxy });
    await post({ path: '/en/alps/', utm_source: 'instagram', utm_medium: 'social', utm_campaign: 'Winter 26' }, { remote, headers: proxy });
    const id = (ip: string) => createHmac('sha256', salt).update([ip, ua, origin].join('\0')).digest();
    expect(events).toMatchObject([
      { path: '/alpen/', translationKey: 'mountains', locale: 'de', id: id(forwarded), source: 'search', referrer: 'www.google.ch',
        browser: 'Chrome', os: 'macOS', device: 'desktop', country: 'unknown' },
      { path: '/en/alps/', translationKey: 'mountains', locale: 'en', id: id(remote), source: 'social', utmCampaign: 'Winter 26' },
    ]);
    vi.spyOn(store, 'view').mockRejectedValueOnce(new Error(`${remote} ${ua}`));
    await post({ path: '/' });
    expect((await app.inject({ url: '/', headers })).statusCode).toBe(200);
    const output = JSON.stringify([events, logs.map(log => log.mock.calls)]);
    for (const value of [ua, forwarded, remote, '192.0.2.1', 'secret=x']) expect(output).not.toContain(value);
  });

  it('rejects bots, privacy signals, previews, logged-in readers and speculative fetches before recording either kind', async () => {
    const { post, events, missing, cookies } = await setup();
    const ignored: Record<string, string>[] = [{ dnt: '1' }, { 'sec-gpc': '1' }, { purpose: 'prefetch' }, { 'sec-purpose': 'prefetch;prerender' },
      { 'x-moz': 'prefetch' }, { 'user-agent': 'Googlebot/2.1 (+http://www.google.com/bot.html)' }, { 'user-agent': '' },
      { origin: '' }, { origin: 'http://blog.test.example' }, { origin: 'https://blog.test' }, { host: 'images.test', origin: 'http://images.test' }];
    for (const h of ignored) {
      await post({ path: '/' }, { headers: h });
      await post({ path: '/missing' }, { missing: true, headers: h });
    }
    await post({ path: '/' }, { cookies });
    await post({ path: '/missing/' }, { missing: true, cookies });
    for (const path of ['/admin', '/admin/secret', '/%61dmin/test', '/posts/draft/preview', '/pages/about/preview', '/preview/']) {
      await post({ path }, { missing: true });
    }
    expect(events).toEqual([]);
    expect(missing).toEqual([]);
  });

  it('accepts only active HTML, not an arbitrary path or an outdated manifest, and keeps missing hits separate', async () => {
    const { builder, post, events, missing } = await setup();
    await post({ path: '/alpen/' });
    await post({ path: '/alpen/' }, { missing: true });
    await post({ path: '/bogus' });
    await post({ path: '/404.html' });
    await post({ path: '/feed/' }, { missing: true });
    expect((await builder.build('rebuild')).ok).toBe(true);
    await post({ path: '/alpen/' });
    await post({ path: '/alpen/?private=gone' }, { missing: true });
    await post({ path: '/', referrer: '192.0.2.99' });
    await post({ path: '/en/alps/', referrer: 'other.example' });
    expect(events.map(event => [event.path, event.source, event.referrer])).toEqual([
      ['/alpen/', 'direct', null], ['/', 'direct', null], ['/en/alps/', 'other', 'other.example'],
    ]);
    expect(missing).toEqual(['/alpen/']);
  });

  it('rejects bad fields and malformed or oversized bodies without logging, including during read-only operation', async () => {
    const { app, post, events, missing } = await setup();
    const error = vi.spyOn(console, 'error');
    for (const bad of ['{', 'null', '[]', { path: '/', ip: '198.51.100.9' }, { path: '/', utm_source: 45 },
      { path: '/', utm_campaign: 'mail@example.test' }, { path: '/', referrer: 'https://example.org/private?q=secret' },
      { path: '/', utm_source: '192.0.2.99' }, { path: 1 }, { path: '/bad%zz' }]) await post(bad);
    for (const path of ['/../secret', '//example.org', '/%2e%2e/secret', '/198.51.100.1', '/a%3Fb']) await post({ path }, { missing: true });
    const raw = JSON.stringify({ path: '/' });
    await post(raw.padEnd(2049));
    await post('{', { headers: { 'content-type': 'application/json' } });
    await post(raw, { headers: { 'content-type': 'application/xml' } });
    expect(events).toEqual([]);
    await post(raw.padEnd(2048));
    await app.quiesceMutations();
    await post({ path: '/' });
    await post({ path: '/gone' }, { missing: true });
    expect(events).toHaveLength(1);
    expect(missing).toEqual([]);
    expect(error).not.toHaveBeenCalled();
  });

  it('shares its bounded request budget across view and 404 endpoints, not clients', async () => {
    const { post, events, missing } = await setup();
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-24T20:00:00Z'));
    for (let i = 0; i < 60; i++) await post({ path: '/' });
    await post({ path: '/missing' }, { missing: true });
    await post({ path: '/other' }, { missing: true, remote: '192.0.2.10' });
    expect(events).toHaveLength(60);
    expect(missing).toEqual(['/other']);
  });

  it('enforces admin-only reports, export and opt-in, without rebuilding for setting changes', async () => {
    const { app, login, cookies, setting, store, events, post, script } = await setup();
    const author = await login(false);
    for (const url of ['/api/statistics?range=7d', '/api/statistics.csv?range=7d']) {
      expect((await app.inject({ url })).statusCode).toBe(401);
      expect((await app.inject({ url, cookies: author })).statusCode).toBe(403);
      expect((await app.inject({ url: url.replace('7d', 'all'), cookies })).statusCode).toBe(400);
    }
    expect(store.report).not.toHaveBeenCalled();
    const res = await app.inject({ url: '/api/statistics?range=30d', cookies });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json()).toMatchObject({ enabled: true, daily });
    const csv = await app.inject({ url: '/api/statistics.csv?range=12m', cookies });
    expect(csv.headers['content-disposition']).toContain('statistics-12m.csv');
    expect(csv.body).toBe('date,server_views,server_404s,measured_views,daily_visitors\r\n2026-12-24,7,1,3,2\r\n');
    vi.mocked(store.report).mockResolvedValueOnce({ ...report, traffic: { ...report.traffic, since: null } });
    const history = await app.inject({ url: '/api/statistics.csv?range=7d', cookies });
    expect(history.body).toContain('2026-12-24,,,3,2\r\n');
    expect((await app.inject({ method: 'POST', url: '/settings', payload: { analyticsEnabled: false }, cookies: author })).statusCode).toBe(403);
    expect((await setting('false')).statusCode).toBe(400);
    expect((await script()).length).toBeGreaterThan(0);
    expect((await app.inject({ url: '/api/analytics.js', headers, cookies })).body).toBe('');
    expect((await setting(false)).json().analyticsEnabled).toBe(false);
    expect(await script()).toBe('');
    await post({ path: '/' });
    expect(events).toEqual([]);
  });
});
