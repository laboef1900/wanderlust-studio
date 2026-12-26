import { idleBuildState } from './build-fixture.js';
import { TEST_TRUST } from './trusted-proxy-fixture.js';
import { describe, expect, it, beforeEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { buildServer, type ServerConfig } from '../src/server.js';
import { defaultSettings, validate, type Settings, type SettingsStore } from '../src/settings.js';
import { memoryUserStore } from '../src/users.js';
import { memorySessionStore } from '../src/sessions.js';
import { memoryPostStore } from '../src/posts.js';
import { memoryPageStore } from '../src/pages.js';
import type { SiteBuilder } from '../src/build.js';
import type { DbBackup } from '../src/backup.js';
import { memoryMediaStore } from '../src/media-store.js';
import type { EncodeQueue } from '../src/encode-queue.js';
import { memorySecretsStore } from '../src/secrets.js';
import { LEGACY_REDIRECTS } from '../src/redirects.js';
import { memoryLanguageStore, type LanguageConfig } from '../src/language.js';
import { memorySiteIdentityStore } from '../src/site-identity.js';
import { neutralIdentity } from '../../site/src/lib/site-identity.js';

/** This suite only exercises host routing, so the queue never needs to run. */
const noopQueue = (): EncodeQueue => ({
  withAdmission: (_key, operation) => operation(),
  availableCapacity: () => 100, onCapacity: () => () => {},
  enqueue: () => {}, isActive: () => false, recover: async () => 0, drain: async () => {}, idle: async () => {},
  quiesce: async () => {},
  stats: () => ({ pending: 0, running: 0 }),
});

const IMG = 'img.simonswanderlust.com';
const MAIN = 'simonswanderlust.com';
/** Local-dev IMG_HOST (uploader/.env.example): the only host that exists, so the
 *  image mount shadows the blog mount and the img-host blog fallback engages. */
const LOCAL = 'localhost:3000';
/** Above the hook's 1024-byte threshold, and compressible enough that a
 *  round-trip proves the encoder actually ran. */
const BIG_CSS = `body{margin:0}\n${'/* expedition log */\n'.repeat(120)}`;
/** Binary-ish payload for the basemap: same size class, no text content type. */
const BIG_BINARY = 'PMTILES'.padEnd(4096, 'x');

const SETTINGS: Settings = defaultSettings();
const fakeStore = (): SettingsStore => {
  let cur = { ...SETTINGS };
  return { get: () => ({ ...cur }), update: (p) => { cur = validate({ ...cur, ...p }); return { ...cur }; } };
};

let dir: string;
let siteDir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'routing-'));
  siteDir = join(dir, 'site');
});

/** Lay down a fake release and point current at it. */
async function release(name: string, files: Record<string, string>) {
  const releaseDir = join(siteDir, 'releases', name);
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(join(releaseDir, rel, '..'), { recursive: true });
    await writeFile(join(releaseDir, rel), content);
  }
  await rm(join(siteDir, 'current'), { force: true });
  await symlink(releaseDir, join(siteDir, 'current'));
}

function stubBackup(backupDir: string): DbBackup {
  let state = {};
  return {
    dir: backupDir,
    runNow: async () => { state = { lastAttemptAt: 'a', lastSuccessAt: 's' }; return { ...state }; },
    running: () => false,
    sweepTempFiles: () => [],
    list: () => [{ name: 'db-20260703-120000.json.gz', size: 3 }],
    listImageArchives: () => [],
    listRouteArchives: () => [], quiesce: async () => {},
    state: () => ({ ...state }),
  };
}

function build(extra: Partial<ServerConfig> = {}) {
  const hasRelease = () => existsSync(join(siteDir, 'current'));
  const builder: SiteBuilder = { ...idleBuildState, build: async () => ({ ok: true, attemptId: 'r', release: 'r' }), hasRelease, quiesce: async () => {} };
  const backupDir = join(dir, 'backup');
  return buildServer({
    trustProxy: TEST_TRUST,
    storageDir: join(dir, 'images'), baseUrl: `https://${IMG}`, imgHost: IMG,
    siteDir, mapDir: join(dir, 'map'),
    users: memoryUserStore(), sessions: memorySessionStore(), posts: memoryPostStore(),
    pages: memoryPageStore(),

    media: memoryMediaStore({ baseUrl: `https://${IMG}` }),

    encodeQueue: noopQueue(),
    settings: fakeStore(), builder, backupDir, dbBackup: stubBackup(backupDir),
    secrets: memorySecretsStore(),
    dbCheck: async () => {},
    ...extra,
  });
}

describe('host routing', () => {
  it.each<LanguageConfig>([
    { primary: 'de', locales: ['de', 'en'] }, { primary: 'en', locales: ['en', 'de'] },
    { primary: 'de', locales: ['de'] }, { primary: 'en', locales: ['en'] },
  ])('keeps journey public paths disjoint from authentication in $primary / $locales', async (mode) => {
    const files: Record<string, string> = { 'index.html': `<html data-site-primary="${mode.primary}" data-site-locales="${mode.locales.join(',')}"></html>`, '404.html': 'not built' };
    const paths = mode.locales.flatMap(locale => {
      const base = (locale === mode.primary ? '' : '/' + locale) + '/' + (locale === 'de' ? 'rundreisen' : 'journeys');
      return [base, base + '/expedition'];
    });
    for (const path of paths) files[path.slice(1) + '/index.html'] = 'journey fixture ' + path;
    await release('journeys', files);
    let sessionReads = 0;
    const sessions = memorySessionStore();
    sessions.find = async () => { sessionReads++; throw new Error('Public files must not read sessions'); };
    const language = memoryLanguageStore(mode);
    const app = build({ sessions, language });
    try {
      for (const path of paths) {
        const slashless = await app.inject({ url: path, headers: { host: MAIN }, cookies: { sid: 'old-admin-cookie' } });
        expect(slashless.statusCode, path).toBe(301); expect(slashless.headers.location).toBe(path + '/');
        const canonical = await app.inject({ url: path + '/', headers: { host: MAIN }, cookies: { sid: 'old-admin-cookie' } });
        expect(canonical.statusCode, path).toBe(200); expect(canonical.body).toBe('journey fixture ' + path);
      }
      for (const path of ['/rundreisen', '/en/journeys', '/journeys', '/de/rundreisen']) {
        if (paths.includes(path)) continue;
        for (const suffix of ['', '/', '/expedition', '/expedition/']) expect((await app.inject({ url: path + suffix, headers: { host: MAIN } })).statusCode).toBe(404);
      }
      expect(sessionReads).toBe(0);
      expect((await app.inject({ url: '/journey-admin', headers: { host: MAIN } })).statusCode).toBe(401);
      expect(sessionReads).toBe(0);
    } finally { await app.close(); }
  });
  it('serves an image variant on the img host, 404s it on the main host', async () => {
    await mkdir(join(dir, 'images'), { recursive: true });
    await writeFile(join(dir, 'images', 'k-640.webp'), 'img-bytes');
    await release('r1', { 'index.html': '<h1>blog</h1>', '404.html': 'not here' });
    const app = build();
    const onImg = await app.inject({ method: 'GET', url: '/k-640.webp', headers: { host: IMG } });
    expect(onImg.statusCode).toBe(200);
    expect(onImg.headers['cache-control']).toContain('immutable');
    const onMain = await app.inject({ method: 'GET', url: '/k-640.webp', headers: { host: MAIN } });
    expect(onMain.statusCode).toBe(404);
  });

  it('matches imgHost case-insensitively per RFC 9110', async () => {
    await mkdir(join(dir, 'images'), { recursive: true });
    await writeFile(join(dir, 'images', 'k-640.webp'), 'img-bytes');
    await release('r1', { 'index.html': '<h1>blog</h1>', '404.html': 'not here' });
    const app = build();
    try {
      const upper = await app.inject({ method: 'GET', url: '/k-640.webp', headers: { host: 'IMG.SimonsWanderlust.COM' } });
      expect(upper.statusCode).toBe(200);
      expect(upper.body).toBe('img-bytes');
    } finally { await app.close(); }
  });

  it.each(['avif', 'webp', 'jpeg'])('allows cross-origin reads of public %s variants, including ranges and revalidation', async (format) => {
    await mkdir(join(dir, 'images', 'trips'), { recursive: true });
    await writeFile(join(dir, 'images', 'trips', `k-640.${format}`), 'img-bytes');
    const app = build();
    try {
      const url = `/trips/k-640.${format}`;
      const headers = { host: IMG, origin: 'https://new.simonswanderlust.com' };
      const full = await app.inject({ url, headers });
      expect(full.statusCode).toBe(200);
      expect(full.body).toBe('img-bytes');
      const partial = await app.inject({ url, headers: { ...headers, range: 'bytes=0-2' } });
      expect(partial.statusCode).toBe(206);
      expect(partial.body).toBe('img');
      const cached = await app.inject({ url, headers: { ...headers, 'if-none-match': String(full.headers.etag) } });
      expect(cached.statusCode).toBe(304);
      const head = await app.inject({ method: 'HEAD', url, headers });
      expect(head.statusCode).toBe(200);
      expect(head.body).toBe('');
      for (const response of [full, partial, cached, head]) {
        expect(response.headers['access-control-allow-origin']).toBe('*');
        expect(response.headers['access-control-allow-credentials']).toBeUndefined();
        expect(response.headers['cache-control']).toContain('immutable');
      }
    } finally {
      await app.close();
    }
  });

  it('does not extend image CORS to private files, missing files, blog pages or authenticated routes', async () => {
    await mkdir(join(dir, 'images'), { recursive: true });
    await writeFile(join(dir, 'images', 'k-orig.jpeg'), 'private-original');
    await writeFile(join(dir, 'images', 'k-640.webp.part-abcd'), 'private-partial');
    await release('r1', { 'index.html': '<h1>blog</h1>', '404.html': 'not here', 'k-640.webp': 'blog-file' });
    const app = build();
    try {
      for (const [host, url, status] of [
        [IMG, '/k-orig.jpeg', 404],
        [IMG, '/k-640.webp.part-abcd', 404],
        [IMG, '/missing-640.webp', 404],
        [MAIN, '/', 200],
        [MAIN, '/k-640.webp', 200],
        [IMG, '/admin/editor.html', 200],
        [IMG, '/ai-config?purpose=caption', 401],
        [IMG, '/settings', 401],
        [IMG, '/media', 401],
      ] as const) {
        const response = await app.inject({ url, headers: { host, origin: 'https://new.simonswanderlust.com' } });
        expect(response.statusCode, url).toBe(status);
        expect(response.headers['access-control-allow-origin'], url).toBeUndefined();
        expect(response.body).not.toContain('private-original');
        expect(response.body).not.toContain('private-partial');
      }
    } finally {
      await app.close();
    }
  });

  it('serves the blog homepage at / on the main host (no /admin/ redirect)', async () => {
    await release('r1', { 'index.html': '<h1>blog</h1>', '404.html': 'nf' });
    const res = await build().inject({ method: 'GET', url: '/', headers: { host: MAIN } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('blog');
  });

  it('301s bare /admin to /admin/ on the main and a one-hostname local host, keeping the query', async () => {
    await release('r1', { 'index.html': 'home', '404.html': 'nf' });
    for (const [app, host] of [[build(), MAIN], [build({ imgHost: LOCAL }), LOCAL]] as const) {
      const res = await app.inject({ method: 'GET', url: '/admin?next=x', headers: { host } });
      expect(res.statusCode).toBe(301);
      expect(res.headers.location).toBe('/admin/?next=x');
    }
  });

  it('301-redirects a directory URL missing its trailing slash', async () => {
    await release('r1', { 'index.html': 'home', '404.html': 'nf', 'rumaenien/index.html': 'trip' });
    const app = build();
    const r = await app.inject({ method: 'GET', url: '/rumaenien', headers: { host: MAIN } });
    expect(r.statusCode).toBe(301);
    expect(r.headers.location).toBe('/rumaenien/');
    const ok = await app.inject({ method: 'GET', url: '/rumaenien/', headers: { host: MAIN } });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toBe('trip');
  });

  it('serves 404.html with status 404 for unknown blog paths', async () => {
    await release('r1', { 'index.html': 'home', '404.html': 'custom not found' });
    const res = await build().inject({ method: 'GET', url: '/nope/', headers: { host: MAIN } });
    expect(res.statusCode).toBe(404);
    expect(res.body).toBe('custom not found');
  });

  it('returns 503 with Retry-After before the first release exists', async () => {
    const res = await build().inject({ method: 'GET', url: '/', headers: { host: MAIN } });
    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('30');
  });

  it('serves new content after the current symlink flips (atomic release)', async () => {
    await release('r1', { 'index.html': 'v1', '404.html': 'nf' });
    const app = build();
    expect((await app.inject({ method: 'GET', url: '/', headers: { host: MAIN } })).body).toBe('v1');
    await release('r2', { 'index.html': 'v2', '404.html': 'nf' });
    expect((await app.inject({ method: 'GET', url: '/', headers: { host: MAIN } })).body).toBe('v2');
  });

  it('serves the released blog on the img host too (local-dev shadowing fallback)', async () => {
    await release('r1', { 'index.html': '<h1>blog</h1>', '404.html': 'nf' });
    const res = await build({ imgHost: LOCAL }).inject({ method: 'GET', url: '/', headers: { host: LOCAL } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body).toContain('blog');
  });

  it('does not 500 on a directory path on the img host (301s like the main host)', async () => {
    await release('r1', { 'index.html': 'home', '404.html': 'nf', 'rumaenien/index.html': 'trip' });
    const app = build({ imgHost: LOCAL });
    const res = await app.inject({ method: 'GET', url: '/rumaenien', headers: { host: LOCAL } });
    expect(res.statusCode).toBe(301);
    expect(res.headers.location).toBe('/rumaenien/');
    const ok = await app.inject({ method: 'GET', url: '/rumaenien/', headers: { host: LOCAL } });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toBe('trip');
  });

  it('labels release files by extension on the img host (robots.txt, rss.xml)', async () => {
    await release('r1', {
      'index.html': 'home', '404.html': 'nf',
      'robots.txt': 'User-agent: *', 'rss.xml': '<rss/>',
    });
    const app = build({ imgHost: LOCAL });
    // RFC 9309: a robots.txt not served as text/plain is treated as absent.
    const txt = await app.inject({ method: 'GET', url: '/robots.txt', headers: { host: LOCAL } });
    expect(txt.statusCode).toBe(200);
    expect(txt.headers['content-type']).toContain('text/plain');
    const xml = await app.inject({ method: 'GET', url: '/rss.xml', headers: { host: LOCAL } });
    expect(xml.statusCode).toBe(200);
    expect(xml.headers['content-type']).toMatch(/xml/);
  });

  it('sets the same cache headers on the img host as the main host serves', async () => {
    await release('r1', { 'index.html': 'home', '404.html': 'nf', '_astro/app.css': 'body{}' });
    const app = build({ imgHost: LOCAL });
    const main = await app.inject({ method: 'GET', url: '/_astro/app.css', headers: { host: MAIN } });
    const img = await app.inject({ method: 'GET', url: '/_astro/app.css', headers: { host: LOCAL } });
    expect(img.statusCode).toBe(200);
    expect(img.headers['content-type']).toContain('text/css');
    expect(main.headers['cache-control']).toBeDefined();
    expect(img.headers['cache-control']).toBe(main.headers['cache-control']);
    expect(img.headers.etag).toBeDefined();
  });

  it('404s a genuinely missing path on the img host', async () => {
    await release('r1', { 'index.html': '<h1>blog</h1>', '404.html': 'custom not found' });
    const res = await build({ imgHost: LOCAL }).inject({ method: 'GET', url: '/nope/', headers: { host: LOCAL } });
    expect(res.body).toBe('custom not found');
    expect(res.statusCode).toBe(404);
  });

  it('scopes admin headers: /health gets X-Frame-Options, blog pages do not', async () => {
    await release('r1', { 'index.html': 'home', '404.html': 'nf' });
    const app = build();
    const admin = await app.inject({ method: 'GET', url: '/health', headers: { host: MAIN } });
    expect(admin.headers['x-frame-options']).toBe('DENY');
    const blog = await app.inject({ method: 'GET', url: '/', headers: { host: MAIN } });
    expect(blog.headers['x-frame-options']).toBeUndefined();
    expect(blog.headers['x-content-type-options']).toBe('nosniff');
  });
});

describe('img-host blog fallback gate (local dev only)', () => {
  it('does NOT serve the blog on a production img host (no duplicate crawlable site)', async () => {
    await mkdir(join(dir, 'images'), { recursive: true });
    await writeFile(join(dir, 'images', 'k-640.webp'), 'img-bytes');
    await release('r1', {
      'index.html': '<h1>blog</h1>', '404.html': 'nf', 'rumaenien/index.html': 'trip',
    });
    const app = build(); // imgHost = img.simonswanderlust.com
    for (const url of ['/', '/rumaenien/', '/index.html']) {
      const res = await app.inject({ method: 'GET', url, headers: { host: IMG } });
      expect(res.statusCode).toBe(404);
      expect(res.body).not.toContain('blog');
      expect(res.body).not.toContain('trip');
    }
    // The arm is off entirely: not even the trailing-slash 301 fires.
    const dirUrl = await app.inject({ method: 'GET', url: '/rumaenien', headers: { host: IMG } });
    expect(dirUrl.statusCode).toBe(404);
    expect(dirUrl.headers.location).toBeUndefined();
    // …while the image host keeps doing its actual job.
    const img = await app.inject({ method: 'GET', url: '/k-640.webp', headers: { host: IMG } });
    expect(img.statusCode).toBe(200);
    expect(img.headers['cache-control']).toContain('immutable');
  });

  it('engages for every loopback authority form (port, bare, IPv4 block, bracketed IPv6)', async () => {
    await release('r1', { 'index.html': '<h1>blog</h1>', '404.html': 'nf' });
    for (const authority of ['localhost:3000', 'localhost', '127.0.0.1:3000', '127.0.0.1', '127.1.2.3', '[::1]:3000', '[::1]']) {
      const res = await build({ imgHost: authority })
        .inject({ method: 'GET', url: '/', headers: { host: authority } });
      expect(res.statusCode, authority).toBe(200);
      expect(res.body, authority).toContain('blog');
    }
  });

  it('stays off for hostnames that merely look local (evil.localhost, img.localhost)', async () => {
    await release('r1', { 'index.html': '<h1>blog</h1>', '404.html': 'nf' });
    // *.localhost resolves to loopback for some resolvers, but a dev who gives
    // images their own hostname has no shadowing collision to work around —
    // so only the exact loopback names open the fallback.
    for (const authority of ['evil.localhost', 'img.localhost', 'localhost.example.com', '127.0.0.1.example.com']) {
      const res = await build({ imgHost: authority })
        .inject({ method: 'GET', url: '/', headers: { host: authority } });
      expect(res.statusCode, authority).toBe(404);
      expect(res.body, authority).not.toContain('blog');
    }
  });

  it('keys off the configured img host, never off the request Host header', async () => {
    await release('r1', { 'index.html': '<h1>blog</h1>', '404.html': 'custom not found' });
    const app = build(); // production config
    // A client claiming to be localhost gets the ordinary blog treatment (blog
    // mount, then 404.html) — it cannot flip the deployment into the local branch.
    const spoofed = await app.inject({ method: 'GET', url: '/nope/', headers: { host: LOCAL } });
    expect(spoofed.statusCode).toBe(404);
    expect(spoofed.body).toBe('custom not found');
    const onImg = await app.inject({ method: 'GET', url: '/nope/', headers: { host: IMG } });
    expect(onImg.statusCode).toBe(404);
    expect(onImg.body).toBe('Not found');
  });

  it('leaves admin and image serving untouched under a loopback img host', async () => {
    await mkdir(join(dir, 'images'), { recursive: true });
    await writeFile(join(dir, 'images', 'k-640.webp'), 'img-bytes');
    await release('r1', { 'index.html': 'home', '404.html': 'nf', 'rumaenien/index.html': 'trip' });
    const app = build({ imgHost: LOCAL });
    const admin = await app.inject({ method: 'GET', url: '/admin/', headers: { host: LOCAL } });
    expect(admin.statusCode).toBe(200);
    const img = await app.inject({ method: 'GET', url: '/k-640.webp', headers: { host: LOCAL } });
    expect(img.statusCode).toBe(200);
    expect(img.headers['cache-control']).toContain('immutable');
    // The directory 301 keeps the query string.
    const redir = await app.inject({ method: 'GET', url: '/rumaenien?utm_source=x', headers: { host: LOCAL } });
    expect(redir.statusCode).toBe(301);
    expect(redir.headers.location).toBe('/rumaenien/?utm_source=x');
  });
});

describe('legacy WordPress redirects', () => {
  it('301s the /feed/ family to /rss.xml on the main host', async () => {
    await release('r1', { 'index.html': '<!doctype html><html lang="de"><body>home</body></html>', '404.html': 'nf' });
    const app = build();
    for (const url of ['/feed/', '/feed', '/comments/feed/', '/feed/atom/', '/feed/rss2/']) {
      const res = await app.inject({ method: 'GET', url, headers: { host: MAIN } });
      expect(res.statusCode).toBe(301);
      expect(res.headers.location).toBe('/rss.xml');
    }
  });

  it('301s /en/feed/ to /en/rss.xml', async () => {
    await release('r1', { 'index.html': '<!doctype html><html lang="de"><body>home</body></html>', '404.html': 'nf' });
    const res = await build().inject({ method: 'GET', url: '/en/feed/', headers: { host: MAIN } });
    expect(res.statusCode).toBe(301);
    expect(res.headers.location).toBe('/en/rss.xml');
  });

  it('strips the query string before matching (/feed/?withoutcomments=1)', async () => {
    await release('r1', { 'index.html': '<!doctype html><html lang="de"><body>home</body></html>', '404.html': 'nf' });
    const res = await build().inject({
      method: 'GET', url: '/feed/?withoutcomments=1', headers: { host: MAIN },
    });
    expect(res.statusCode).toBe(301);
    expect(res.headers.location).toBe('/rss.xml');
  });

  it('301s category archives to their region pages', async () => {
    await release('r1', { 'index.html': '<!doctype html><html lang="de"><body>home</body></html>', '404.html': 'nf' });
    const app = build();
    const de = await app.inject({ method: 'GET', url: '/category/europa/', headers: { host: MAIN } });
    expect(de.statusCode).toBe(301);
    expect(de.headers.location).toBe('/reiseziele/europa/');
    const en = await app.inject({ method: 'GET', url: '/en/category/europe/', headers: { host: MAIN } });
    expect(en.statusCode).toBe(301);
    expect(en.headers.location).toBe('/en/destinations/europe/');
  });

  it('answers HEAD requests with the 301 too (feed readers probe with HEAD)', async () => {
    await release('r1', { 'index.html': '<!doctype html><html lang="de"><body>home</body></html>', '404.html': 'nf' });
    const res = await build().inject({ method: 'HEAD', url: '/feed/', headers: { host: MAIN } });
    expect(res.statusCode).toBe(301);
    expect(res.headers.location).toBe('/rss.xml');
  });

  it('does not redirect on the img host (plain 404 preserved)', async () => {
    await release('r1', { 'index.html': 'home', '404.html': 'nf' });
    const res = await build().inject({ method: 'GET', url: '/feed/', headers: { host: IMG } });
    expect(res.statusCode).toBe(404);
    expect(res.headers.location).toBeUndefined();
  });

  it('lets unknown archives fall through to 404.html', async () => {
    await release('r1', { 'index.html': 'home', '404.html': 'custom not found' });
    const res = await build().inject({ method: 'GET', url: '/category/asien/', headers: { host: MAIN } });
    expect(res.statusCode).toBe(404);
    expect(res.body).toBe('custom not found');
  });

  it('refuses to guess a language before the first release exists', async () => {
    const res = await build().inject({ method: 'GET', url: '/feed/', headers: { host: MAIN } });
    expect(res.statusCode).toBe(503);
    expect(res.headers.location).toBeUndefined();
  });

  it('never shadows a real static file: a released feed/index.html wins over the 301', async () => {
    // The redirect lives in setNotFoundHandler, which only runs after
    // @fastify/static misses — this pins that precedence.
    await release('r1', { 'index.html': 'home', '404.html': 'nf', 'feed/index.html': 'static feed' });
    const res = await build().inject({ method: 'GET', url: '/feed/', headers: { host: MAIN } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('static feed');
  });

  it.each<LanguageConfig>([
    { primary: 'de', locales: ['de', 'en'] }, { primary: 'en', locales: ['en', 'de'] },
    { primary: 'de', locales: ['de'] }, { primary: 'en', locales: ['en'] },
  ])('keeps redirect and host-routing behavior independent of canonical for $primary / $locales', async language => {
    const identityStore = memorySiteIdentityStore();
    const app = build({ identityStore });
    try {
      for (const canonicalOrigin of ['https://first.example', 'https://second.example', null]) {
        const current = identityStore.get();
        await identityStore.update(current.revision, { ...current.identity, canonicalOrigin, siteName: 'Changed identity' });
        await release(`identity-${current.revision}`, {
          'index.html': `<!doctype html><html data-site-primary="${language.primary}" data-site-locales="${language.locales.join(',')}"><head><link rel="canonical" href="${canonicalOrigin ?? 'https://unconfigured.invalid'}/"></head><body>home</body></html>`,
          '404.html': 'nf',
        });
        for (const [url, target] of LEGACY_REDIRECTS) {
          const eligible = language.primary === 'de' && (!url.startsWith('/en/') || language.locales.includes('en'));
          const response = await app.inject({ url, headers: { host: MAIN } });
          expect(response.statusCode, `${canonicalOrigin}: ${url}`).toBe(eligible ? 301 : 404);
          expect(response.headers.location).toBe(eligible ? target : undefined);
          if (eligible && url.includes('/category/')) {
            expect((await app.inject({ url: target, headers: { host: MAIN } })).statusCode).toBe(404);
          }
          expect((await app.inject({ url, headers: { host: IMG } })).statusCode).toBe(404);
        }
        // Canonical never becomes a host allow-list or an old-domain redirect.
        expect((await app.inject({ url: '/', headers: { host: 'another-serving.example' } })).statusCode).toBe(200);
      }
    } finally { await app.close(); }
  });
  it.each<LanguageConfig>([
    { primary: 'de', locales: ['de', 'en'] }, { primary: 'en', locales: ['en', 'de'] },
    { primary: 'de', locales: ['de'] }, { primary: 'en', locales: ['en'] },
  ])('uses only activated HTML language for $primary / $locales, without target existence probes', async (language) => {
    await release('r1', {
      'index.html': `<!doctype html><html lang="${language.primary}" data-site-primary="${language.primary}" data-site-locales="${language.locales.join(',')}"><body>home</body></html>`,
      '404.html': 'nf',
    });
    const store = memoryLanguageStore({ primary: 'en', locales: ['en'] });
    store.get = async () => { throw new Error('Public redirects must not query the database'); };
    const app = build({ language: store });
    for (const [url, target] of LEGACY_REDIRECTS) {
      const eligible = language.primary === 'de' && (!url.startsWith('/en/') || language.locales.includes('en'));
      const response = await app.inject({ method: 'GET', url, headers: { host: MAIN } });
      expect(response.statusCode, url).toBe(eligible ? 301 : 404);
      expect(response.headers.location, url).toBe(eligible ? target : undefined);
    }
  });

  it('changes redirect eligibility only when the new release is activated', async () => {
    await release('old', { 'index.html': '<html data-site-primary="de" data-site-locales="de"></html>', '404.html': 'nf' });
    const language = memoryLanguageStore({ primary: 'de', locales: ['de'] });
    const app = build({ language });
    await language.update({ primary: 'en', locales: ['en'] });
    // A failed build has not replaced current: old DE redirects remain.
    expect((await app.inject({ url: '/feed/', headers: { host: MAIN } })).statusCode).toBe(301);
    await release('new', { 'index.html': '<html data-site-primary="en" data-site-locales="en"></html>', '404.html': 'nf' });
    const response = await app.inject({ url: '/feed/', headers: { host: MAIN } });
    expect(response.statusCode).toBe(404);
    expect(response.headers.location).toBeUndefined();
  });
});

describe('/map/ assets', () => {
  it('serves .pmtiles with octet-stream MIME and supports range requests', async () => {
    await mkdir(join(dir, 'map'), { recursive: true });
    await writeFile(join(dir, 'map', 'basemap.pmtiles'), 'PMTILESDATA');
    await release('r1', { 'index.html': 'home', '404.html': 'nf' });
    const app = build();
    const full = await app.inject({ method: 'GET', url: '/map/basemap.pmtiles', headers: { host: MAIN } });
    expect(full.statusCode).toBe(200);
    expect(full.headers['content-type']).toBe('application/octet-stream');
    expect(full.headers['accept-ranges']).toBe('bytes');
    const part = await app.inject({
      method: 'GET', url: '/map/basemap.pmtiles',
      headers: { host: MAIN, range: 'bytes=0-3' },
    });
    expect(part.statusCode).toBe(206);
    expect(part.body).toBe('PMTI');
  });

  it('applies the pmtiles MIME override even with a query string', async () => {
    await mkdir(join(dir, 'map'), { recursive: true });
    await writeFile(join(dir, 'map', 'basemap.pmtiles'), 'PMTILESDATA');
    await release('r1', { 'index.html': 'home', '404.html': 'nf' });
    const res = await build().inject({ method: 'GET', url: '/map/basemap.pmtiles?v=1', headers: { host: MAIN } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/octet-stream');
  });

  it('serves glyph .pbf with the protobuf MIME type', async () => {
    await mkdir(join(dir, 'map', 'fonts'), { recursive: true });
    await writeFile(join(dir, 'map', 'fonts', '0-255.pbf'), 'PBF');
    await release('r1', { 'index.html': 'home', '404.html': 'nf' });
    const res = await build().inject({ method: 'GET', url: '/map/fonts/0-255.pbf', headers: { host: MAIN } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/x-protobuf');
  });

  it('keeps a compression-capable range read identity: 206, octet-stream, no encoding', async () => {
    // PMTiles is read with HTTP RANGE requests, and a 206 body is a byte range
    // of the IDENTITY representation — encoding it would hand MapLibre bytes
    // that do not match the content-range it asked for.
    await mkdir(join(dir, 'map'), { recursive: true });
    await writeFile(join(dir, 'map', 'basemap.pmtiles'), BIG_BINARY);
    await release('r1', { 'index.html': 'home', '404.html': 'nf' });
    const app = build();
    const gz = { host: MAIN, 'accept-encoding': 'gzip, br' };
    const part = await app.inject({
      method: 'GET', url: '/map/basemap.pmtiles', headers: { ...gz, range: 'bytes=0-6' },
    });
    expect(part.statusCode).toBe(206);
    expect(part.headers['content-type']).toBe('application/octet-stream');
    expect(part.headers['content-encoding']).toBeUndefined();
    expect(part.headers['content-range']).toBe(`bytes 0-6/${BIG_BINARY.length}`);
    expect(part.body).toBe('PMTILES');
    // …and the full read, well above the threshold, stays range-capable.
    const full = await app.inject({ method: 'GET', url: '/map/basemap.pmtiles', headers: gz });
    expect(full.statusCode).toBe(200);
    expect(full.headers['content-type']).toBe('application/octet-stream');
    expect(full.headers['content-encoding']).toBeUndefined();
    expect(full.headers['accept-ranges']).toBe('bytes');
    expect(full.rawPayload.length).toBe(BIG_BINARY.length);
  });
});

describe('response compression', () => {
  it('compresses a text asset and the bytes survive the round-trip', async () => {
    await release('r1', { 'index.html': 'home', '404.html': 'nf', '_astro/app.css': BIG_CSS });
    const res = await build().inject({
      method: 'GET', url: '/_astro/app.css',
      headers: { host: MAIN, 'accept-encoding': 'gzip' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-encoding']).toBe('gzip');
    expect(String(res.headers.vary).toLowerCase()).toContain('accept-encoding');
    expect(res.rawPayload.length).toBeLessThan(Buffer.byteLength(BIG_CSS));
    expect(gunzipSync(res.rawPayload).toString()).toBe(BIG_CSS);
    // A range of the encoded body is not a range of the resource.
    expect(res.headers['accept-ranges']).toBeUndefined();
    // Compression must not cost the asset its cache lifetime.
    expect(res.headers['cache-control']).toBe('public, max-age=31536000, immutable');
  });

  it('prefers brotli when the client offers both', async () => {
    await release('r1', { 'index.html': `<h1>blog</h1>${BIG_CSS}`, '404.html': 'nf' });
    const res = await build().inject({
      method: 'GET', url: '/',
      headers: { host: MAIN, 'accept-encoding': 'gzip, deflate, br' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-encoding']).toBe('br');
    expect(brotliDecompressSync(res.rawPayload).toString()).toBe(`<h1>blog</h1>${BIG_CSS}`);
  });

  it('serves identity bytes to a client that offers nothing, or refuses with q=0', async () => {
    await release('r1', { 'index.html': 'home', '404.html': 'nf', '_astro/app.css': BIG_CSS });
    const app = build();
    const plain = await app.inject({ method: 'GET', url: '/_astro/app.css', headers: { host: MAIN } });
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.body).toBe(BIG_CSS);
    expect(plain.headers['accept-ranges']).toBe('bytes');
    const refused = await app.inject({
      method: 'GET', url: '/_astro/app.css',
      headers: { host: MAIN, 'accept-encoding': 'gzip;q=0' },
    });
    expect(refused.headers['content-encoding']).toBeUndefined();
    expect(refused.body).toBe(BIG_CSS);
  });

  it('leaves a payload below the threshold alone', async () => {
    await release('r1', { 'index.html': 'home', '404.html': 'nf' });
    const res = await build().inject({
      method: 'GET', url: '/', headers: { host: MAIN, 'accept-encoding': 'gzip, br' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.body).toBe('home');
  });

  it('never compresses an image variant', async () => {
    await mkdir(join(dir, 'images'), { recursive: true });
    await writeFile(join(dir, 'images', 'k-640.webp'), BIG_BINARY);
    const res = await build().inject({
      method: 'GET', url: '/k-640.webp', headers: { host: IMG, 'accept-encoding': 'gzip, br' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.rawPayload.length).toBe(Buffer.byteLength(BIG_BINARY));
  });
});

describe('asset cache lifetimes', () => {
  it('caches fingerprinted assets immutably and the HTML document never', async () => {
    await release('r1', {
      'index.html': 'home', '404.html': 'nf', 'robots.txt': 'User-agent: *',
      '_astro/Base.CREtK3y4.css': BIG_CSS, 'rumaenien/index.html': 'trip',
    });
    const app = build();
    const asset = await app.inject({ method: 'GET', url: '/_astro/Base.CREtK3y4.css', headers: { host: MAIN } });
    expect(asset.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    // The document is what names the hashed assets, and `current` is a symlink
    // a publish repoints — it must be revalidated every visit.
    for (const url of ['/', '/rumaenien/', '/robots.txt']) {
      const res = await app.inject({ method: 'GET', url, headers: { host: MAIN } });
      expect(String(res.headers['cache-control']), url).toContain('max-age=0');
      expect(String(res.headers['cache-control']), url).not.toContain('immutable');
    }
  });
});
