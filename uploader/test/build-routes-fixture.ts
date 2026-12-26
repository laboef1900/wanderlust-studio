import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import type { AnalyticsStore } from '../src/analytics.js';
import { createSiteBuilder, type SiteBuilder, type SiteBuilderOptions } from '../src/build.js';
import { memoryPostStore, type PostLocale, type PostStore } from '../src/posts.js';
import { memoryPageStore, type PageStore } from '../src/pages.js';
import { emptyMediaExif } from '../src/exif.js';
import { memoryMediaStore } from '../src/media-store.js';
import { memoryUserStore } from '../src/users.js';
import { memorySessionStore } from '../src/sessions.js';
import { memorySecretsStore } from '../src/secrets.js';
import { createSettingsStore, defaultSettings } from '../src/settings.js';
import { buildServer } from '../src/server.js';
import { createWorkLock } from '../src/work-lock.js';
import { createEncodeQueue } from '../src/encode-queue.js';
import { TEST_TRUST } from './trusted-proxy-fixture.js';
import { publishBody } from './publish-tokens.js';

const origin = 'https://images.test';
export const diagnostics = '/private/SECRET_DATABASE_HOST postgres://secret/internal stderr sentinel';

interface FixtureOptions {
  posts?: PostStore;
  pages?: PageStore;
  builder?: SiteBuilder;
  pool?: pg.Pool;
  isWritable?: () => boolean;
  runBuild?: SiteBuilderOptions['runBuild'];
  analytics?: AnalyticsStore;
}

export async function buildRoutesFixture(cleanup: Array<() => Promise<void>>, options: FixtureOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), 'build-routes-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const posts = options.posts ?? memoryPostStore();
  const pages = options.pages ?? memoryPageStore(posts.language);
  const media = memoryMediaStore({ baseUrl: origin });
  const users = memoryUserStore();
  const sessions = memorySessionStore();
  const lock = createWorkLock();
  const queue = createEncodeQueue({ store: media, storageDir: join(root, 'images'), lock });
  let fail = false;
  const builder = options.builder ?? createSiteBuilder({
    siteAppDir: join(root, 'astro'), releasesRoot: join(root, 'site'), lock,
    ...(options.pool ? { pool: options.pool } : {}),
    runBuild: options.runBuild ?? (async (outDir) => {
      if (fail) throw new Error(diagnostics);
      await mkdir(outDir, { recursive: true });
      await writeFile(join(outDir, 'index.html'), '<h1>Previous live release</h1>');
    }),
  });
  await builder.initialize();
  const unavailable = async (): Promise<never> => { throw new Error('Not used by this test'); };
  const app = buildServer({
    trustProxy: TEST_TRUST,
    storageDir: join(root, 'images'), siteDir: join(root, 'site'), backupDir: join(root, 'mdx'),
    baseUrl: origin, imgHost: 'images.test', posts, pages, media, users, sessions,
    isWritable: options.isWritable,
    analytics: options.analytics,
    secrets: memorySecretsStore(), encodeQueue: queue, builder,
    settings: createSettingsStore({ path: join(root, 'settings.json'), defaults: defaultSettings() }),
    dbCheck: async () => {},
    dbBackup: { dir: join(root, 'backup'), runNow: unavailable, running: () => false,
      sweepTempFiles: () => [], list: () => [], listImageArchives: () => [], listRouteArchives: () => [],
      state: () => ({}), quiesce: async () => {} },
  });
  cleanup.push(async () => { await app.close(); await builder.quiesce(); await queue.quiesce(); });
  async function login(isAdmin: boolean) {
    const user = await users.create({ username: isAdmin ? 'admin' : 'author', password: 'test-password-123', isAdmin });
    return { sid: await sessions.create(user.id, 60_000) };
  }
  const cookies = await login(true);
  await media.upsert({ key: 'hero', status: 'ready', width: 640, height: 480, origBytes: 1,
    exif: emptyMediaExif(), uploadedBy: null });
  const locale = (locale: 'de' | 'en'): PostLocale => ({ locale, slug: `${locale}-build-report`, title: 'A story',
    excerpt: 'A story excerpt', country: 'Test', bodyMarkdown: 'A story body.', images: {},
    heroImage: { src: `${origin}/hero`, width: 640, height: 480, alt: 'Landscape' } });
  const draft = await posts.upsertDraft({ translationKey: '', status: 'draft',
    shared: { date: '2026-10-27', countryCode: 'DE', region: 'europe', coordinates: { lat: 1, lng: 2 } },
    de: locale('de'), en: locale('en') });
  const tk = draft.translationKey;
  const publish = async () => app.inject({ method: 'POST', url: `/posts/${tk}/publish`, cookies,
    payload: await publishBody(posts, tk) });
  return { app, posts, pages, builder, cookies, login, tk, publish, failBuild: () => { fail = true; } };
}
