import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ui } from '../../site/src/i18n/ui.js';
import { prepareTranslation, validateTranslation } from '../../site/src/lib/article-translation.js';
import { editorDocument } from './editor-dom-harness.js';
import type { BackupState, DbBackup } from '../src/backup.js';
import type { SiteBuilder } from '../src/build.js';
import type { EncodeQueue } from '../src/encode-queue.js';
import { emptyMediaExif } from '../src/exif.js';
import { memoryMediaStore } from '../src/media-store.js';
import { memoryPageStore } from '../src/pages.js';
import { memoryPostStore } from '../src/posts.js';
import { memorySecretsStore } from '../src/secrets.js';
import { buildServer, type AppServer } from '../src/server.js';
import { memorySessionStore } from '../src/sessions.js';
import { defaultSettings, validate, type Settings, type SettingsStore } from '../src/settings.js';
import { memorySiteIdentityStore } from '../src/site-identity.js';
import { memoryUserStore } from '../src/users.js';
import { idleBuildState } from './build-fixture.js';
import { TEST_TRUST } from './trusted-proxy-fixture.js';

const noExif = emptyMediaExif();
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'photo-draft-pipeline-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function settingsStore(): SettingsStore {
  let current: Settings = { ...defaultSettings() };
  return {
    get: () => ({ ...current }),
    update: (patch) => {
      current = validate({ ...current, ...patch });
      return { ...current };
    },
  };
}

const builder: SiteBuilder = {
  ...idleBuildState,
  build: async () => ({ ok: true, attemptId: 'r1', release: 'r1' }),
  hasRelease: () => true,
  quiesce: async () => {},
};

const backup: DbBackup = {
  dir: '/tmp/none',
  runNow: async (): Promise<BackupState> => ({}),
  running: () => false,
  sweepTempFiles: () => [],
  list: () => [],
  listImageArchives: () => [],
  listRouteArchives: () => [],
  quiesce: async () => {},
  state: () => ({}),
};

const encodeQueue: EncodeQueue = {
  withAdmission: (_key, operation) => operation(),
  enqueue: () => {},
  isActive: () => false,
  availableCapacity: () => 100,
  onCapacity: () => () => {},
  recover: async () => 0,
  drain: async () => {},
  quiesce: async () => {},
  idle: async () => {},
  stats: () => ({ pending: 0, running: 0 }),
};

async function buildTestApp(): Promise<{ app: AppServer; cookie: { sid: string }; media: ReturnType<typeof memoryMediaStore> }> {
  const users = memoryUserStore();
  const sessions = memorySessionStore();
  const posts = memoryPostStore();
  const media = memoryMediaStore({ baseUrl: 'https://img.example' });
  const app = buildServer({
    trustProxy: TEST_TRUST,
    storageDir: dir,
    baseUrl: 'https://img.example',
    imgHost: 'img.example',
    siteDir: join(dir, 'site'),
    backupDir: join(dir, 'backup'),
    users,
    sessions,
    settings: settingsStore(),
    secrets: memorySecretsStore(),
    identityStore: memorySiteIdentityStore(),
    posts,
    pages: memoryPageStore(),
    builder,
    dbBackup: backup,
    dbCheck: async () => {},
    media,
    encodeQueue,
  });
  const admin = await users.create({ username: 'simon', password: 'a-very-long-passphrase', isAdmin: true });
  const sid = await sessions.create(admin.id, 60_000);
  return { app, cookie: { sid }, media };
}

function loadClientVm() {
  const ctx: Record<string, unknown> = { URL, AbortController, AbortSignal, TextDecoder, console, setTimeout, clearTimeout };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(readFileSync('public/photo-draft-client.js', 'utf8'), ctx, { filename: 'photo-draft-client.js' });
  return ctx.PhotoDraftClient as {
    collectFolderPhotos: (fetchPage: (p: number, s: number) => Promise<{ items: unknown[]; total: number }>, signal?: AbortSignal, pageSize?: number) => Promise<{ items: Array<Record<string, unknown>>; total: number }>;
    partitionFolderPhotos: (items: unknown[]) => {
      storyPhotos: Array<{ photoId: string; key: string; src: string; thumbSrc: string | null; captureIso: string | null }>;
      headerPhotos: Array<{ key: string; src: string }>;
      skippedNotReady: number;
    };
    runVisionBatches: (opts: Record<string, unknown>) => Promise<{
      analyses: Record<string, { description: string; scene: string; timeOfDay: 'day' | 'night' | 'unknown'; peopleProminent: boolean; quality: number; duplicateGroup: string | null }>;
      cachedCount: number;
      analyzedCount: number;
      totalBatches: number;
      completedBatches: number;
      failedBatches: Array<{ batchIndex: number; photos: Array<{ photoId: string; key: string }>; reason: string }>;
      visionUnsupported: boolean;
      cancelled: boolean;
    }>;
  };
}

describe('Photo-backed AI draft integration (150+ photos, mocked AI, cache, Mode 1 & 2, Translate)', () => {
  it('enforces authentication (401) on all new photo-draft and analysis-cache endpoints', async () => {
    const { app } = await buildTestApp();
    try {
      for (const [url, payload] of [
        ['/media/photo-analysis/lookup', { modelKey: 'm', promptVersion: 1, keys: ['a'] }],
        ['/media/photo-analysis/store', { modelKey: 'm', promptVersion: 1, entries: [] }],
        ['/posts/draft/segments', { bodyMarkdown: 'Hello' }],
        ['/posts/draft/compile', { mode: 'new', locale: 'de', photos: [], modelOutput: {} }],
      ] as const) {
        const res = await app.inject({ method: 'POST', url, payload });
        expect(res.statusCode, url).toBe(401);
      }
    } finally {
      await app.close();
    }
  });

  it('end-to-end with 156 photos (150 ready + 2 header-* + 4 non-ready): pagination, partial batch retry, cache hit, cancel, Mode 1 preview, Mode 2 verbatim text, and Translate parity', async () => {
    const { app, cookie, media } = await buildTestApp();
    const client = loadClientVm();
    try {
      await media.createFolder('nyc-2024');
      await media.createFolder('nyc-2024/brooklyn');

      // Seed 150 ready story photos across parent + subfolder using all 3 filename date styles & EXIF
      for (let i = 1; i <= 150; i++) {
        const day = 1 + Math.floor((i - 1) / 30);
        const hour = 8 + ((i - 1) % 12);
        const min = (i * 3) % 60;
        const sec = (i * 7) % 60;
        const pad = (n: number) => String(n).padStart(2, '0');
        let key: string;
        let takenAt: Date | null = null;
        if (i % 3 === 1) {
          key = `new-york-city-${day}-12-2024-${pad(hour)}${pad(min)}${pad(sec)}-h${i}`;
        } else if (i % 3 === 2) {
          key = `holland-${pad(day)}-12-2024-${pad(hour)}${pad(min)}${pad(sec)}_h${i}`;
        } else {
          key = `mexico-${pad(day)}-12-2024-${pad(hour)}-${pad(min)}-${pad(sec)}-h${i}`;
        }
        if (i <= 5) {
          takenAt = new Date(Date.UTC(2024, 11, 1, 7, i, 0));
        }
        await media.upsert({
          key,
          folder: i > 100 ? 'nyc-2024/brooklyn' : 'nyc-2024',
          title: `Photo ${i}`,
          alt: { de: `DE Beschreibung ${i}`, en: `EN description ${i}` },
          caption: { de: `DE Bildunterschrift ${i}`, en: `EN caption ${i}` },
          width: i % 10 === 0 ? 1200 : 1800,
          height: 1200,
          origBytes: 120_000,
          status: 'ready',
          exif: { ...noExif, takenAt },
          uploadedBy: null,
          ...(i % 15 === 0 ? { format: 'jpeg' as const, encoding: { convertJpeg: false, webpQuality: 75, avifQuality: 55 } } : {}),
        });
      }
      // 2 header-* photos (must be excluded from story, offered as title image)
      await media.upsert({
        key: 'header-nyc-skyline-1-12-2024-080000-hdr1', folder: 'nyc-2024', title: 'Header 1',
        width: 2400, height: 900, origBytes: 90_000, status: 'ready', exif: noExif, uploadedBy: null,
      });
      await media.upsert({
        key: 'header-brooklyn-bridge-2-12-2024-090000-hdr2', folder: 'nyc-2024/brooklyn', title: 'Header 2',
        width: 2400, height: 900, origBytes: 90_000, status: 'ready', exif: noExif, uploadedBy: null,
      });
      // 4 non-ready photos (must be skipped)
      for (let i = 1; i <= 4; i++) {
        await media.upsert({
          key: `unfinished-${i}`, folder: 'nyc-2024', title: `Unfinished ${i}`,
          width: 1600, height: 1000, origBytes: 50_000, status: i <= 2 ? 'processing' : 'failed',
          exif: noExif, uploadedBy: null,
        });
      }

      // 1. Folder listing + full pagination (pageSize=60 -> 3 pages)
      const foldersRes = await app.inject({ method: 'GET', url: '/media/folders', cookies: cookie });
      expect(foldersRes.statusCode).toBe(200);
      expect(foldersRes.json()).toEqual(['nyc-2024', 'nyc-2024/brooklyn']);

      const pagesFetched: number[] = [];
      const collected = await client.collectFolderPhotos(async (page, pageSize) => {
        pagesFetched.push(page);
        const res = await app.inject({
          method: 'GET',
          url: `/media?folder=nyc-2024&recursive=1&sort=title&order=asc&page=${page}&pageSize=${pageSize}`,
          cookies: cookie,
        });
        expect(res.statusCode).toBe(200);
        return res.json();
      }, undefined, 60);
      expect(pagesFetched).toEqual([1, 2, 3]);
      expect(collected.items).toHaveLength(156);

      const { storyPhotos, headerPhotos, skippedNotReady } = client.partitionFolderPhotos(collected.items);
      expect(skippedNotReady).toBe(4);
      expect(headerPhotos).toHaveLength(2);
      expect(storyPhotos).toHaveLength(150);
      expect(storyPhotos[0]!.photoId).toBe('P001');
      expect(storyPhotos[149]!.photoId).toBe('P150');

      // 2. Vision batching (25 batches of 6) with partial failure on batch #3 -> retry -> cache hit
      const modelKey = 'openai:gpt-4o-mini';
      const lookupCache = async (keys: string[], mk: string, pv: number) => {
        const res = await app.inject({ method: 'POST', url: '/media/photo-analysis/lookup', cookies: cookie, payload: { keys, modelKey: mk, promptVersion: pv } });
        expect(res.statusCode).toBe(200);
        return res.json().entries;
      };
      const storeCache = async (entries: unknown[], mk: string, pv: number) => {
        const res = await app.inject({ method: 'POST', url: '/media/photo-analysis/store', cookies: cookie, payload: { entries, modelKey: mk, promptVersion: pv } });
        expect(res.statusCode).toBe(200);
      };

      let visionCalls = 0;
      let failOnceDone = false;
      const analyzeBatch = vi.fn(async ({ photos }: { photos: Array<{ id: string }> }) => {
        visionCalls++;
        if (visionCalls === 3 && !failOnceDone) {
          failOnceDone = true;
          throw new Error('Photo analysis HTTP 503');
        }
        const out: Record<string, { description: string; scene: string; timeOfDay: 'day' | 'night'; peopleProminent: boolean; quality: number; duplicateGroup: string | null }> = {};
        for (const p of photos) {
          const num = Number(p.id.slice(1));
          out[p.id] = {
            description: `Scene ${p.id} in New York`,
            scene: num <= 50 ? 'manhattan' : num <= 100 ? 'central-park' : 'brooklyn',
            timeOfDay: num % 4 === 0 ? 'night' : 'day',
            peopleProminent: num === 10 || num === 20, // 2 people photos
            quality: num === 4 ? 2 : 5,
            duplicateGroup: num === 4 || num === 5 ? 'dup-bridge' : null, // P004 (q=2) vs P005 (q=5)
          };
        }
        return out;
      });

      const run1 = await client.runVisionBatches({
        photos: storyPhotos,
        batchSize: 6,
        modelKey,
        promptVersion: 1,
        lookupCache,
        storeCache,
        prepareImage: async () => ({ dataUrl: 'data:image/jpeg;base64,AA==' }),
        analyzeBatch,
      });
      expect(run1.totalBatches).toBe(25);
      expect(run1.completedBatches).toBe(24);
      expect(run1.failedBatches).toHaveLength(1);
      expect(run1.failedBatches[0]!.photos).toHaveLength(6);

      // Retry ONLY the failed batch — already-cached 144 photos are NOT re-analysed!
      const callsBeforeRetry = visionCalls;
      const retryRun = await client.runVisionBatches({
        photos: run1.failedBatches[0]!.photos,
        batchSize: 6,
        modelKey,
        promptVersion: 1,
        existingAnalyses: run1.analyses,
        lookupCache,
        storeCache,
        prepareImage: async () => ({ dataUrl: 'data:image/jpeg;base64,AA==' }),
        analyzeBatch,
      });
      expect(visionCalls - callsBeforeRetry).toBe(1);
      expect(retryRun.failedBatches).toHaveLength(0);
      expect(Object.keys(retryRun.analyses)).toHaveLength(150);

      // Second full run over all 150 photos hits the server cache 100% -> 0 vision calls!
      const callsBeforeCachedRun = visionCalls;
      const run2 = await client.runVisionBatches({
        photos: storyPhotos,
        batchSize: 6,
        modelKey,
        promptVersion: 1,
        lookupCache,
        storeCache,
        prepareImage: async () => ({ dataUrl: 'data:image/jpeg;base64,AA==' }),
        analyzeBatch,
      });
      expect(run2.cachedCount).toBe(150);
      expect(run2.analyzedCount).toBe(0);
      expect(visionCalls).toBe(callsBeforeCachedRun);

      // Cancellation mid-run stops cleanly
      const cancelCtrl = new AbortController();
      cancelCtrl.abort();
      const cancelledRun = await client.runVisionBatches({
        photos: storyPhotos,
        batchSize: 6,
        modelKey: 'openai:other-model',
        promptVersion: 1,
        lookupCache,
        storeCache,
        prepareImage: async () => ({ dataUrl: 'data:image/jpeg;base64,AA==' }),
        analyzeBatch,
        signal: cancelCtrl.signal,
      });
      expect(cancelledRun.cancelled).toBe(true);

      // Reject storing cache entries for nonexistent or non-ready media keys
      const badStore = await app.inject({
        method: 'POST',
        url: '/media/photo-analysis/store',
        cookies: cookie,
        payload: {
          modelKey: 'openai:gpt-4o-mini',
          promptVersion: 1,
          entries: [{ key: 'does-not-exist', description: 'Fake', scene: 'fake', timeOfDay: 'day', peopleProminent: false, quality: 5, duplicateGroup: null }],
        },
      });
      expect(badStore.statusCode).toBe(400);

      // Verify cross-batch duplicateGroup scoping: both batch 1 and batch 2 emitting "dup-bridge" get distinct scopes
      const batch1Dup = run2.analyses[storyPhotos[3]!.key]!.duplicateGroup;
      expect(batch1Dup).toMatch(/^b[0-9a-f]{8}:dup-bridge$/);

      // 3. Mode 1: compile structured draft with lead single photos + multiple 8-photo galleries
      const gallery1 = ['P002', 'P003', 'P004', 'P005', 'P006', 'P007', 'P008', 'P009', 'P010']; // includes dup P004 & people P010
      const gallery2 = ['P012', 'P013', 'P014', 'P015', 'P016', 'P017', 'P018', 'P019'];
      const compileRes = await app.inject({
        method: 'POST',
        url: '/posts/draft/compile',
        cookies: cookie,
        payload: {
          mode: 'new',
          locale: 'de',
          photos: storyPhotos.map((p) => ({ id: p.photoId, key: p.key, analysis: run2.analyses[p.key] })),
          modelOutput: {
            title: 'Dezember in New York',
            excerpt: 'Kalter Wind am Hudson und Lichter über Brooklyn.',
            blocks: [
              { type: 'text', markdown: 'Am ersten Abend liefen wir durch Midtown bis zum Fluss.' },
              { type: 'photo', id: 'P001', alt: 'Beleuchtete Wolkenkratzer am Abend' },
              { type: 'text', markdown: '## Manhattan am Morgen\n\nFrüh am Tag waren die Straßen noch still.' },
              { type: 'gallery', ids: gallery1 },
              { type: 'text', markdown: '## Über die Brooklyn Bridge\n\nAm Nachmittag überquerten wir den East River.' },
              { type: 'photo', id: 'P011', alt: 'Blick auf die Hängebrücke im Winterlicht' },
              { type: 'gallery', ids: gallery2 },
            ],
            warnings: ['Die Fotos stammen aus dem Dezember, während eine Notiz den November erwähnt.'],
          },
        },
      });
      expect(compileRes.statusCode).toBe(200);
      const compiled = compileRes.json();

      // Verify single photos, galleries, unused lists, and BOTH-locale images maps
      expect(compiled.placedIds).not.toContain('P004'); // lower-quality near-duplicate dropped
      expect(compiled.placedIds).not.toContain('P010'); // prominent people dropped by default
      expect(compiled.placedIds).toContain('P005'); // best shot kept
      expect(compiled.unused.nearDuplicates.map((u: { id: string }) => u.id)).toEqual(['P004']);
      expect(compiled.unused.prominentPeople.map((u: { id: string }) => u.id)).toEqual(['P010', 'P020']);
      expect(compiled.unused.unmatched.length).toBeGreaterThan(100);
      expect(Object.keys(compiled.images.de)).toHaveLength(compiled.placedIds.length);
      expect(Object.keys(compiled.images.en)).toHaveLength(compiled.placedIds.length);

      // Verify rendered preview HTML meets every acceptance criterion:
      const bodyHtml = compiled.previewHtml.slice(compiled.previewHtml.indexOf('<body>'));
      // - Every gallery rendered as a real `.jgal` gallery (2 galleries)
      const galleryMatches = bodyHtml.match(/class="jgal\b/g) ?? [];
      expect(galleryMatches).toHaveLength(2);
      // - No raw gallery code blocks
      expect(bodyHtml).not.toContain('language-gallery');
      expect(bodyHtml).not.toContain('#captions: hidden');
      expect(bodyHtml).not.toContain('<pre');
      // - No extensionless image URLs on any <img>
      const imgSrcs = [...bodyHtml.matchAll(/<img\b[^>]*\bsrc="([^"]+)"/g)].map((m) => m[1]!);
      expect(imgSrcs.length).toBe(compiled.placedIds.length);
      for (const src of imgSrcs) {
        expect(src, src).toMatch(/-\d+\.(?:webp|jpeg)$/);
      }
      // - No visible captions in galleries
      expect(bodyHtml).not.toContain('jgal__cap');
      expect(bodyHtml).not.toContain('<figcaption');

      // 4. Mode 2: add photos to an existing story while preserving existing text verbatim
      const existingStory = 'Erster Absatz über unsere Ankunft.\n\n## Spaziergang am Fluss\n\nZweiter Absatz bleibt Wort für Wort gleich.';
      const segRes = await app.inject({
        method: 'POST', url: '/posts/draft/segments', cookies: cookie,
        payload: { bodyMarkdown: existingStory },
      });
      expect(segRes.statusCode).toBe(200);
      expect(segRes.json().segments).toHaveLength(3);

      const mode2Res = await app.inject({
        method: 'POST',
        url: '/posts/draft/compile',
        cookies: cookie,
        payload: {
          mode: 'insert-photos',
          locale: 'de',
          existingTitle: 'Bestehende Geschichte',
          existingBody: existingStory,
          photos: storyPhotos.slice(0, 12).map((p) => ({ id: p.photoId, key: p.key, analysis: run2.analyses[p.key] })),
          modelOutput: {
            insertions: [
              { afterSegment: 0, type: 'photo', id: 'P001', alt: 'Abendlicht über der Stadt' },
              { afterSegment: 2, type: 'gallery', ids: ['P002', 'P003', 'P006', 'P007', 'P008', 'P009'] },
            ],
            warnings: [],
          },
        },
      });
      expect(mode2Res.statusCode).toBe(200);
      const mode2 = mode2Res.json();
      expect(mode2.mode2Verified).toBe(true);
      expect(mode2.bodyMarkdown).toContain('Erster Absatz über unsere Ankunft.');
      expect(mode2.bodyMarkdown).toContain('## Spaziergang am Fluss');
      expect(mode2.bodyMarkdown).toContain('Zweiter Absatz bleibt Wort für Wort gleich.');
      const mode2BodyHtml = mode2.previewHtml.slice(mode2.previewHtml.indexOf('<body>'));
      expect(mode2BodyHtml).toContain('class="jgal');
      expect(mode2BodyHtml).not.toContain('jgal__cap');
      expect(mode2BodyHtml).not.toContain('<figcaption');

      // 5. Translate (DE -> EN) keeps photo & gallery blocks in identical order, translates single-photo alts, copies images map
      const translateInput = {
        sourceLocale: 'de' as const,
        targetLocale: 'en' as const,
        source: {
          title: compiled.title,
          excerpt: compiled.excerpt,
          bodyMarkdown: compiled.bodyMarkdown,
          images: compiled.images.de,
        },
      };
      const plan = await prepareTranslation(translateInput);
      // Single-photo alt texts MUST be among the translatable slots
      expect(plan.slots.some((s) => s.text === 'Beleuchtete Wolkenkratzer am Abend')).toBe(true);
      expect(plan.slots.some((s) => s.text === 'Blick auf die Hängebrücke im Winterlicht')).toBe(true);
      const translatedOutput = {
        translations: plan.slots.map((s) => ({
          id: s.id,
          text: s.text === 'Beleuchtete Wolkenkratzer am Abend'
            ? 'Illuminated skyscrapers in the evening'
            : s.text === 'Blick auf die Hängebrücke im Winterlicht'
              ? 'View of the suspension bridge in winter light'
              : `EN: ${s.text}`,
        })),
      };
      const enPost = await validateTranslation(translateInput, translatedOutput);
      // Extract all photo URLs (single photos + gallery lines) in order from DE and EN bodies
      const extractPhotoUrls = (md: string) => [...md.matchAll(/https:\/\/img\.example\/[^\s)]+/g)].map((m) => m[0]);
      expect(extractPhotoUrls(enPost.bodyMarkdown)).toEqual(extractPhotoUrls(compiled.bodyMarkdown));
      expect(enPost.bodyMarkdown).toContain('![Illuminated skyscrapers in the evening](');
      expect(enPost.bodyMarkdown).toContain('![View of the suspension bridge in winter light](');
      expect(enPost.bodyMarkdown.match(/#captions: hidden/g)).toHaveLength(2);
      expect(Object.keys(enPost.images).sort()).toEqual(Object.keys(compiled.images.de).sort());
    } finally {
      await app.close();
    }
  });

  it('exercises the EditorDraft dialog UI for Mode 1 (folder + pre-flight confirm + preview + Apply) and Mode 2 (non-empty story)', async () => {
    const { app, cookie, media } = await buildTestApp();
    try {
      await media.createFolder('paris');
      await media.upsert({
        key: 'paris-01-05-2025-100000-a1', folder: 'paris', title: 'Seine',
        alt: { de: 'Seine am Morgen', en: 'Seine in the morning' },
        caption: { de: 'Morgen', en: 'Morning' },
        width: 1600, height: 1067, origBytes: 80_000, status: 'ready', exif: noExif, uploadedBy: null,
      });
      await media.upsert({
        key: 'paris-01-05-2025-110000-a2', folder: 'paris', title: 'Louvre',
        alt: { de: 'Innenhof', en: 'Courtyard' },
        caption: { de: 'Hof', en: 'Yard' },
        width: 1600, height: 1067, origBytes: 80_000, status: 'ready', exif: noExif, uploadedBy: null,
      });
      await media.upsert({
        key: 'paris-01-05-2025-120000-a3', folder: 'paris', title: 'Montmartre',
        alt: { de: 'Treppe', en: 'Stairs' },
        caption: { de: 'Hügel', en: 'Hill' },
        width: 1600, height: 1067, origBytes: 80_000, status: 'ready', exif: noExif, uploadedBy: null,
      });
      await media.upsert({
        key: 'header-paris-01-05-2025-090000-h1', folder: 'paris', title: 'Paris Header',
        alt: { de: 'Paris Panorama', en: 'Paris panorama' },
        width: 2400, height: 900, origBytes: 90_000, status: 'ready', exif: noExif, uploadedBy: null,
      });

      const html = readFileSync('public/editor.html', 'utf8');
      const markup = html.slice(0, html.lastIndexOf('<script type="module">'));
      const dom = editorDocument(markup);
      const el = (id: string) => dom.document.getElementById(id)!;
      const editorCopy = Object.fromEntries(
        Object.entries(ui.en)
          .filter(([key]) => key.startsWith('editor.chrome.'))
          .map(([key, value]) => [key.slice('editor.chrome.'.length), value]),
      );

      const fetchImpl = async (url: string, init?: RequestInit) => {
        if (url === '/ai-config?purpose=drafting') {
          return new Response(JSON.stringify({
            providerId: 'local', providerName: 'Local LM Studio', providerKind: 'lm-studio',
            baseUrl: 'http://localhost:1234/v1', model: 'draft-model', timeoutMs: 120000, prompt: 'Write warmly.', apiKey: null,
          }), { status: 200 });
        }
        if (url === '/ai-config?purpose=caption') {
          return new Response(JSON.stringify({
            captionProvider: 'lm-studio', captionBaseUrl: 'http://localhost:1234/v1',
            lmModel: 'qwen/qwen3-vl-4b', captionTimeoutMs: 60000, captionMaxTokens: 4096, captionMaxEdge: 640, captionApiKey: null,
          }), { status: 200 });
        }
        if (url === 'http://localhost:1234/v1/chat/completions') {
          const parsed = JSON.parse(String(init?.body ?? '{}'));
          const sys = String(parsed.messages?.[0]?.content ?? '');
          if (sys.includes('Analyze each attached travel photograph')) {
            return new Response(JSON.stringify({
              choices: [{
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    photos: [
                      { id: 'P001', description: 'River bank', scene: 'river', timeOfDay: 'day', peopleProminent: false, quality: 5, duplicateGroup: null },
                      { id: 'P002', description: 'Courtyard', scene: 'museum', timeOfDay: 'day', peopleProminent: false, quality: 5, duplicateGroup: null },
                      { id: 'P003', description: 'Hilltop stairs', scene: 'montmartre', timeOfDay: 'day', peopleProminent: false, quality: 5, duplicateGroup: null },
                    ],
                  }),
                },
              }],
            }), { status: 200 });
          }
          if (sys.includes('insert single photos and galleries into an EXISTING')) {
            return new Response(JSON.stringify({
              choices: [{
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    insertions: [{ afterSegment: 0, type: 'photo', id: 'P001', alt: 'Hilltop stairs in Montmartre' }],
                    warnings: [],
                  }),
                },
              }],
            }), { status: 200 });
          }
          return new Response(JSON.stringify({
            choices: [{
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  title: 'Spring in Paris',
                  excerpt: 'A quiet morning walk.',
                  blocks: [
                    { type: 'text', markdown: 'We walked along the river before breakfast.' },
                    { type: 'photo', id: 'P001', alt: 'Calm river bank' },
                    { type: 'gallery', ids: ['P002'] },
                  ],
                  warnings: [],
                }),
              },
            }],
          }), { status: 200 });
        }
        // Forward CMS API calls directly to the Fastify test app with session cookie!
        const res = await app.inject({
          method: (init?.method ?? 'GET') as 'GET' | 'POST',
          url,
          cookies: cookie,
          ...(init?.body ? { payload: JSON.parse(String(init.body)) } : {}),
        });
        return new Response(res.body, { status: res.statusCode, headers: { 'content-type': 'application/json' } });
      };

      const ctx: Record<string, unknown> = {
        document: dom.document,
        location: { origin: 'https://img.example', protocol: 'https:' },
        EditorGalleryImageOrigin: 'https://img.example',
        URL, AbortController, AbortSignal, TextDecoder, structuredClone, console,
        fetch: fetchImpl,
        setTimeout, clearTimeout,
        sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        AltSuggest: { prepHosted: async () => ({ dataUrl: 'data:image/jpeg;base64,AA==', width: 640, height: 427 }) },
      };
      ctx.window = ctx;
      vm.createContext(ctx);
      for (const file of ['admin-ui.js', 'llm.js', 'gallery-library.js', 'photo-draft-client.js', 'editor-draft.js']) {
        vm.runInContext(readFileSync('public/' + file, 'utf8'), ctx, { filename: file });
      }
      const waitUntil = async (predicate: () => boolean, label: string) => {
        for (let i = 0; i < 200; i++) {
          if (predicate()) return;
          await new Promise((r) => setTimeout(r, 5));
        }
        throw new Error('Timed out waiting for: ' + label);
      };

      let state = {
        identity: null as string | null, formVersion: 1, base: null, generation: 1,
        locale: 'en', locales: ['de', 'en'], blocked: false,
        title: '', excerpt: '', body: '', slug: '', neverPublished: true, slugAuto: true, hasTitleImage: false,
      };
      const commits: Array<{ locale: string; patch: Record<string, unknown> }> = [];
      const controller = (ctx.EditorDraft as { create(o: Record<string, unknown>): { refresh(): void } }).create({
        copy: editorCopy,
        snapshot: () => ({ ...state }),
        details: () => ({ date: null, country: '', region: '', route: null }),
        heroCaption: async () => '',
        existingImages: () => ({ de: {}, en: {} }),
        previewMeta: () => ({ title: state.title }),
        pickPhotos: () => {},
        commit: (locale: string, patch: Record<string, unknown>) => {
          commits.push({ locale, patch });
          state = {
            ...state,
            title: String(patch.title ?? state.title),
            excerpt: String(patch.excerpt ?? state.excerpt),
            body: String(patch.bodyMarkdown ?? state.body),
            hasTitleImage: Boolean(patch.titleImage || state.hasTitleImage),
          };
          return { chooseSlug: false };
        },
        didCommit: () => true,
        notice: () => {},
        on401: () => {},
        isAdmin: () => true,
      });

      controller.refresh();
      expect(el('enDraftStart').hidden).toBe(false);
      expect(el('enAddPhotosStart').hidden).toBe(true);

      // Mode 1: open dialog, select 'paris' folder, confirm, generate, verify rendered preview iframe & Apply
      el('enDraftAction').click();
      await waitUntil(() => el('storyDraftDialog').dataset.state === 'ready' && el('draftFolderSelect').children.length > 1, 'mode 1 ready');
      el('draftEvents').value = 'Morning walk by the Seine';
      el('draftFolderSelect').value = 'paris';
      el('draftFolderSelect').fire('change');
      await waitUntil(() => !el('draftPhotoConfirm').hidden, 'mode 1 confirm panel');

      expect(el('draftPhotoConfirm').hidden).toBe(false);
      expect(el('draftConfirmPhotos').textContent).toContain('3 photos selected');
      expect(el('draftConfirmCost').textContent).toContain('free (local model)');

      // Clicking Generate BEFORE confirming must refuse and keep state untouched
      el('draftGenerate').click();
      await waitUntil(() => el('storyDraftDialog').dataset.state === 'error', 'mode 1 confirm refusal');
      expect(commits).toHaveLength(0);

      // Confirm and generate
      el('draftConfirmCheck').checked = true;
      el('draftGenerate').click();
      await waitUntil(() => el('storyDraftDialog').dataset.state === 'review', 'mode 1 review');
      expect(el('draftPreviewWrap').hidden).toBe(false);
      const srcdoc = el('draftPreviewFrame').getAttribute('srcdoc') || '';
      expect(srcdoc).toContain('class="jgal');
      expect(srcdoc).not.toContain('language-gallery');

      // Apply fills both DE & EN images maps + header-* title image
      el('draftApply').click();
      expect(commits).toHaveLength(1);
      const mode1Patch = commits[0]!.patch as {
        images: { de: Record<string, unknown>; en: Record<string, unknown> };
        titleImage?: { src: string };
      };
      expect(Object.keys(mode1Patch.images.de)).toHaveLength(2);
      expect(Object.keys(mode1Patch.images.en)).toHaveLength(2);
      expect(mode1Patch.titleImage?.src).toBe('https://img.example/header-paris-01-05-2025-090000-h1');

      // Mode 2 button now appears because story body is non-empty!
      controller.refresh();
      expect(el('enDraftStart').hidden).toBe(true);
      expect(el('enAddPhotosStart').hidden).toBe(false);

      // Open Mode 2, select folder — the 2 already-placed photos are automatically excluded, leaving only the 3rd (cached!)
      const bodyBeforeMode2 = state.body;
      el('enAddPhotosAction').click();
      await waitUntil(() => el('storyDraftDialog').dataset.state === 'ready' && el('draftFolderSelect').children.length > 1, 'mode 2 ready');
      expect(el('draftEventsSection').hidden).toBe(true);
      el('draftFolderSelect').value = 'paris';
      el('draftFolderSelect').fire('change');
      await waitUntil(() => !el('draftPhotoConfirm').hidden, 'mode 2 confirm panel');
      expect(el('draftConfirmPhotos').textContent).toContain('1 photos selected (0 to analyse, 1 already cached)');
      el('draftConfirmCheck').checked = true;
      el('draftGenerate').click();
      await waitUntil(() => el('storyDraftDialog').dataset.state === 'review', 'mode 2 review');
      el('draftApply').click();
      expect(commits).toHaveLength(2);
      expect(state.body).toContain(bodyBeforeMode2.split('\n\n')[0]!);
      expect(state.body).toContain('https://img.example/paris-01-05-2025-120000-a3');
    } finally {
      await app.close();
    }
  });
});
