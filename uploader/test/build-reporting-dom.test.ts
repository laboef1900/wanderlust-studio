import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeReleaseManifest } from '../../site/src/lib/publication-manifest.js';
import { buildRoutesFixture } from './build-routes-fixture.js';
import { editorDocument, type EditorElement } from './editor-dom-harness.js';
import { loadPublicationState, publication } from './publication-client-fixture.js';
import { ui } from '../../site/src/i18n/ui.js';

const deskWindows: EventTarget[] = [];
afterEach(() => {
  for (const window of deskWindows.splice(0)) window.dispatchEvent(new Event('pagehide'));
});

const buildCopy = Object.fromEntries(Object.entries(ui).map(([locale, strings]) => [locale,
  Object.fromEntries(Object.entries(strings).filter(([key]) => key.startsWith('admin.build.')).map(([key, value]) => [key.slice('admin.build.'.length), value])),
]));
const release = '1793000000000-1-0001';
const startedAt = new Date(1793000000000).toISOString();
const live = { release, stampedAt: startedAt };
const last = { attemptId: release, startedAt, finishedAt: startedAt, result: 'failed', release: null,
  failure: { code: 'build_failed', message: 'SECRET /data/private' }, beforeBoot: false, triggers: ['publish'] };
interface Reporting {
  renderOutcome(root: EditorElement, action: string, body: unknown, values?: Record<string, unknown>): void;
  renderStatus(root: EditorElement, status: unknown): void;
}
interface Format { dateTime(value: unknown): string }
const fill = (text: string, values: Record<string, unknown>) => text.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name]));
function harness(locale: 'de' | 'en' = 'en') {
  const dom = editorDocument('<html><body><p id="status"></p></body></html>');
  const document = Object.assign(dom.document, { documentElement: { lang: locale } });
  const context: Record<string, unknown> = { document, BuildCopy: buildCopy };
  context.window = context;
  vm.createContext(context);
  // Every admin page loads admin-ui.js before build-reporting.js formats a moment through it.
  vm.runInContext(readFileSync('public/admin-ui.js', 'utf8'), context);
  vm.runInContext(readFileSync('public/build-reporting.js', 'utf8'), context);
  return { root: document.getElementById('status')!, api: context.BuildReporting as Reporting, format: context.AdminFormat as Format, copy: ui[locale] };
}

// The same renderer is used by every action consumer. Exercise independent facts,
// not incidental sentence punctuation, and never trust error/message strings.
describe.each(['de', 'en'] as const)('shared %s build evidence renderer', (locale) => {
  it.each(['publish', 'unpublish', 'delete', 'bulk', 'page', 'language', 'navigation', 'rebuild'])('%s separates the receipt, rebuild and release observation', (action) => {
    const { root, api, format, copy } = harness(locale);
    const values = { title: '<img src=x>', action: copy['admin.build.action.publish'], n: 2, m: 1 };
    const builtAt = format.dateTime(1793000000000);
    expect(builtAt).toMatch(/^\d{1,2} \w{3} 2026, \d{2}:\d{2}$/);
    for (const ok of [true, false]) {
      for (const observed of [release, null, undefined]) {
        const build = { ok, attemptId: release, release: ok ? release : undefined, code: 'build_failed', error: 'SECRET', liveRelease: observed };
        api.renderOutcome(root, action, action === 'rebuild' ? build : { build }, values);
        const text = root.textContent;
        expect(text).not.toContain('SECRET');
        expect(text).not.toContain(release);
        expect(root.querySelector('img')).toBeNull();
        if (action !== 'rebuild') expect(text.startsWith(fill(copy[`admin.build.${action}` as keyof typeof copy], values))).toBe(true);
        if (observed === release) expect(text).toContain(fill(copy['admin.build.live'], { stampedAt: builtAt }));
        if (ok) {
          expect(text).toContain(copy['admin.build.built']);
        } else {
          expect(text).toContain(fill(copy[action === 'rebuild' ? 'admin.build.failedRebuild' : 'admin.build.failedChange'], { error: copy['admin.build.failure.build_failed'] }));
          expect(root.querySelector('a')?.href).toBe('/admin/settings.html#site');
        }
        if (observed === null) expect(text).toContain(copy['admin.build.noLive']);
        if (observed === undefined) expect(text).toContain(copy['admin.build.liveUnavailable']);
      }
    }
  });

  it('reports a different observed release even if its timestamp formats to the same minute', () => {
    const { root, api, format, copy } = harness(locale);
    const other = '1793000000000-1-0002';
    api.renderOutcome(root, 'publish', { build: { ok: true, release, liveRelease: other } });
    expect(root.textContent).toBe([copy['admin.build.publish'], copy['admin.build.built'],
      fill(copy['admin.build.differentRelease'], { stampedAt: format.dateTime(1793000000000) })].join(' '));
    expect(root.textContent).not.toContain(other);
  });

  it('gives a dormant journey and coalesced story mutations only site-level evidence', () => {
    const { root, api, format, copy } = harness(locale);
    const build = { ok: true, attemptId: release, release, liveRelease: release };
    const observed = fill(copy['admin.build.live'], { stampedAt: format.dateTime(1793000000000) });
    const site = `${copy['admin.build.built']} ${observed}`;
    const story = loadPublicationState({ document: { documentElement: { lang: locale } } });
    const title = 'Bukarest';
    api.renderOutcome(root, 'publish', { published: true, build }, { title });
    expect(root.textContent).toBe(`${copy['admin.build.publish']} ${site}`);
    for (const projection of [publication('draft'), { availability: 'missing' }, { availability: 'unavailable' }]) {
      expect(story.label(projection)).toBe(projection.availability === 'available' ? copy['editor.chrome.publicationDraft']
        : projection.availability === 'missing' ? copy['editor.chrome.publicationMissing'] : copy['editor.chrome.publicationUnavailable']);
      api.renderOutcome(root, 'publish', { published: true, build, publication: projection });
      expect(root.textContent).toBe(`${copy['admin.build.publish']} ${site}`);
      api.renderOutcome(root, 'unpublish', { unpublished: true, build, publication: projection }, { title });
      expect(root.textContent).toBe(`${fill(copy['admin.build.unpublish'], { title })} ${site}`);
      api.renderOutcome(root, 'bulk', { build, results: [{ ok: true, publication: projection }, { ok: false }] },
        { action: copy['admin.build.action.delete'], n: 1, m: 1 });
      expect(root.textContent).toBe((locale === 'de' ? 'Löschen im CMS: 1 erfolgreich, 1 fehlgeschlagen.' : 'Delete in the CMS: 1 succeeded, 1 failed.') + ' ' + site);
    }
    expect(site).not.toMatch(/this version|no longer shows|diese Version|nicht mehr/i);
  });

  it.each(['delete', 'bulk', 'page', 'language'])('%s without a build does not invent a live outcome', (action) => {
    const { root, api, copy } = harness(locale);
    const values = { title: 'Draft', action: 'Delete', n: 1, m: 2 };
    api.renderOutcome(root, action, {}, values);
    expect(root.textContent.startsWith(fill(copy[action === 'delete' ? 'admin.build.deleteDraft' : `admin.build.${action}` as keyof typeof copy], values))).toBe(true);
    expect(root.textContent).toContain(copy['admin.build.noBuild']);
    expect(root.querySelector('a')).toBeNull();
  });

  it.each(['build_timeout', 'build_failed', 'build_unavailable', 'no_space', 'release_write_failed', 'build_stopped', 'internal', '__proto__'])('chooses bounded copy for %s', (code) => {
    const { root, api } = harness(locale);
    api.renderOutcome(root, 'rebuild', { ok: false, code, error: 'SECRET' });
    expect(root.textContent).not.toContain('SECRET');
    if (code === 'build_stopped') {
      expect(root.textContent).toContain(ui[locale]['admin.build.stoppedRecovery']);
      expect(root.textContent).not.toContain(ui[locale]['admin.build.retry']);
    }
    if (code === '__proto__') expect(root.textContent).toContain(ui[locale]['admin.build.failure.internal']);
  });

  it.each(['missing', 'unreadable'])('%s is not success even beside an existing live release', (record) => {
    const { root, api } = harness(locale);
    for (const observation of [live, null, undefined]) {
      api.renderStatus(root, { record, running: null, last: null, live: observation });
      expect(root.textContent).toContain(ui[locale][record === 'missing' ? 'admin.build.missing' : 'admin.build.unreadable']);
      expect(root.textContent).not.toContain(locale === 'de' ? 'erfolgreich' : 'succeeded');
      if (observation === null) expect(root.textContent).toContain(ui[locale]['admin.build.noLive']);
      if (observation === undefined) expect(root.textContent).toContain(ui[locale]['admin.build.liveUnavailable']);
    }
  });

  it('does not downgrade a recorded promotion when the live observation is unavailable', () => {
    const { root, api } = harness(locale);
    api.renderStatus(root, { record: 'not_persisted', running: null,
      last: { ...last, result: 'succeeded', release, failure: null },
    });
    expect(root.textContent).toContain(locale === 'de' ? 'erfolgreich' : 'succeeded');
    expect(root.textContent).toContain(ui[locale]['admin.build.liveUnavailable']);
    expect(root.textContent).toContain(ui[locale]['admin.build.notPersisted']);
    expect(root.querySelector('a')).toBeNull();
  });

  it('keeps interrupted history, running ownership and live evidence independent, each moment in the one date format', () => {
    const { root, api, format } = harness(locale);
    api.renderStatus(root, { record: 'not_persisted', live,
      running: { attemptId: release, startedAt, queued: true, owner: 'unverified' },
      last: { ...last, result: 'interrupted', finishedAt: null, failure: null, beforeBoot: true },
    });
    for (const key of ['queued', 'unverified', 'notPersisted', 'beforeBoot'] as const) expect(root.textContent).toContain(ui[locale][`admin.build.${key}`]);
    expect(root.textContent).toContain(locale === 'de' ? 'Ergebnis ist unbekannt' : 'result is unknown');
    const moment = format.dateTime(startedAt);
    expect(root.textContent).toContain(fill(ui[locale]['admin.build.running'], { startedAt: moment }));
    expect(root.textContent).toContain(fill(ui[locale]['admin.build.live'], { stampedAt: moment }));
    expect(root.textContent).not.toContain(release);
    expect(root.textContent).not.toMatch(/\d{1,2}\/\d{1,2}\/\d{4}|\d{4}-\d{2}-\d{2}T/);
    expect(root.querySelector('a')?.href).toBe('/admin/settings.html#site');
  });
});

it('reports both HTTP receipts for a publish and unpublish sharing one queued release, beside its draft badge', async () => {
  const cleanup: Array<() => Promise<void>> = [];
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const queued = Promise.withResolvers<void>();
  const joined = Promise.withResolvers<void>();
  const snapshots: string[] = [];
  try {
    const f = await buildRoutesFixture(cleanup, {
      runBuild: async (out, manifest): Promise<void> => {
        snapshots.push((await f.posts.get(f.tk))!.status);
        if (snapshots.length === 1) { started.resolve(); await finish.promise; }
        await mkdir(out, { recursive: true });
        await writeFile(join(out, 'index.html'), '<h1>Journal</h1>');
        await writeReleaseManifest([], manifest);
      },
    });
    // Observe admission, not just the CMS writes: both routes must actually
    // be waiting on the same follow-up run before we release the first.
    const build = f.builder.build.bind(f.builder);
    f.builder.build = (trigger) => {
      const result = build(trigger);
      if (trigger === 'publish') queued.resolve();
      if (trigger === 'unpublish') joined.resolve();
      return result;
    };
    const first = build('rebuild');
    await Promise.race([started.promise, first.then(() => { throw new Error('Initial build did not start'); })]);
    const publish = f.publish();
    await Promise.race([queued.promise, publish.then(() => { throw new Error('Publish did not queue'); })]);
    const unpublish = Promise.resolve(f.app.inject({ method: 'POST', url: `/posts/${f.tk}/unpublish`, cookies: f.cookies }));
    await Promise.race([joined.promise, unpublish.then(() => { throw new Error('Unpublish did not join'); })]);
    finish.resolve();
    const [initial, published, unpublished] = await Promise.all([first, publish, unpublish]);
    const p = published.json(), u = unpublished.json();
    expect(snapshots).toEqual(['draft', 'draft']);
    expect(p).toMatchObject({ published: true, build: { ok: true, release: expect.any(String) },
      publication: { status: 'draft', live: { de: 'not-live', en: 'not-live' } } });
    expect(p.build.release).not.toBe(initial.release);
    expect(p.build.liveRelease).toBe(p.build.release);
    expect(u).toMatchObject({ unpublished: true, build: p.build, publication: p.publication });
    const { api, root } = harness();
    expect(loadPublicationState().label(p.publication)).toBe('Draft');
    api.renderOutcome(root, 'publish', p);
    expect(root.textContent).toMatch(/^Published in the CMS\. The site was rebuilt and released\. The live site is serving the version built \d/);
    api.renderOutcome(root, 'unpublish', u, { title: 'A story' });
    expect(root.textContent).toMatch(/^Unpublished “A story” in the CMS\. The site was rebuilt and released\. The live site is serving the version built \d/);
  } finally {
    finish.resolve();
    for (const close of cleanup.reverse()) await close();
  }
});

it('reads as plain outcomes in English: what was done, what the live site does now, when it was built', () => {
  const { root, api, format } = harness('en');
  const builtAt = format.dateTime(1793000000000);
  api.renderOutcome(root, 'publish', { build: { ok: true, attemptId: release, release, liveRelease: release } });
  expect(root.textContent).toBe(`Published in the CMS. The site was rebuilt and released. The live site is serving the version built ${builtAt}.`);
  api.renderOutcome(root, 'unpublish', { build: { ok: true, attemptId: release, release, liveRelease: release } }, { title: 'Bukarest' });
  expect(root.textContent).toBe(`Unpublished “Bukarest” in the CMS. The site was rebuilt and released. The live site is serving the version built ${builtAt}.`);
  api.renderOutcome(root, 'delete', {}, { title: 'Bukarest' });
  expect(root.textContent).toBe('Deleted draft “Bukarest” from the CMS. This action did not trigger a rebuild.');
  api.renderOutcome(root, 'publish', { build: { ok: false, code: 'no_space', liveRelease: release } });
  // The sentence first; the recovery link follows it as its own element.
  expect(root.textContent).toBe(`Published in the CMS. The live site may not reflect the change. The rebuild failed: ${ui.en['admin.build.failure.no_space']} The live site is serving the version built ${builtAt}. ${ui.en['admin.build.retry']}`);
  expect(root.querySelector('a')?.textContent).toBe(ui.en['admin.build.retry']);
  api.renderOutcome(root, 'publish', { build: { ok: 'pending' } });
  expect(root.textContent).toBe('Published in the CMS. The rebuild outcome is unknown.');
  api.renderStatus(root, { record: 'ok', running: { attemptId: release, startedAt, queued: false, owner: 'this_process' }, last: null, live: null });
  expect(root.textContent).toBe(`Rebuild in progress since ${builtAt}. Nothing is live yet.`);
});

async function settle() { for (let i = 0; i < 60; i++) await Promise.resolve(); }
async function desk(isAdmin: boolean) {
  const html = readFileSync('public/index.html', 'utf8');
  const dom = editorDocument(html.slice(html.indexOf('<body')));
  const requests: string[] = [];
  let failing = true;
  const window = new EventTarget();
  deskWindows.push(window);
  const context: Record<string, unknown> = {
    document: Object.assign(dom.document, { documentElement: { lang: 'en' }, title: 'Desk' }), BuildCopy: buildCopy,
    EditorCopy: Object.fromEntries(Object.entries(ui).map(([locale, strings]) => [locale,
      Object.fromEntries(Object.entries(strings).filter(([key]) => key.startsWith('editor.chrome.'))
        .map(([key, text]) => [key.slice('editor.chrome.'.length), text])),
    ])),
    location: { pathname: '/admin/index.html', search: '', origin: 'https://blog.test' },
    AbortController, setTimeout, clearTimeout,
    addEventListener: window.addEventListener.bind(window),
    removeEventListener: window.removeEventListener.bind(window),
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    fetch: async (url: string) => {
      requests.push(url);
      if (url === '/auth/me') return Response.json({
        authenticated: true, userId: '11111111-1111-4111-8111-111111111111',
        username: 'writer', isAdmin, needsSetup: false,
      });
      if (url === '/language') return Response.json({
        primary: 'en', locales: ['en'], lockedAt: null, updatedAt: '2026-10-27T00:00:00.000Z',
      });
      if (url === '/onboarding') return Response.json({ status: 'retired' });
      if (url === '/posts') return Response.json([]);
      if (url === '/media/queue') return Response.json({ pending: 0, running: 0 });
      if (url === '/health') return Response.json({ release: true });
      if (url === '/publication/summary') return Response.json({ availability: 'available', release: 'unknown', posts: null, galleryDescriptions: null });
      if (url === '/rebuild/status') {
        if (failing) throw new Error('offline');
        return Response.json({ live, running: null, last, record: 'ok' });
      }
      throw new Error('Unexpected request ' + url);
    },
  };
  context.window = context;
  vm.createContext(context);
  for (const script of dom.scripts) {
    if (script.src === '/admin/editor-image-copy.js') continue;
    vm.runInContext(script.src ? readFileSync('public/' + script.src.slice('/admin/'.length), 'utf8') : script.text, context);
  }
  await settle();
  return { requests, document: dom.document, recover() { failing = false; }, refresh() { return vm.runInContext('publicationRefresh.refresh()', context) as Promise<void>; } };
}

describe('Desk build status authorization and recovery', () => {
  it('never requests build status for an author', async () => {
    const h = await desk(false);
    expect(h.requests).not.toContain('/rebuild/status');
    expect(h.document.getElementById('deskBuild')!.hidden).toBe(true);
  });

  it('isolates history failure from fresh posts and uses the shared read-only refresh without duplicate requests', async () => {
    const h = await desk(true);
    const root = h.document.getElementById('deskBuild')!;
    expect(root.hidden).toBe(false);
    expect(root.textContent).toContain(ui.en['admin.build.unavailable']);
    expect(h.document.getElementById('deskNewPost')!.hidden).toBe(false);
    h.recover();
    void h.refresh(); void h.refresh();
    await settle();
    expect(h.requests.filter((url) => url === '/rebuild/status')).toHaveLength(2);
    expect(root.textContent).not.toContain('SECRET');
    expect(root.querySelector('a')?.href).toBe('/admin/settings.html#site');
  });
});
