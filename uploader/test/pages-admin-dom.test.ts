import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { pagePairFromRows } from '../src/pages.js';
import { editorDocument, type EditorElement } from './editor-dom-harness.js';
import { browserScript, galleryCodecBindings } from './gallery-browser-module.js';
import { markdownEditorDouble, type MarkdownEditor } from './page-editor-double.js';
import { ui } from '../../site/src/i18n/ui.js';
const stamp = '2026-10-29T00:00:00.000Z';
const navigationUpdatedAt = '2026-10-29T00:01:00.000Z';
const nextNavigation = '2026-10-29T00:02:00.000Z';
const languageUpdatedAt = '2026-10-29T00:03:00.000Z';
const extendedYears = ['-000001-10-29T00:03:00.000Z', '+010000-10-29T00:03:00.000Z'];
const reviewed = { updatedAt: stamp, navigationUpdatedAt, languageUpdatedAt };
const revision = { id: 'rev-1', savedAt: '2026-10-29T10:05:00.000Z', title: 'Earlier German heading' };
const impact = (key: string, version = navigationUpdatedAt) => ({
  key, titles: { de: 'Kontakt', en: 'Contact' }, paths: ['/de-contact/', '/en/en-contact/'], revisions: 3,
  navigation: [{ slot: 'footer', index: 0, label: { en: version === navigationUpdatedAt ? 'Write to Simon' : 'New footer link' } }],
  bodyReferences: 2, updatedAt: stamp, navigationUpdatedAt: version, languageUpdatedAt,
});
const response = (body: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
type Reply = { ok: boolean; status: number; json(): Promise<unknown> } | undefined;
function stalledRead(phase: string, signal: RequestInit['signal']) {
  const stalled = new Promise<never>((_, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  return phase === 'headers' ? stalled : { ok: true, status: 200, json: () => stalled };
}
type Intercept = (url: string, init: RequestInit) => Reply | Promise<Reply>;
type Request = { url: string; init: RequestInit };
const deletions = (requests: Request[]) => requests.filter(({ init }) => init.method === 'DELETE').map(({ init }) => JSON.parse(String(init.body)));
const pageWrites = (requests: Request[]) => requests.filter(({ url, init }) => url.startsWith('/pages/') && init.method);
const copy = { en: Object.fromEntries(Object.entries(ui.en).filter(([key]) => key.startsWith('editor.chrome.')).map(([key, value]) => [key.slice(14), value])) };
const galleryCopy = { en: Object.fromEntries(Object.entries(ui.en).filter(([key]) => key.startsWith('editor.gallery.')).map(([key, value]) => [key.slice('editor.gallery.'.length), value])) };
const buildCopy = Object.fromEntries(['de', 'en'].map(locale => [locale, Object.fromEntries(Object.entries(ui[locale as 'de' | 'en']).filter(([key]) => key.startsWith('admin.build.')).map(([key, value]) => [key.slice(12), value]))]));
const owner = '11111111-1111-4111-8111-111111111111';
const otherOwner = '22222222-2222-4222-8222-222222222222';
const absentContact = () => ({ ...pagePairFromRows('contact', []), ownerUserId: owner, lastSaveId: null });
const germanOnly = { primary: 'de', locales: ['de'], updatedAt: languageUpdatedAt };
const bilingual = { ...germanOnly, locales: ['de', 'en'] };
const catalogue = (language: unknown, key = 'contact') => ({ language, pages: [{ key, known: true, defaults: { de: 'kontakt', en: 'contact' } }] });
type UnloadEvent = { defaultPrevented: boolean; returnValue?: string; preventDefault(): void };
async function settle() { for (let i = 0; i < 40; i++) await Promise.resolve(); }
async function answer(dom: { document: { getElementById(id: string): EditorElement | null }; flushDialogEvents(): void }, choice: 'ok' | 'cancel' | 'Escape') {
  const dialog = dom.document.getElementById('adminConfirm')!;
  expect(dialog.open).toBe(true);
  if (choice === 'Escape') dialog.fire('keydown', { key: 'Escape' });
  else { dialog.returnValue = choice; dialog.close(); }
  dom.flushDialogEvents();
  await settle();
}
async function editor(key = 'contact', status = 'draft', prepare = false, options: {
  storage?: Map<string, string>; session?: Map<string, string>; userId?: string; singleLocale?: boolean;
  revisions?: typeof revision[]; nativeConfirm?: boolean; intercept?: Intercept;
} = {}) {
  const html = readFileSync('public/about.html', 'utf8'); const dom = editorDocument(html);
  const el = (id: string) => { const node = dom.document.getElementById(id); if (!node) throw new Error(id); return node; };
  const locale = (locale: 'de' | 'en') => ({ locale, title: locale + ' title', bodyMarkdown: locale + ' body', images: {}, slug: key === 'about' ? '' : locale + '-contact', publishedAt: status === 'published' && !(prepare && locale === 'en') ? stamp : null });
  const page = { key, status, updatedAt: stamp, de: locale('de'), en: locale('en') };
  const language = prepare || options.singleLocale ? germanOnly : bilingual;
  const requests: Request[] = []; const questions: { title: string; body: string }[] = [];
  let confirmed = true; let failure: { status: number; body: object } | null = null;
  let lifecycleWait: Promise<void> | undefined;
  const listeners = new Map<string, ((event: UnloadEvent) => void)[]>();
  function dispatch(type: string) {
    const event: UnloadEvent = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    for (const listener of listeners.get(type) ?? []) listener(event);
    return event;
  }
  const storage = options.storage ?? new Map<string, string>();
  const session = options.session ?? new Map<string, string>();
  const userId = options.userId ?? owner;
  const timers = new Map<number, () => void>();
  let timerId = 0;
  const editors: MarkdownEditor[] = [];
  const context: Record<string, unknown> = {
    document: dom.document, URLSearchParams, EasyMDE: markdownEditorDouble({ document: dom.document, editors }), EditorCopy: copy, BuildCopy: buildCopy,
    EditorGalleryCopy: galleryCopy, EditorGalleryImageOrigin: 'https://journal.test',
    crypto: webcrypto, structuredClone, AbortController, URL, navigator: { platform: 'MacIntel' },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { search: '?key=' + key + (prepare ? '&prepareLocale=en' : ''), pathname: '/admin/about.html', origin: 'https://journal.test', href: '' },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
      get length() { return storage.size; },
      key: (index: number) => [...storage.keys()][index] ?? null,
    },
    sessionStorage: { getItem: (key: string) => session.get(key) ?? null, setItem: (key: string, value: string) => session.set(key, value), removeItem: (key: string) => session.delete(key) },
    setTimeout: (callback: () => void) => { const id = ++timerId; timers.set(id, callback); return id; },
    clearTimeout: (id: number) => timers.delete(id),
    addEventListener: (type: string, callback: (event: UnloadEvent) => void) => listeners.set(type, [...listeners.get(type) ?? [], callback]),
    Auth: { ensureAuthed: async () => ({ userId, isAdmin: true }), renderHeader() {}, setPageTitle() {} },
    AdminConfirm: { busy: () => false, ask: async (question: { title: string; body: string }) => { questions.push(question); return confirmed; } },
    fetch: async (url: string, init: RequestInit = {}) => {
      requests.push({ url, init });
      if (options.intercept) {
        const override = await options.intercept(url, init);
        if (override) return override;
      }
      if (url === '/auth/me') return response({ userId });
      if (url === '/settings/identity') return response({ revision: 1, locales: ['de', 'en'], identity: {
        aboutGear: { de: 'Camera' }, aboutPortrait: { de: { src: 'https://journal.test/photo', width: 300, height: 300, alt: 'Portrait' } },
      } });
      if (init.method === 'POST' && lifecycleWait) await lifecycleWait;
      if (init.method && failure) return response(failure.body, failure.status);
      if (url === '/language') return response(language);
      if (url === '/pages') return response(catalogue(language, key));
      if (url.endsWith('/revisions')) return response(options.revisions ?? []);
      const selected = options.revisions?.find((rev) => url === '/pages/' + key + '/revisions/' + rev.id);
      if (selected) return response({ ...selected, snapshot: {
        de: { ...page.de, title: selected.title, bodyMarkdown: 'Earlier German body', slug: 'old-contact', images: { 'https://journal.test/old': { width: 40, height: 30 } } },
        en: { ...page.en, title: 'Earlier English heading', bodyMarkdown: 'Earlier English body', slug: 'earlier-contact' },
      } });
      if (url.endsWith('/deletion')) return response(impact(key));
      if (init.method === 'PUT') {
        const sent = JSON.parse(String(init.body));
        if (sent.updatedAt !== page.updatedAt) return response({ code: 'conflict' }, 409);
        return response({ ownerUserId: userId, saveId: sent.saveId, saved: { ...page, ...sent, updatedAt: '2026-10-29T00:01:00.000Z' }, build: status === 'published' ? { ok: true, release: 'new-release' } : null });
      }
      if (init.method === 'DELETE') return response({ saved: { key }, build: null });
      if (init.method === 'POST') return response({ saved: { ...page, status: url.endsWith('/unpublish') ? 'draft' : 'published' }, build: { ok: true } });
      return response({ ...page, ownerUserId: userId, lastSaveId: null });
    },
  };
  context.window = context; vm.createContext(context);
  Object.assign(context, galleryCodecBindings);
  // admin-ui.js first: build-reporting.js formats through AdminFormat. No RichTextEditor is
  // installed, so the production bridge falls back to the Markdown view, as in the story editor's tests.
  for (const file of ['admin-ui.js', 'build-reporting.js', 'draft-guard.js', 'language.js', 'tabs.js', 'link-dialog.js', 'editor-rich-bridge.js', 'manuscript-bar.js', 'media-api.js', 'gallery-library.js', 'posts-filter.js', 'pages-ui.js', 'about-equipment.js', 'gallery-fence.js', 'gallery-metadata-warnings.js', 'write-recovery.js']) vm.runInContext(browserScript(file), context);
  for (const file of ['upload-recovery.js', 'image-markdown.js', 'body-photo.js']) vm.runInContext(browserScript(file), context);
  vm.runInContext(browserScript('about-portrait.js'), context);
  if (options.nativeConfirm) vm.runInContext(browserScript('admin-confirm.js'), context);
  // The page script is a module (it imports the gallery fence); run its body.
  const start = html.lastIndexOf('<script type="module">');
  vm.runInContext(html.slice(html.indexOf("'use strict'", start), html.lastIndexOf('</script>')), context);
  await settle();
  const check = () => dom.document.querySelector('.write-recovery')!.querySelectorAll('button').find(b => b.textContent === copy.en.writeCheckAgain)!;
  return {
    dom, el, requests, questions, page, context, storage, session, editors, dispatch,
    restore: (index = 0) => el('revisionsList').querySelectorAll('button')[index]!,
    resume: () => dom.document.querySelector('.write-recovery')!.querySelectorAll('button').find(b => b.textContent === copy.en.writeResume)!,
    check,
    expectPageRetry(message = copy.en.pagesReadRetry!) {
      const retry = check();
      expect(retry.closest('[hidden], [inert]')).toBeNull();
      expect(retry.disabled).toBe(false);
      expect(retry.tabIndex).toBe(0);
      retry.focus();
      expect(dom.document.activeElement).toBe(retry);
      expect(dom.document.querySelector('.write-recovery')!.querySelector('[role="status"]')!.textContent).toBe(message);
    },
    choice: (label: string) => dom.document.querySelector('.write-recovery')!.querySelectorAll('button').find(b => b.textContent === label)!,
    reads: () => requests.filter(({ url, init }) => url === '/pages/' + key && !init.method).length,
    confirm(value: boolean) { confirmed = value; },
    fail(status: number, body: object) { failure = { status, body }; },
    pauseLifecycle() { const gate = Promise.withResolvers<void>(); lifecycleWait = gate.promise; return gate.resolve; },
    flushStash() { for (const [id, callback] of timers) { timers.delete(id); callback(); } },
    /** What the Pages list would show after this editor navigated away. */
    flash: () => vm.runInContext('AdminFlash.take()', context) as string,
    beforeUnload: () => dispatch('beforeunload'),
    hide() {
      Object.assign(dom.document, { visibilityState: 'hidden' });
      dispatch('visibilitychange'); dispatch('pagehide');
    },
  };
}

async function localDraft(key = 'contact') {
  const h = await editor(key);
  h.el('deTitle').value = 'Local heading'; h.el('deTitle').fire('input');
  h.editors[0]!.codemirror.replaceSelection('Local ');
  h.flushStash();
  return h.storage;
}

describe('interrupted page load and owner epochs', () => {
  for (const path of ['/auth/me', '/language', '/pages']) {
    it.each(['headers', 'body'])(`allows manual Continue after stalled ${path} %s without revealing the draft`, async phase => {
      const storage = await localDraft(), original = [...storage];
      let reads = 0, auth = 0;
      const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true, intercept(url, init) {
        if (url === path && ++reads === 2) return stalledRead(phase, init.signal);
        if (url === '/auth/me' && ++auth === 1) return response({}, 401);
      } });
      h.dispatch('focus'); await settle();
      await answer(h.dom, 'ok');
      h.resume().click(); await settle();
      expect(h.resume().disabled).toBe(true);
      h.flushStash(); await settle();
      expect(h.resume().hidden).toBe(false);
      expect(h.resume().disabled).toBe(false);
      expect(h.check().disabled).toBe(true);
      expect(h.dom.document.querySelector('.write-recovery')!.textContent).toContain(copy.en.writeResumeTimeout);
      expect(h.el('deTitle').value).toBe('de title');
      expect(h.el('adminConfirm').open).toBe(false);
      expect([...storage]).toEqual(original);
      expect(h.session.size).toBe(0);
      expect(reads).toBe(2);
      h.resume().click(); await settle();
      await answer(h.dom, 'ok');
      expect(h.el('deTitle').value).toBe('Local heading');
      expect(pageWrites(h.requests)).toEqual([]);
    });
  }

  it.each(['/language', '/pages', '/pages/contact', '/auth/me'])('a stale %s 401 invalidates a fresh draft offer after same-owner Continue', async path => {
    const storage = await localDraft(), original = [...storage];
    const held = Promise.withResolvers<Reply>();
    let auth = 0, intercepted = false, decoded = false;
    const h = await editor('contact', 'draft', false, { nativeConfirm: true, storage, intercept(url) {
      if (url === '/auth/me' && (++auth === 1 || path === '/auth/me' && auth === 3)) return response({}, 401);
      if (url === path && !intercepted) { intercepted = true; return held.promise; }
    } });
    if (path === '/auth/me') {
      h.dispatch('focus'); await settle();
      await answer(h.dom, 'cancel');
      h.resume().click(); await settle();
    }
    h.dispatch('focus'); await settle();
    h.resume().click(); await settle();
    expect(h.resume().hidden).toBe(true);
    expect(h.el('adminConfirmTitle').textContent).toBe(copy.en.pagesRestore);
    const reads = h.reads();
    held.resolve({ status: 401, ok: false, json: async () => { decoded = true; throw new Error('empty response'); } });
    await settle();
    expect(decoded).toBe(false);
    expect(h.resume().hidden).toBe(false);
    await answer(h.dom, path === '/pages' || path === '/auth/me' ? 'ok' : 'cancel');
    expect(h.el('deTitle').value).toBe('de title');
    expect(h.editors[0]!.value()).toBe('de body');
    expect(h.session.size).toBe(0);
    expect([...storage]).toEqual(original);
    expect(h.reads()).toBe(reads);
    h.resume().click(); await settle();
    expect(h.reads()).toBe(reads + 1);
    await answer(h.dom, 'ok');
    expect(h.el('deTitle').value).toBe('Local heading');
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it.each(['ok', 'cancel'] as const)('a list 401 invalidates an open draft %s without revealing, dismissing or redirecting', async choice => {
    const storage = await localDraft(), original = [...storage];
    const held = Promise.withResolvers<Reply>();
    let lists = 0, decoded = false;
    const h = await editor('contact', 'draft', false, { nativeConfirm: true, storage, revisions: [revision],
      intercept: url => url.endsWith('/revisions') && ++lists === 1 ? held.promise : undefined });
    expect(h.el('adminConfirmTitle').textContent).toBe(copy.en.pagesRestore);
    held.resolve({ ok: false, status: 401, json: async () => { decoded = true; throw new Error('empty reply'); } });
    await settle();
    expect(decoded).toBe(false);
    expect(h.resume().hidden).toBe(false);
    expect(h.context.location).toMatchObject({ href: '' });
    await answer(h.dom, choice);
    expect(h.el('deTitle').value).toBe('de title');
    expect(h.editors[0]!.value()).toBe('de body');
    expect(h.session.size).toBe(0);
    expect(h.reads()).toBe(1);
    expect([...storage]).toEqual(original);
    h.resume().click(); await settle();
    expect(h.reads()).toBe(2);
    expect(lists).toBe(2);
    expect(h.el('adminConfirm').open).toBe(true);
    await answer(h.dom, 'ok');
    expect(h.el('deTitle').value).toBe('Local heading');
    expect(h.editors[0]!.value()).toBe('Local de body');
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it.each(['unchanged', 'superseded'])('offers only the current %s sibling after a failed restart and explicit retry', async variant => {
    const sibling = await editor();
    sibling.el('deTitle').value = 'First draft'; sibling.el('deTitle').fire('input'); sibling.flushStash();
    const storage = sibling.storage, original = [...storage];
    const retry = Promise.withResolvers<Reply>();
    let lists = 0, reads = 0;
    const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true, revisions: [revision], intercept(url) {
      if (url.endsWith('/revisions') && ++lists === 1) return response({}, 401);
      if (url !== '/pages/contact') return;
      if (++reads === 2) throw new TypeError('Offline');
      if (reads === 3) return retry.promise;
    } });
    await answer(h.dom, 'ok');
    expect(h.resume().hidden).toBe(false);
    h.resume().click(); await settle();
    h.expectPageRetry();
    expect(h.reads()).toBe(2);
    expect(lists).toBe(1);
    expect(h.el('deTitle').value).toBe('de title');
    expect(h.el('adminConfirm').open).toBe(false);
    expect([...storage]).toEqual(original);
    expect(h.session.size).toBe(0);
    h.check().click(); await settle();
    expect(h.check().getClientRects()).toHaveLength(0);
    h.check().click(); await settle();
    expect(h.reads()).toBe(3);
    if (variant === 'superseded') {
      sibling.el('deTitle').value = 'Replacement draft'; sibling.el('deTitle').fire('input'); sibling.flushStash();
    }
    const current = [...storage];
    retry.resolve(undefined); await settle();
    expect(h.el('adminConfirmTitle').textContent).toBe(copy.en.pagesRestore);
    expect(h.el('revisionsList').textContent).toContain(revision.title);
    expect(h.dom.document.querySelector('.write-recovery')!.hidden).toBe(true);
    expect(h.el('deTitle').value).toBe('de title');
    await answer(h.dom, 'ok');
    expect(h.el('deTitle').value).toBe(variant === 'superseded' ? 'Replacement draft' : 'First draft');
    expect(h.reads()).toBe(4);
    expect(lists).toBe(2);
    expect([...storage]).toEqual(current);
    expect(h.session.size).toBe(0);
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it.each(['fetch', 'decode'])('ignores list success from before owner loss during %s', async phase => {
    const gate = Promise.withResolvers<void>();
    let auth = 0, lists = 0;
    const h = await editor('contact', 'draft', false, { storage: await localDraft(), nativeConfirm: true, revisions: [revision],
      async intercept(url) {
        if (url === '/auth/me' && ++auth === 1) return response({}, 401);
        if (url.endsWith('/revisions') && ++lists === 1) {
          if (phase === 'fetch') await gate.promise;
          return { ok: true, status: 200, json: async () => { await gate.promise; return [{ ...revision, title: 'Old list' }]; } };
        }
      } });
    h.dispatch('focus'); await settle();
    await answer(h.dom, 'cancel');
    h.resume().click(); await settle();
    expect(lists).toBe(2);
    expect(h.el('revisionsList').textContent).toContain(revision.title);
    gate.resolve(); await settle();
    expect(h.el('revisionsList').textContent).not.toContain('Old list');
    expect(h.el('revisionsList').textContent).toContain(revision.title);
    await answer(h.dom, 'ok');
    expect(h.el('deTitle').value).toBe('Local heading');
  });

  it.each(['delivery', 'decode'])('recovers only the interrupted list on a dirty live page, ignoring superseded %s', async phase => {
    const old = Promise.withResolvers<void>(), fresh = Promise.withResolvers<Reply>();
    let lists = 0, decoding = false;
    const h = await editor('contact', 'published', false, { nativeConfirm: true, revisions: [revision], async intercept(url, init) {
      if (init.method === 'PUT') return response({ code: 'owner_changed' }, 403);
      if (!url.endsWith('/revisions')) return;
      if (++lists === 2) return fresh.promise;
      if (phase === 'delivery') await old.promise;
      return { ok: true, status: 200, json: async () => {
        decoding = true; await old.promise;
        return [{ ...revision, id: 'obsolete', title: 'Obsolete heading' }];
      } };
    } });
    expect(decoding).toBe(phase === 'decode');
    h.el('deTitle').value = 'My live edit'; h.el('deTitle').fire('input');
    h.editors[0]!.codemirror.replaceSelection('Private ');
    h.el('saveBtn').click(); await settle(); await answer(h.dom, 'ok');
    expect(h.resume().hidden).toBe(false);
    expect(lists).toBe(1);
    h.resume().click(); await settle();
    expect(lists).toBe(2);
    expect(h.reads()).toBe(2);
    expect(h.el('adminConfirm').open).toBe(false);
    h.editors[1]!.codemirror.replaceSelection('Still typing ');
    h.flushStash();
    const evidence = [...h.storage];
    expect(JSON.parse(evidence[0]![1])).toMatchObject({
      recovery: { baseUpdatedAt: stamp, attempts: [] },
      payload: { de: { title: 'My live edit', bodyMarkdown: 'Private de body' }, en: { bodyMarkdown: 'Still typing en body' } },
    });
    if (phase === 'delivery') {
      old.resolve(); await settle();
      expect(h.el('revisionsCard').hidden).toBe(true);
      expect(decoding).toBe(false);
    }
    fresh.resolve(response([revision])); await settle();
    if (phase === 'decode') { old.resolve(); await settle(); }
    expect(h.el('revisionsCard').hidden).toBe(false);
    expect(h.el('revisionsList').textContent).toContain(revision.title);
    expect(h.el('revisionsList').textContent).not.toContain('Obsolete heading');
    h.restore().click(); await settle();
    expect(h.el('adminConfirmTitle').textContent).toBe(copy.en.revisionRestoreTitle);
    await answer(h.dom, 'cancel');
    expect(h.el('deTitle').value).toBe('My live edit');
    expect(h.editors[0]!.value()).toBe('Private de body');
    expect(h.editors[1]!.value()).toBe('Still typing en body');
    expect(h.editors[0]!.undo).toEqual(['de body']);
    expect(h.editors[1]!.undo).toEqual(['en body']);
    expect([...h.storage]).toEqual(evidence);
    expect(h.beforeUnload().defaultPrevented).toBe(true);
    expect(h.reads()).toBe(2);
    expect(lists).toBe(2);
    expect(pageWrites(h.requests)).toHaveLength(1);
  });

  it.each(['present', 'deleted', 'offline', '404', 'other owner'])(
    'recovers interrupted revisions only from an accepted Check again after Continue loses connection: %s', async outcome => {
      let lists = 0, reads = 0;
      const h = await editor('contact', 'draft', false, { nativeConfirm: true, revisions: [revision], intercept(url, init) {
        if (url.endsWith('/revisions') && ++lists === 1) return response({}, 401);
        if (url !== '/pages/contact' || init.method || ++reads === 1) return;
        if (reads === 2 || outcome === 'offline') throw new TypeError('Connection lost');
        if (outcome === 'deleted') return response(absentContact());
        if (outcome === '404' && reads === 3) return response({}, 404);
        if (outcome === 'other owner') return response({ ...absentContact(), updatedAt: stamp, ownerUserId: otherOwner });
      } });
      expect(h.resume().hidden).toBe(false);
      h.el('deTitle').value = 'Unsaved heading'; h.el('deTitle').fire('input');
      h.flushStash();
      const draft = [...h.storage];
      h.resume().click(); await settle();
      expect(h.resume().hidden).toBe(true);
      expect(h.dom.document.querySelector('.write-recovery')!.textContent).toContain(copy.en.writeUnknown);
      expect(h.reads()).toBe(2);
      expect(lists).toBe(1);
      h.check().click(); await settle();
      expect(h.reads()).toBe(3);
      expect(h.resume().hidden).toBe(outcome !== 'other owner');
      expect(h.el('revisionsCard').hidden).toBe(outcome !== 'present');
      if (outcome === 'present') {
        expect(h.el('revisionsList').textContent).toContain(revision.title);
        h.restore().click(); await settle();
        expect(h.el('adminConfirmTitle').textContent).toBe(copy.en.revisionRestoreTitle);
        await answer(h.dom, 'cancel');
        expect([...h.storage]).toEqual(draft);
      }
      expect(lists).toBe(outcome === 'present' ? 2 : 1);
      if (outcome === '404') {
        h.expectPageRetry(copy.en.writeUnknown);
        h.check().click(); await settle();
        expect(h.reads()).toBe(4);
        expect(lists).toBe(2);
        expect(h.el('revisionsList').textContent).toContain(revision.title);
        expect([...h.storage]).toEqual(draft);
      }
      expect(h.el('deTitle').value).toBe('Unsaved heading');
      expect(h.editors[0]!.value()).toBe('de body');
      expect(h.beforeUnload().defaultPrevented).toBe(true);
      expect(pageWrites(h.requests)).toEqual([]);
    });

  it('does not resume history from a stale probe rejected after a pristine Save conflict', async () => {
    let lists = 0, reads = 0;
    const h = await editor('contact', 'draft', false, { revisions: [revision], intercept(url, init) {
      if (url.endsWith('/revisions') && ++lists === 1) return response({}, 503);
      if (url !== '/pages/contact') return;
      if (init.method === 'PUT') return response({ code: 'conflict' }, 409);
      if (++reads === 2) return response({}, 401);
      if (reads > 2) return response({ ...absentContact(), updatedAt: '2026-10-28T00:00:00.000Z' });
    } });
    h.el('saveBtn').click(); await settle();
    expect(h.resume().hidden).toBe(false);
    h.resume().click(); await settle();
    h.check().click(); await settle();
    expect(h.reads()).toBe(4);
    expect(h.dom.document.querySelector('.write-recovery')!.textContent).toContain(copy.en.writeUnknown);
    expect(h.el('revisionsCard').hidden).toBe(true);
    expect(lists).toBe(1);
    expect(pageWrites(h.requests)).toHaveLength(1);
  });

  it.each(['empty', 'failed'])('retries an interrupted list only on validated Continue, treating %s correctly', async outcome => {
    let lists = 0, auth = 0, scopes = 0;
    const h = await editor('contact', 'draft', false, { revisions: [revision], intercept(url) {
      if (url === '/auth/me' && [1, 4].includes(++auth)) return response({}, 401);
      if (url === '/language' && ++scopes === 2) return response(germanOnly);
      if (url.endsWith('/revisions') && ++lists <= 2) return outcome === 'empty' ? response([]) : response({}, 503);
    } });
    h.editors[0]!.codemirror.replaceSelection('Unsaved ');
    h.dispatch('focus'); await settle();
    h.resume().click(); await settle();
    expect(h.resume().hidden).toBe(false);
    expect(lists).toBe(1);
    h.resume().click(); await settle();
    expect(h.resume().hidden).toBe(true);
    h.check().click(); await settle();
    expect(lists).toBe(outcome === 'empty' ? 1 : 2);
    expect(h.el('revisionsCard').hidden).toBe(outcome === 'failed');
    h.dispatch('focus'); await settle();
    h.resume().click(); await settle();
    expect(lists).toBe(outcome === 'empty' ? 1 : 3);
    expect(h.el('revisionsCard').hidden).toBe(false);
    expect(h.el('revisionsEmpty').hidden).toBe(outcome !== 'empty');
    if (outcome === 'failed') expect(h.el('revisionsList').textContent).toContain(revision.title);
    expect(h.editors[0]!.value()).toBe('Unsaved de body');
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it('lets receipt adoption own the one replacement list and honors a stale 401 during consent', async () => {
    const old = Promise.withResolvers<Reply>(), fresh = Promise.withResolvers<Reply>(), put = Promise.withResolvers<Reply>();
    let lists = 0, reads = 0, auth = 0, receipt: Reply;
    const h = await editor('contact', 'draft', false, { nativeConfirm: true, revisions: [revision], intercept(url, init) {
      if (url.endsWith('/revisions')) return ++lists === 1 ? old.promise : fresh.promise;
      if (url === '/auth/me' && ++auth === 1) return response({}, 401);
      if (init.method === 'PUT') return put.promise;
      if (url === '/pages/contact' && ++reads > 1) return receipt;
    } });
    h.editors[0]!.codemirror.replaceSelection('Sent ');
    h.el('saveBtn').click(); await settle();
    const sent = JSON.parse(String(pageWrites(h.requests)[0]!.init.body));
    h.editors[1]!.codemirror.replaceSelection('Later ');
    h.dispatch('focus'); await settle();
    put.reject(new Error('lost response')); await settle();
    receipt = response({ ...h.page, ...sent, ownerUserId: owner, updatedAt: nextNavigation, lastSaveId: sent.saveId });
    h.resume().click(); await settle();
    expect(lists).toBe(2);
    fresh.resolve(response([revision])); await settle();
    h.restore().click(); await settle();
    expect(h.el('adminConfirmTitle').textContent).toBe(copy.en.revisionRestoreTitle);
    let decoded = false;
    old.resolve({ status: 401, ok: false, json: async () => { decoded = true; throw new SyntaxError(); } }); await settle();
    expect(decoded).toBe(false);
    expect(h.resume().hidden).toBe(false);
    expect(h.context.location).toMatchObject({ href: '' });
    await answer(h.dom, 'ok');
    expect(h.el('actionError').textContent).toBe(copy.en.pagesChanged);
    expect(h.editors[1]!.value()).toBe('Later en body');
    expect(JSON.parse([...h.storage.values()].at(-1)!)).toMatchObject({
      recovery: { baseUpdatedAt: nextNavigation, attempts: [] }, payload: { en: { bodyMarkdown: 'Later en body' } },
    });
    h.resume().click(); await settle();
    expect(lists).toBe(2);
    expect(pageWrites(h.requests)).toHaveLength(1);
  });

  it.each(['present', 'absent', 'offline', 'invalid'])('uses only the %s restart for history if typing prevents installation', async outcome => {
    const storage = await localDraft(), [key, raw] = [...storage][0]!;
    const restart = Promise.withResolvers<Reply>();
    let reads = 0, lists = 0;
    const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true, revisions: [revision], intercept(url) {
      if (url.endsWith('/revisions') && ++lists === 1) return response({}, 401);
      if (url === '/pages/contact' && ++reads === 2) return restart.promise;
    } });
    await answer(h.dom, 'cancel');
    h.resume().click(); await settle();
    expect(lists).toBe(1);
    h.editors[0]!.codemirror.replaceSelection('My ');
    if (outcome === 'offline') restart.reject(new TypeError('Offline'));
    else if (outcome === 'absent') restart.resolve(response(absentContact()));
    else if (outcome === 'invalid') restart.resolve(response({ ...h.page, ownerUserId: owner, en: null }));
    else restart.resolve(undefined);
    await settle();
    const present = outcome === 'present';
    expect(lists).toBe(present ? 2 : 1);
    expect(h.el('revisionsCard').hidden).toBe(!present);
    h.expectPageRetry(present || outcome === 'absent' ? copy.en.pagesChanged : copy.en.pagesReadRetry);
    expect(h.el('adminConfirm').open).toBe(false);
    expect(h.editors[0]!.value()).toBe('My de body');
    expect(storage.get(key)).toBe(raw);
    expect(h.session.size).toBe(0);
    h.flushStash();
    expect(JSON.parse([...storage.values()].at(-1)!).recovery.baseUpdatedAt).toBe(stamp);
    h.page.updatedAt = nextNavigation;
    h.page.de.title = 'Saved elsewhere';
    h.check().click(); await settle();
    expect(h.reads()).toBe(3);
    expect(lists).toBe(2);
    expect(h.el('revisionsList').textContent).toContain(revision.title);
    expect(h.dom.document.querySelector('details')!.textContent).toContain('Saved elsewhere');
    expect(h.editors[0]!.value()).toBe('My de body');
    expect(h.editors[0]!.undo).toEqual(['de body']);
    expect(h.el('deTitle').value).toBe('de title');
    expect(h.el('adminConfirm').open).toBe(false);
    expect(storage.get(key)).toBe(raw);
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it.each(['delivery', 'decode'])('a newer save supersedes an outstanding list in the same owner epoch during %s', async phase => {
    const old = Promise.withResolvers<void>();
    let lists = 0;
    const h = await editor('contact', 'draft', false, { revisions: [revision], async intercept(url) {
      if (!url.endsWith('/revisions') || ++lists !== 1) return;
      if (phase === 'delivery') await old.promise;
      return { ok: true, status: 200, json: async () => { await old.promise; return []; } };
    } });
    h.el('saveBtn').click(); await settle();
    expect(lists).toBe(2);
    expect(h.el('revisionsList').textContent).toContain(revision.title);
    old.resolve(); await settle();
    expect(h.el('revisionsList').textContent).toContain(revision.title);
    expect(h.el('revisionsEmpty').hidden).toBe(true);
    expect(pageWrites(h.requests)).toHaveLength(1);
  });

  it('keeps the draft offer usable on a non-auth revision list failure', async () => {
    const h = await editor('contact', 'draft', false, { storage: await localDraft(), nativeConfirm: true,
      intercept: url => url.endsWith('/revisions') ? response({}, 503) : undefined });
    await answer(h.dom, 'ok');
    expect(h.resume().hidden).toBe(true);
    expect(h.el('deTitle').value).toBe('Local heading');
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it.each(['identity', 'gallery'])('invalidates the open draft before redirect on %s 401', async source => {
    const storage = await localDraft('about'), before = [...storage];
    const held = Promise.withResolvers<Reply>();
    const h = await editor('about', 'published', false, { storage, nativeConfirm: true,
      intercept: url => url === (source === 'identity' ? '/settings/identity' : '/gallery/analyze') ? held.promise : undefined });
    expect(h.el('adminConfirm').open).toBe(true);
    held.resolve(response({}, 401)); await settle();
    expect(h.context.location).toMatchObject({ href: '/login?next=' + encodeURIComponent('/admin/about.html?key=about') });
    expect(h.resume().hidden).toBe(false);
    await answer(h.dom, 'ok');
    expect(h.el('deTitle').value).toBe('de title');
    expect(h.session.size).toBe(0);
    expect([...storage]).toEqual(before);
    expect(h.reads()).toBe(1);
  });

  it.each(['catalogue', 'publish', 'unpublish', 'impact', 'delete', 'revision', 'save'])('pauses on a %s 401 before attempting to decode the response', async action => {
    let decoded = false;
    const h = await editor('contact', action === 'unpublish' ? 'published' : 'draft', false, { revisions: [revision], intercept(url, init) {
      if (action === 'catalogue' && url === '/pages' || action === 'revision' && url.endsWith('/rev-1')
        || action === 'impact' && url.endsWith('/deletion') || action === 'delete' && init.method === 'DELETE'
        || action === 'save' && init.method === 'PUT' || init.method === 'POST' && url.endsWith('/' + action)) {
        return { ok: false, status: 401, json: async () => { decoded = true; throw new Error('not JSON'); } };
      }
    } });
    if (action === 'revision') h.restore().click();
    else if (action !== 'catalogue') h.el((action === 'impact' ? 'delete' : action) + 'Btn').click();
    await settle();
    expect(h.resume().hidden).toBe(false);
    expect(decoded).toBe(false);
    const redirect = action === 'revision' || action === 'save';
    expect(h.context.location).toMatchObject({ href: redirect ? '/login?next=' + encodeURIComponent('/admin/about.html?key=contact') : '' });
    expect(h.storage.size).toBe(0);
    const count = pageWrites(h.requests).length;
    h.el('saveBtn').click(); await settle();
    expect(pageWrites(h.requests)).toHaveLength(count);
  });

  it.each([
    { reason: 'missing catalogue scope', scope: undefined },
    { reason: 'duplicate locale', scope: { ...bilingual, locales: ['de', 'de'] } },
    { reason: 'malformed locales', scope: { ...bilingual, locales: 'de,en' } },
    { reason: 'changed primary', scope: { ...bilingual, primary: 'en' } },
    { reason: 'changed version', scope: { ...bilingual, updatedAt: stamp } },
    { reason: 'missing version', scope: { primary: 'de', locales: ['de', 'en'] } },
    ...['2026-10-01T00:05:00Z', ...extendedYears].map(updatedAt =>
      ({ reason: 'noncanonical version in both reads: ' + updatedAt, scope: { ...bilingual, updatedAt }, both: true })),
  ])('never installs a page or selects a draft with $reason', async test => {
    const { scope } = test;
    const storage = await localDraft(), before = [...storage];
    const h = await editor('contact', 'draft', false, { storage, intercept(url) {
      if (url === '/language' && 'both' in test) return response(scope);
      if (url === '/pages') return response(catalogue(scope));
    } });
    expect(h.el('actionStatus').textContent).toBe(copy.en.pagesScopeChanged);
    expect(h.el('saveBtn').disabled).toBe(true);
    expect(h.el('enTitle').closest('[inert]')).not.toBeNull();
    expect(h.reads()).toBe(0);
    expect(h.questions).toEqual([]);
    expect([...storage]).toEqual(before);
    expect(() => vm.runInContext('SiteLanguage.config()', h.context)).toThrow();
  });

  it.each(['interrupted setup', 'installed editor'])('refuses a held bilingual Continue followed by a DE-only catalogue (%s)', async phase => {
    const held = Promise.withResolvers<Reply>();
    const storage = phase === 'interrupted setup' ? await localDraft() : new Map<string, string>();
    const fresh = { ...bilingual, updatedAt: revision.savedAt };
    let reads = 0, catalogues = 0, auth = 0;
    const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true, intercept(url) {
      if (url === '/language') {
        if (++reads === 2) return held.promise;
        if (reads === 3) return response(fresh);
      }
      if (url === '/pages') {
        if (++catalogues === 1 && phase === 'interrupted setup') return response({}, 401);
        if (catalogues === 2) return response(catalogue({ ...germanOnly, updatedAt: fresh.updatedAt }));
        if (catalogues === 3) return response(catalogue({ ...fresh, locales: ['en', 'de'] }));
      }
      if (url === '/auth/me' && phase === 'installed editor' && ++auth === 1) return response({}, 401);
    } });
    if (phase === 'installed editor') {
      h.editors[1]!.codemirror.replaceSelection('My English ');
      h.dispatch('focus'); await settle();
    }
    const original = [...storage];
    h.resume().click(); await settle();
    expect(catalogues).toBe(1);
    held.resolve(response(fresh)); await settle();
    expect(h.requests.filter(r => r.url === '/pages').map(r => r.init.cache)).toEqual(['no-store', 'no-store']);
    expect(h.dom.document.querySelector('.write-recovery')!.textContent).toContain(copy.en.pagesScopeChanged);
    expect(h.resume().hidden).toBe(false);
    expect(h.reads()).toBe(phase === 'interrupted setup' ? 0 : 1);
    expect(h.dom.document.getElementById('adminConfirm')).toBeNull();
    expect(pageWrites(h.requests)).toEqual([]);
    expect([...storage]).toEqual(original);
    if (phase === 'installed editor') expect(vm.runInContext('SiteLanguage.config().updatedAt', h.context)).toBe(languageUpdatedAt);
    else expect(() => vm.runInContext('SiteLanguage.config()', h.context)).toThrow();
    h.resume().click(); await settle();
    expect(h.resume().hidden).toBe(true);
    expect(reads).toBe(3);
    expect(catalogues).toBe(3);
    if (phase === 'interrupted setup') await answer(h.dom, 'ok');
    else expect(h.editors[1]!.value()).toBe('My English en body');
    expect(pageWrites(h.requests)).toEqual([]);
    h.el('saveBtn').click(); await settle();
    expect(JSON.parse(String(pageWrites(h.requests)[0]!.init.body)).languageUpdatedAt).toBe(fresh.updatedAt);
  });

  it.each(['page 401', 'late page', 'late catalogue'])('refuses to reuse bilingual setup after disabling EN (%s)', async phase => {
    const storage = await localDraft(), original = [...storage];
    const held = Promise.withResolvers<Reply>();
    let scope = bilingual, auth = 0;
    const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true, intercept(url) {
      if (url === '/language') return response(scope);
      if (phase !== 'page 401' && url === '/auth/me' && ++auth === 1) return response({}, 401);
      if (url === (phase === 'late catalogue' ? '/pages' : '/pages/contact')) return held.promise;
    } });
    if (phase === 'page 401') held.resolve(response({}, 401));
    else h.dispatch('focus');
    await settle();
    scope = germanOnly;
    h.resume().click(); await settle();
    held.resolve(undefined); await settle();
    expect(h.requests.filter(r => r.url === '/language').map(r => r.init.cache)).toEqual(['no-store', 'no-store']);
    expect(h.dom.document.querySelector('.write-recovery')!.textContent).toContain(copy.en.pagesScopeChanged);
    expect(h.resume().hidden).toBe(false);
    expect(h.check().disabled).toBe(true);
    expect(h.el('enTitle').closest('[inert]')).not.toBeNull();
    expect(h.el('saveBtn').disabled).toBe(true);
    expect(h.reads()).toBe(phase === 'late catalogue' ? 0 : 1);
    expect(h.dom.document.getElementById('adminConfirm')).toBeNull();
    expect(pageWrites(h.requests)).toEqual([]);
    expect(h.session.size).toBe(0);
    expect([...storage]).toEqual(original);
  });

  it('starts a new language read if interrupted before setup and never installs the old response', async () => {
    const held = Promise.withResolvers<Reply>();
    let reads = 0, auth = 0;
    const h = await editor('contact', 'draft', false, { singleLocale: true, intercept(url) {
      if (url === '/language') return ++reads === 1 ? held.promise : response(germanOnly);
      if (url === '/auth/me' && ++auth === 1) return response({}, 401);
    } });
    h.dispatch('focus'); await settle();
    h.resume().click(); await settle();
    expect(reads).toBe(2);
    expect(h.el('deTitle').value).toBe('de title');
    held.resolve(response(bilingual)); await settle();
    expect(h.el('tabbtn-en').hidden).toBe(true);
    expect(h.requests.filter(r => r.url === '/pages')).toHaveLength(1);
    expect(h.reads()).toBe(1);
    h.el('saveBtn').click(); await settle();
    const sent = JSON.parse(String(pageWrites(h.requests)[0]!.init.body));
    expect(sent.de.title).toBe('de title');
    expect(sent.en).toBeUndefined();
  });

  it('does not share a held resume language read across another owner loss or adopt its late success', async () => {
    const stale = Promise.withResolvers<Reply>();
    let reads = 0, auth = 0;
    const h = await editor('about', 'published', false, { intercept(url) {
      if (url === '/language') {
        if (++reads === 2) return stale.promise;
        if (reads === 3) return response(germanOnly);
      }
      if (url === '/auth/me') {
        if (++auth === 1) return response({}, 401);
        if (auth === 3) return response({ userId: otherOwner });
      }
    } });
    h.el('deGear').value = 'Unsaved lens'; h.el('deGear').fire('input');
    h.editors[1]!.codemirror.replaceSelection('EN edit ');
    h.dispatch('focus'); await settle();
    h.resume().click(); await settle();
    h.dispatch('focus'); await settle();
    h.resume().click(); await settle();
    expect(reads).toBe(3);
    stale.resolve(response(bilingual)); await settle();
    expect(h.dom.document.querySelector('.write-recovery')!.textContent).toContain(copy.en.pagesScopeChanged);
    expect(h.resume().hidden).toBe(false);
    expect(h.reads()).toBe(1);
    expect(h.el('deGearSave').disabled).toBe(false);
    expect(h.el('deGear').value).toBe('Unsaved lens');
    h.resume().click(); await settle();
    expect(h.resume().hidden).toBe(true);
    expect(h.reads()).toBe(2);
    expect(h.requests.filter(r => r.url === '/settings/identity')).toHaveLength(1);
    expect(h.editors[1]!.value()).toBe('EN edit en body');
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it.each(['preparation enabled', 'read failed', 'malformed', 'primary changed'])('blocks decisions with the original input intact when scope validation fails: %s', async reason => {
    let reads = 0, auth = 0;
    const h = await editor('contact', 'published', reason === 'preparation enabled', { revisions: [revision], intercept(url) {
      if (url === '/auth/me' && ++auth === 1) return response({}, 401);
      if (url === '/language' && ++reads === 2) {
        if (reason === 'read failed') return response({}, 503);
        if (reason === 'malformed') return response({ ...bilingual, updatedAt: 'invalid' });
        if (reason === 'primary changed') return response({ ...bilingual, primary: 'en' });
        return response(bilingual);
      }
    } });
    h.editors[1]!.codemirror.replaceSelection('Prepared ');
    h.dispatch('focus'); await settle();
    const original = [...h.storage];
    h.resume().click(); await settle();
    h.el('saveBtn').click(); h.el('unpublishBtn').click(); h.el('deleteBtn').click(); h.restore().click();
    await settle();
    expect(h.dom.document.querySelector('.write-recovery')!.textContent).toContain(copy.en.pagesScopeChanged);
    expect(h.reads()).toBe(1);
    expect(h.questions).toEqual([]);
    expect(pageWrites(h.requests)).toEqual([]);
    expect([...h.storage]).toEqual(original);
    expect(h.editors[1]!.value()).toBe('Prepared en body');
    expect(h.beforeUnload().defaultPrevented).toBe(true);
  });

  it.each(['before Continue', 'after Continue'])('restarts an interrupted GET in the same tab and ignores the old reply %s', async timing => {
    const storage = await localDraft();
    const original = [...storage];
    const old = Promise.withResolvers<Reply>();
    const fresh = Promise.withResolvers<Reply>();
    let reads = 0, auth = 0;
    const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true, intercept(url) {
      if (url === '/auth/me' && ++auth === 1) return response({}, 401);
      if (url === '/pages/contact') {
        if (++reads === 1) return old.promise;
        if (reads === 2) return fresh.promise;
      }
    } });
    h.dispatch('focus'); await settle();
    const release = () => old.resolve(response({ ...h.page, ownerUserId: owner, de: { ...h.page.de, title: 'Old GET' } }));
    if (timing === 'before Continue') { release(); await settle(); }
    expect(h.el('deTitle').value).toBe('');
    expect(h.dom.document.getElementById('adminConfirm')).toBeNull();
    h.resume().click(); h.resume().click(); await settle();
    h.check().click(); await settle();
    expect(auth).toBe(2);
    expect(h.reads()).toBe(2);
    fresh.resolve(undefined); await settle();
    if (timing === 'after Continue') { release(); await settle(); }
    expect(h.el('deTitle').value).toBe('de title');
    expect(h.el('adminConfirmTitle').textContent).toBe(copy.en.pagesRestore);
    expect(h.dom.document.querySelector('.write-recovery')!.hidden).toBe(true);
    h.hide(); h.flushStash();
    expect([...storage]).toEqual(original);
    expect(h.requests.filter(({ url }) => url.endsWith('/revisions'))).toHaveLength(1);
    await answer(h.dom, 'ok');
    expect(h.reads()).toBe(3); // Only now is a reconciliation probe warranted.
    expect(h.el('deTitle').value).toBe('Local heading');
    expect(h.editors[0]!.value()).toBe('Local de body');
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it.each(['401', 'another account'])('rejects a delayed Continue after a newer loss (%s), even while already paused', async loss => {
    const storage = await localDraft();
    const before = [...storage];
    const stale = Promise.withResolvers<Reply>();
    let auth = 0, reads = 0;
    const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true, intercept(url) {
      if (url === '/pages/contact' && ++reads === 1) return response({}, 401);
      if (url === '/auth/me') {
        if (++auth === 1) return stale.promise;
        if (auth === 2) return loss === '401' ? response({}, 401) : response({ userId: '22222222-2222-4222-8222-222222222222' });
      }
    } });
    h.resume().click(); await settle();
    h.dispatch('focus'); await settle();
    stale.resolve(response({ userId: owner })); await settle();
    expect(h.resume().hidden).toBe(false);
    expect(h.resume().disabled).toBe(false);
    expect(h.reads()).toBe(1);
    expect(h.dom.document.getElementById('adminConfirm')).toBeNull();
    expect([...storage]).toEqual(before);
    h.resume().click(); await settle();
    expect(h.reads()).toBe(2);
    await answer(h.dom, 'ok');
    expect(h.el('deTitle').value).toBe('Local heading');
  });

  it.each(['while paused', 'after resuming'])('never revives held restore consent answered %s, but offers a fresh choice in the same tab', async phase => {
    const storage = await localDraft();
    const before = [...storage];
    let auth = 0;
    const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true,
      intercept: url => url === '/auth/me' && ++auth === 1 ? response({}, 401) : undefined });
    h.dispatch('focus'); await settle();
    if (phase === 'while paused') await answer(h.dom, 'ok');
    expect(h.el('deTitle').value).toBe('de title');
    h.resume().click(); await settle();
    if (phase === 'after resuming') {
      await answer(h.dom, 'ok');
      expect(h.el('adminConfirm').open).toBe(false);
      expect(h.el('reviewDraftBtn').hidden).toBe(false);
      h.el('reviewDraftBtn').click(); await settle();
    }
    expect(h.reads()).toBe(2);
    expect(h.el('deTitle').value).toBe('de title');
    expect([...storage]).toEqual(before);
    expect(h.session.size).toBe(0);
    await answer(h.dom, 'ok');
    expect(h.el('deTitle').value).toBe('Local heading');
    expect(h.reads()).toBe(3);
  });

  async function restartOffer(key = 'contact', retry?: Promise<Reply>) {
    const storage = await localDraft(key), original = [...storage];
    const held = Promise.withResolvers<Reply>(), newer = Promise.withResolvers<Reply>();
    let auth = 0, reads = 0, stored: Reply;
    const h = await editor(key, key === 'about' ? 'published' : 'draft', false, {
      storage, nativeConfirm: true, revisions: [revision], intercept(url, init) {
        if (url === '/auth/me') {
          if (++auth === 1) return response({}, 401);
          if (auth === 3) return response({ userId: otherOwner });
        }
        if (url === '/pages/' + key && !init.method) {
          if (++reads === 2) return held.promise;
          if (reads === 3 && auth >= 4) return newer.promise;
          if (reads === 3 && retry) return retry;
          return stored;
        }
      },
    });
    const changed = (title: string, updatedAt = nextNavigation) => response({ ...h.page,
      de: { ...h.page.de, title }, updatedAt, ownerUserId: owner, lastSaveId: null });
    stored = changed('Stored B');
    h.dispatch('focus'); await settle();
    await answer(h.dom, 'ok');
    h.resume().click(); await settle();
    expect(h.reads()).toBe(2);
    expect(h.el('adminConfirm').open).toBe(false);
    expect(h.el('deTitle').value).toBe('de title');
    return { h, held, newer, stored, changed, original, setStored(reply: Reply) { stored = reply; } };
  }

  it.each(['same tab', 'fresh session'])('serializes the restarted GET before offering the exact sibling draft in a %s', async where => {
    const { h, held, stored, original } = await restartOffer();
    h.el('saveBtn').click(); h.restore().click(); h.el('publishBtn').click(); h.el('deleteBtn').click();
    h.check().click(); await settle();
    expect(h.el('adminConfirm').open).toBe(false);
    expect(h.requests.filter(r => r.url.endsWith('/rev-1') || r.url.endsWith('/deletion'))).toEqual([]);
    expect(h.reads()).toBe(2);
    expect(pageWrites(h.requests)).toEqual([]);
    expect([...h.storage]).toEqual(original);
    held.resolve(stored); await settle();
    expect(h.el('deTitle').value).toBe('Stored B');
    expect(h.el('adminConfirmTitle').textContent).toBe(copy.en.pagesRestore);
    expect(h.session.size).toBe(0);
    h.flushStash(); h.hide();
    expect([...h.storage]).toEqual(original);
    let reviewer = h;
    if (where === 'fresh session') {
      await answer(h.dom, 'cancel');
      reviewer = await editor('contact', 'draft', false, { storage: h.storage, nativeConfirm: true,
        intercept: url => url === '/pages/contact' ? stored : undefined });
      expect([...reviewer.storage]).toEqual(original);
    }
    await answer(reviewer.dom, 'ok');
    expect(reviewer.el('deTitle').value).toBe('Local heading');
    expect(reviewer.editors[0]!.value()).toBe('Local de body');
    expect(reviewer.dom.document.querySelector('.write-recovery')!.textContent).toContain('Stored B');
    for (const [key, raw] of original) expect(reviewer.storage.get(key)).toBe(raw);
    expect(pageWrites(h.requests)).toEqual([]);
    expect(pageWrites(reviewer.requests)).toEqual([]);
  });

  it.each(['published', 'unchanged', 'failed'])('keeps the URL protected during Continue with new typing: %s', async result => {
    const { h, held, original, setStored } = await restartOffer();
    expect(h.el('deSlug').readOnly).toBe(true);
    h.el('deTitle').value = 'Keep this'; h.el('deTitle').fire('input');
    const published = response({ ...h.page, status: 'published', ownerUserId: owner, lastSaveId: null,
      updatedAt: nextNavigation, de: { ...h.page.de, slug: 'canonical', publishedAt: nextNavigation } });
    setStored(published);
    held.resolve(result === 'failed' ? response({}, 503) : result === 'unchanged' ? undefined : published);
    await settle();
    expect(h.el('deSlug').readOnly).toBe(result !== 'unchanged');
    expect(h.el('deSlug').value).toBe('de-contact');
    expect(h.el('deTitle').value).toBe('Keep this');
    if (result !== 'unchanged') {
      h.check().click(); await settle();
      expect(h.el('deSlug').readOnly).toBe(true);
      h.choice(copy.en.writeRebase!).click(); await settle();
      expect(h.el('deSlug').value).toBe('canonical');
      expect(h.el('deSlug').readOnly).toBe(true);
      expect(h.el('deTitle').value).toBe('Keep this');
    }
    for (const [key, raw] of original) expect(h.storage.get(key)).toBe(raw);
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it.each(['published', 'draft'])('a refused Publish cannot release a failed restart lock before verified %s recovery', async status => {
    const stale = Promise.withResolvers<Reply>();
    const { h, held, original, setStored } = await restartOffer('contact', stale.promise);
    held.resolve(response({}, 503)); await settle();
    h.expectPageRetry();
    h.fail(409, { error: 'Not published' });
    h.el('publishBtn').click(); await settle(); await answer(h.dom, 'ok');
    expect(h.el('actionError').textContent).toBe('Not published');
    expect(h.el('deSlug').readOnly).toBe(true);
    h.check().click(); await settle();
    expect(h.reads()).toBe(3);
    h.dispatch('focus'); await settle();
    stale.resolve(undefined); await settle();
    expect(h.el('deSlug').readOnly).toBe(true);
    const live = status === 'published';
    setStored(response({ ...h.page, status, updatedAt: live ? nextNavigation : stamp, ownerUserId: owner, lastSaveId: null,
      de: { ...h.page.de, slug: live ? 'canonical' : 'de-contact', publishedAt: live ? nextNavigation : null } }));
    h.resume().click(); await settle();
    expect(h.el('deSlug').readOnly).toBe(live);
    expect(h.el('deSlug').value).toBe(live ? 'canonical' : 'de-contact');
    expect(h.el('adminConfirm').open).toBe(true);
    expect(h.el('adminConfirmTitle').textContent).toBe(copy.en.pagesRestore);
    expect([...h.storage]).toEqual(original);
    expect(pageWrites(h.requests).map(r => r.init.method)).toEqual(['POST']);
  });

  it.each(['Check again', 'Save'])('keeps input on base A and blocks a concurrent probe until an explicit %s', async action => {
    const { h, held, stored, original } = await restartOffer();
    h.el('deTitle').value = 'New heading'; h.el('deTitle').fire('input');
    h.editors[1]!.codemirror.replaceSelection('New ');
    h.check().click(); h.el('saveBtn').click(); h.restore().click(); await settle();
    expect(h.reads()).toBe(2);
    expect(pageWrites(h.requests)).toEqual([]);
    expect(h.requests.some(r => r.url.endsWith('/rev-1'))).toBe(false);
    held.resolve(stored); await settle();
    expect(h.el('adminConfirm').open).toBe(false);
    expect(h.el('deTitle').value).toBe('New heading');
    expect(h.editors[1]!.value()).toBe('New en body');
    h.expectPageRetry(copy.en.pagesChanged);
    expect(h.el('actionError').hidden).toBe(true);
    expect(h.beforeUnload().defaultPrevented).toBe(true);
    expect(JSON.parse([...h.storage.values()].at(-1)!)).toMatchObject({
      recovery: { baseUpdatedAt: stamp, attempts: [] }, payload: { de: { title: 'New heading' }, en: { bodyMarkdown: 'New en body' } },
    });
    if (action === 'Check again') {
      h.check().click(); await settle();
      expect(h.reads()).toBe(3);
      expect(h.dom.document.querySelector('.write-recovery')!.textContent).toContain('Stored B');
      expect(pageWrites(h.requests)).toEqual([]);
    } else {
      h.el('saveBtn').click(); await settle();
      expect(pageWrites(h.requests)).toHaveLength(1);
      expect(JSON.parse(String(pageWrites(h.requests)[0]!.init.body))).toMatchObject({
        updatedAt: stamp, de: { title: 'New heading' }, en: { bodyMarkdown: 'New en body' },
      });
    }
    for (const [key, raw] of original) expect(h.storage.get(key)).toBe(raw);
  });

  it('does not clear completed history when an absent page reply loses to a newer owner epoch', async () => {
    const { h, held, newer, stored, original } = await restartOffer();
    h.dispatch('focus'); await settle();
    h.resume().click(); await settle();
    newer.resolve(stored); await settle();
    held.resolve(response(absentContact())); await settle();
    expect(h.el('revisionsCard').hidden).toBe(false);
    expect(h.el('revisionsList').textContent).toContain(revision.title);
    expect(h.el('deTitle').value).toBe('Stored B');
    expect(h.el('adminConfirm').open).toBe(true);
    expect([...h.storage]).toEqual(original);
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it.each(['success', 'failure', '401'])('does not release a newer restarted GET on stale %s', async result => {
    const { h, held, newer, stored, changed, original } = await restartOffer();
    h.dispatch('focus'); await settle();
    h.resume().click(); await settle();
    expect(h.reads()).toBe(3);
    if (result === 'failure') held.reject(new Error('old request failed'));
    else held.resolve(result === '401' ? response({}, 401) : stored);
    await settle();
    expect(h.check().disabled || !h.check().getClientRects().length).toBe(true);
    expect(h.resume().hidden).toBe(result !== '401');
    expect(h.el('deSlug').readOnly).toBe(true);
    h.el('saveBtn').click(); h.restore().click(); h.check().click(); await settle();
    expect(h.reads()).toBe(3);
    expect(h.el('deTitle').value).toBe('de title');
    expect(h.el('adminConfirm').open).toBe(false);
    expect(h.requests.some(r => r.url.endsWith('/rev-1'))).toBe(false);
    expect(pageWrites(h.requests)).toEqual([]);
    newer.resolve(changed('Stored C', revision.savedAt)); await settle();
    if (result === '401') {
      expect(h.el('adminConfirm').open).toBe(false);
      expect(h.el('deTitle').value).toBe('de title');
      h.resume().click(); await settle();
    }
    expect(h.el('deTitle').value).toBe(result === '401' ? 'Stored B' : 'Stored C');
    expect(h.el('deSlug').readOnly).toBe(false);
    expect(h.el('adminConfirm').open).toBe(true);
    expect([...h.storage]).toEqual(original);
    expect(h.session.size).toBe(0);
    expect(h.requests.filter(r => r.url.endsWith('/revisions'))).toHaveLength(1);
  });

  it('suggests reload after the initial page read times out without offering or overwriting a draft', async () => {
    const storage = await localDraft(), original = [...storage];
    const h = await editor('contact', 'draft', false, { storage, intercept(url, init) {
      if (url === '/pages/contact') return stalledRead('headers', init.signal);
    } });
    h.flushStash(); await settle();
    expect(h.el('actionStatus').textContent).toBe(copy.en.pagesFailed);
    expect(h.el('saveBtn').disabled).toBe(true);
    expect(h.questions).toEqual([]);
    expect(h.reads()).toBe(1);
    expect([...storage]).toEqual(original);
  });

  it.each(['headers', 'body'])('bounds a stalled page restart (%s) and retries only on Check again', async phase => {
    const { h, held, original } = await restartOffer();
    const signal = h.requests.findLast(r => r.url === '/pages/contact')!.init.signal;
    held.resolve(stalledRead(phase, signal));
    await settle();
    h.flushStash(); await settle();
    h.expectPageRetry();
    expect(h.reads()).toBe(2);
    expect(h.el('deTitle').value).toBe('de title');
    expect(h.el('deSlug').readOnly).toBe(true);
    expect(h.el('adminConfirm').open).toBe(false);
    expect(h.session.size).toBe(0);
    expect([...h.storage]).toEqual(original);
    h.check().click(); await settle();
    expect(h.reads()).toBe(3);
    expect(h.el('deTitle').value).toBe('Stored B');
    expect(h.el('adminConfirm').open).toBe(true);
    await answer(h.dom, 'ok');
    expect(h.el('deTitle').value).toBe('Local heading');
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it.each(['HTTP', 'network', 'decode'])('releases a restarted GET after %s failure without replacing independent identity edits', async failure => {
    const { h, held, original } = await restartOffer('about');
    h.el('deGear').value = 'New camera'; h.el('deGear').fire('input');
    expect(h.el('deGearSave').disabled).toBe(false);
    h.el('saveBtn').click(); h.el('unpublishBtn').click(); await settle();
    expect(h.el('adminConfirm').open).toBe(false);
    if (failure === 'network') held.reject(new Error('offline'));
    else if (failure === 'decode') held.resolve({ ok: true, status: 200, json: async () => { throw new SyntaxError(); } });
    else held.resolve(response({}, 503));
    await settle();
    expect(h.el('deTitle').value).toBe('de title');
    h.expectPageRetry();
    expect([...h.storage]).toEqual(original);
    expect(h.session.size).toBe(0);
    h.check().click(); await settle();
    expect(h.reads()).toBe(3);
    expect(h.el('deTitle').value).toBe('Stored B');
    expect(h.el('deGear').value).toBe('New camera');
    expect(h.requests.filter(r => r.url === '/settings/identity')).toHaveLength(1);
    expect(h.el('adminConfirm').open).toBe(true);
    expect([...h.storage]).toEqual(original);
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it.each(['key', 'missing row', 'wrong locale', 'invalid images', 'timestamp'] as const)(
    'rejects an invalid restart %s before either locale or history is installed', async defect => {
      const storage = await localDraft(), original = [...storage];
      const restart = Promise.withResolvers<Reply>();
      let lists = 0, reads = 0;
      const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true, revisions: [revision], intercept(url) {
        if (url.endsWith('/revisions') && ++lists === 1) return response({}, 401);
        if (url === '/pages/contact' && ++reads === 2) return restart.promise;
      } });
      await answer(h.dom, 'cancel');
      h.resume().click(); await settle();
      const invalid = {
        key: { key: 'about' }, 'missing row': { de: null }, 'wrong locale': { en: h.page.de },
        'invalid images': { en: { ...h.page.en, images: [] } }, timestamp: { updatedAt: extendedYears[0] },
      };
      restart.resolve(response({ ...h.page, ownerUserId: owner, de: { ...h.page.de, title: 'Untrusted' },
        en: { ...h.page.en, bodyMarkdown: 'Untrusted' }, ...invalid[defect] }));
      await settle();
      h.expectPageRetry();
      expect(h.el('deTitle').value).toBe('de title');
      expect(h.editors[1]!.value()).toBe('en body');
      expect(h.el('adminConfirm').open).toBe(false);
      expect(lists).toBe(1);
      expect(h.session.size).toBe(0);
      expect([...storage]).toEqual(original);
      expect(pageWrites(h.requests)).toEqual([]);
    });

  it('keeps post-failure input on the installed base instead of restarting the pristine offer', async () => {
    const { h, held, original } = await restartOffer();
    held.resolve(response({}, 503)); await settle();
    h.expectPageRetry();
    h.el('deTitle').value = 'After failure'; h.el('deTitle').fire('input');
    h.check().click(); await settle();
    expect(h.reads()).toBe(3);
    expect(h.el('deTitle').value).toBe('After failure');
    expect(h.dom.document.querySelector('details')!.textContent).toContain('Stored B');
    expect(JSON.parse([...h.storage.values()].at(-1)!).recovery.baseUpdatedAt).toBe(stamp);
    expect(h.el('adminConfirm').open).toBe(false);
    for (const [key, raw] of original) expect(h.storage.get(key)).toBe(raw);
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it('reconciles rather than reinstalling a page when real input interrupted the prompt', async () => {
    const storage = await localDraft();
    const [key, raw] = [...storage][0]!;
    let auth = 0;
    const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true,
      intercept: url => url === '/auth/me' && ++auth === 1 ? response({}, 401) : undefined });
    h.editors[0]!.codemirror.replaceSelection('My ');
    h.dispatch('focus'); await settle(); await answer(h.dom, 'ok');
    h.resume().click(); await settle();
    expect(h.el('adminConfirm').open).toBe(false);
    expect(h.editors[0]!.value()).toBe('My de body');
    expect(h.beforeUnload().defaultPrevented).toBe(true);
    expect(storage.get(key)).toBe(raw);
    expect(h.requests.filter(({ url }) => url.endsWith('/revisions'))).toHaveLength(1);
  });
});

describe('independent About controls and local-copy review', () => {
  it.each(['failure', 'owner resume'])('keeps editable equipment and portrait fields outside pending page content on %s', async outcome => {
    const gate = Promise.withResolvers<Reply>();
    let reads = 0, auth = 0;
    const h = await editor('about', 'published', false, { intercept(url) {
      if (url === '/pages/about' && ++reads === 1) return gate.promise;
      if (url === '/auth/me' && ++auth === 1) return response({}, 401);
    } });
    for (const id of ['deTitle', 'deSlug', 'deBody', 'enTitle', 'enBody']) expect(h.el(id).closest('[inert]')).not.toBeNull();
    for (const id of ['deGear', 'dePortraitAlt', 'dePortraitChoose', 'deGearSave']) {
      expect(h.el(id).closest('[inert]')).toBeNull();
      expect(h.el(id).disabled).toBe(false);
    }
    h.el('deGear').value = 'New camera'; h.el('deGear').fire('input');
    h.el('dePortraitAlt').value = 'New alt'; h.el('dePortraitAlt').fire('input');
    if (outcome === 'owner resume') {
      h.dispatch('focus'); await settle();
      h.resume().click(); await settle();
    }
    gate.resolve(response({}, 503)); await settle();
    expect(h.el('deGear').value).toBe('New camera');
    expect(h.el('dePortraitAlt').value).toBe('New alt');
    expect(h.el('deGearSave').disabled).toBe(false);
    expect(h.el('dePortraitSave').disabled).toBe(false);
    expect(h.el('saveBtn').disabled).toBe(outcome === 'failure');
    expect(h.el('deTitle').value).toBe(outcome === 'failure' ? '' : 'de title');
    expect(h.requests.filter(({ url }) => url === '/settings/identity')).toHaveLength(1);
    h.flushStash(); h.hide();
    expect(h.storage.size).toBe(0);
    expect(h.beforeUnload().defaultPrevented).toBe(true); // Identity's own protection.
  });

  it.each(['restore', 'typing', 'changed record', 'new save', 'lost save', 'refused save', 'list 401'])('defers to the actual equipment confirmation without queueing or dismissing the draft: %s', async action => {
    const storage = await localDraft('about');
    const original = [...storage];
    const gate = Promise.withResolvers<Reply>();
    const list = Promise.withResolvers<Reply>();
    const refusal = Promise.withResolvers<Reply>();
    let lists = 0;
    let receipt: Reply;
    let reads = 0;
    const h = await editor('about', 'published', false, { storage, nativeConfirm: true, intercept(url, init) {
      if (action === 'list 401' && url.endsWith('/revisions') && ++lists === 1) return list.promise;
      if (url === '/pages/about' && !init.method) {
        if (++reads === 1) return gate.promise;
        if (action === 'lost save' && reads === 2) return response({}, 503);
        if (action === 'lost save') return receipt;
      }
      if (action === 'lost save' && url === '/pages/about' && init.method === 'PUT') throw new Error('lost response');
      if (action === 'refused save' && url === '/pages/about' && init.method === 'PUT') return refusal.promise;
      if (url === '/settings/identity' && init.method === 'PUT') return response({ code: 'identity_conflict' }, 409);
    } });
    h.el('deGear').value = 'Equipment edit'; h.el('deGear').fire('input');
    h.el('deGearSave').click(); await settle();
    h.el('deGearReload').click(); await settle();
    expect(h.el('adminConfirmTitle').textContent).toBe(copy.en.aboutGearReload);
    gate.resolve(undefined); await settle();
    expect(h.el('adminConfirmTitle').textContent).toBe(copy.en.aboutGearReload);
    await answer(h.dom, 'Escape');
    expect(h.el('adminConfirm').open).toBe(false);
    expect(h.session.size).toBe(0);
    h.flushStash(); h.hide();
    expect([...storage]).toEqual(original);
    const retry = h.el('reviewDraftBtn');
    expect(retry.hidden).toBe(false);
    expect(retry.textContent).toBe(copy.en.pagesReviewDraft);
    if (action === 'list 401') {
      list.resolve(response({}, 401)); await settle();
      expect(retry.hidden).toBe(true);
      retry.click(); await settle();
      expect(h.el('adminConfirm').open).toBe(false);
      expect(h.el('deTitle').value).toBe('de title');
      expect(h.session.size).toBe(0);
      expect([...storage]).toEqual(original);
      expect(h.context.location).toMatchObject({ href: '' });
      h.resume().click(); await settle();
      expect(h.reads()).toBe(2);
      expect(h.el('adminConfirmTitle').textContent).toBe(copy.en.pagesRestore);
      await answer(h.dom, 'ok');
      expect(h.el('deTitle').value).toBe('Local heading');
      expect(h.el('deGear').value).toBe('Equipment edit');
      expect(pageWrites(h.requests)).toEqual([]);
      return;
    }
    if (action === 'lost save') {
      h.el('saveBtn').click(); await settle(); await answer(h.dom, 'ok');
      expect(h.reads()).toBe(2);
      expect(h.dom.document.querySelector('.write-recovery')!.textContent).toContain(copy.en.writeUnknown);
      const sent = JSON.parse(String(pageWrites(h.requests)[0]!.init.body));
      receipt = response({ ...h.page, ownerUserId: owner, updatedAt: nextNavigation, lastSaveId: sent.saveId });
      h.check().click(); await settle();
      expect(h.reads()).toBe(3);
      expect(h.dom.document.querySelector('.write-recovery')!.textContent).toContain(copy.en.writeSaved);
      expect(pageWrites(h.requests)).toHaveLength(1);
      expect(h.el('adminConfirm').open).toBe(false);
      expect(h.el('deTitle').value).toBe('de title');
      expect([...storage]).toEqual(original);
      expect(h.session.size).toBe(0);
      return;
    }
    if (action === 'refused save') {
      h.el('saveBtn').click(); await settle(); await answer(h.dom, 'ok');
      expect(retry.hidden).toBe(false);
      expect(retry.disabled).toBe(true);
      retry.click(); await settle();
      expect(h.el('adminConfirm').open).toBe(false);
      refusal.resolve(response({ error: 'Refused' }, 400)); await settle();
      expect(retry.hidden).toBe(false);
      expect(retry.disabled).toBe(false);
      expect([...storage]).toEqual(original);
      expect(h.el('adminConfirm').open).toBe(false);
    }
    if (action === 'typing') h.editors[1]!.codemirror.replaceSelection('New ');
    if (action === 'changed record') {
      const [key, raw] = original[0]!;
      storage.set(key, raw + ' ');
    }
    if (action === 'new save') {
      h.el('saveBtn').click(); await settle(); await answer(h.dom, 'ok');
    }
    retry.focus(); expect(h.dom.document.activeElement).toBe(retry);
    retry.click(); await settle();
    if (action === 'restore' || action === 'refused save') {
      expect(h.el('adminConfirmTitle').textContent).toBe(copy.en.pagesRestore);
      await answer(h.dom, 'ok');
      expect(h.el('deTitle').value).toBe('Local heading');
      expect(h.dom.document.activeElement).toBe(h.el('saveBtn'));
    } else {
      expect(h.el('adminConfirm').open).toBe(false);
      expect(h.el('actionError').textContent).toBe(copy.en.pagesChanged);
      expect(h.el('deTitle').value).toBe('de title');
      if (action === 'typing') expect(h.editors[1]!.value()).toBe('New en body');
    }
    expect(h.el('deGear').value).toBe('Equipment edit');
    expect(h.session.size).toBe(0);
    expect(pageWrites(h.requests)).toHaveLength(action === 'new save' || action === 'refused save' ? 1 : 0);
  });
});

describe('page consent across other operations', () => {
  it.each(['publish', 'unpublish'])('fences competing decisions during %s and preserves typing, locked slugs and the next save base', async action => {
    const gate = Promise.withResolvers<Reply>();
    const h = await editor('contact', action === 'publish' ? 'draft' : 'published', false, { revisions: [revision],
      intercept: url => url.endsWith('/' + action) ? gate.promise : undefined });
    h.el(action + 'Btn').click(); await settle();
    expect(h.el('deSlug').readOnly).toBe(true);
    expect(h.el('enSlug').readOnly).toBe(true);
    h.restore().click(); h.el('saveBtn').click(); h.el('deleteBtn').click(); h.el(action + 'Btn').click(); await settle();
    expect(h.questions).toHaveLength(1);
    expect(h.requests.filter(r => r.url.endsWith('/rev-1') || r.url.endsWith('/deletion'))).toEqual([]);
    expect(pageWrites(h.requests)).toHaveLength(1);
    h.el('deTitle').value = 'Neue Überschrift'; h.el('deTitle').fire('input');
    h.editors[1]!.codemirror.replaceSelection('New ');
    h.flushStash();
    h.page.status = action === 'publish' ? 'published' : 'draft';
    h.page.updatedAt = nextNavigation;
    for (const locale of ['de', 'en'] as const) h.page[locale].publishedAt ??= nextNavigation;
    gate.resolve(response({ saved: h.page, build: { ok: true } })); await settle();
    expect(h.el('deTitle').value).toBe('Neue Überschrift');
    expect(h.editors[1]!.value()).toBe('New en body');
    expect(h.el('deSlug').readOnly).toBe(true);
    expect(h.el('enSlug').readOnly).toBe(true);
    expect(h.beforeUnload().defaultPrevented).toBe(true);
    expect(JSON.parse([...h.storage.values()][0]!)).toMatchObject({
      payload: { de: { title: 'Neue Überschrift' }, en: { bodyMarkdown: 'New en body' } }, recovery: { baseUpdatedAt: nextNavigation },
    });
    h.el('saveBtn').click(); await settle();
    expect(pageWrites(h.requests).map(r => r.init.method)).toEqual(['POST', 'PUT']);
    expect(JSON.parse(String(pageWrites(h.requests)[1]!.init.body))).toMatchObject({ updatedAt: nextNavigation,
      de: { title: 'Neue Überschrift', slug: 'de-contact' }, en: { bodyMarkdown: 'New en body', slug: 'en-contact' } });
    expect(h.beforeUnload().defaultPrevented).toBe(false);
  });

  it.each(['while publishing', 'after publish', 'after refusal', 'after unpublish refusal'])('invalidates an earlier revision even when it arrives %s', async phase => {
    const action = phase === 'after unpublish refusal' ? 'unpublish' : 'publish';
    const read = Promise.withResolvers<Reply>(), lifecycle = Promise.withResolvers<Reply>();
    const h = await editor('contact', action === 'publish' ? 'draft' : 'published', false, { revisions: [revision], intercept(url) {
      if (url.endsWith('/rev-1')) return read.promise;
      if (url.endsWith('/' + action)) return lifecycle.promise;
    } });
    h.restore().click(); await settle();
    h.el(action + 'Btn').click(); await settle();
    expect(h.el('enSlug').readOnly).toBe(true);
    if (phase === 'while publishing') { read.resolve(undefined); await settle(); }
    const refused = phase.endsWith('refusal');
    if (refused) lifecycle.resolve(response({ error: 'Not published' }, 409));
    else {
      h.page.status = 'published'; h.page.updatedAt = nextNavigation;
      h.page.de.publishedAt = h.page.en.publishedAt = nextNavigation;
      lifecycle.resolve(response({ saved: h.page, build: { ok: true } }));
    }
    await settle();
    if (phase !== 'while publishing') { read.resolve(undefined); await settle(); }
    if (refused) expect(h.el('actionError').textContent).toBe('Not published');
    expect(h.questions).toHaveLength(1);
    expect(h.editors[0]!.value()).toBe('de body');
    expect(h.el('deSlug').value).toBe('de-contact');
    expect(h.el('enSlug').readOnly).toBe(!refused || action === 'unpublish');
    expect(h.beforeUnload().defaultPrevented).toBe(false);
    expect(h.storage.size).toBe(0);
    h.restore().click(); await settle();
    expect(h.editors[0]!.value()).toBe('Earlier German body');
    expect(h.el('deSlug').value).toBe(refused && action === 'publish' ? 'old-contact' : 'de-contact');
    h.el('saveBtn').click(); await settle();
    expect(pageWrites(h.requests).map(r => r.init.method)).toEqual(['POST', 'PUT']);
    expect(JSON.parse(String(pageWrites(h.requests)[1]!.init.body))).toMatchObject({
      updatedAt: refused ? stamp : nextNavigation, en: { slug: refused && action === 'publish' ? 'earlier-contact' : 'en-contact' },
    });
  });

  it('keeps locked URLs when a local draft predates first publication', async () => {
    const draft = await editor();
    draft.el('deSlug').value = 'never-published'; draft.el('deSlug').fire('input');
    draft.editors[0]!.codemirror.replaceSelection('Recovered '); draft.flushStash();
    const original = [...draft.storage];
    const h = await editor('contact', 'published', false, { storage: draft.storage, nativeConfirm: true });
    await answer(h.dom, 'ok');
    expect(h.el('deSlug').value).toBe('de-contact');
    expect(h.el('deSlug').readOnly).toBe(true);
    expect(h.editors[0]!.value()).toBe('Recovered de body');
    expect([...h.storage]).toEqual(original);
    h.el('saveBtn').click(); await settle(); await answer(h.dom, 'ok');
    expect(JSON.parse(String(pageWrites(h.requests)[0]!.init.body)).de.slug).toBe('de-contact');
  });

  it('requires live Save consent when a restarted page read predates the restored draft', async () => {
    const storage = new Map<string, string>();
    const restart = Promise.withResolvers<Reply>();
    let reads = 0;
    const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true, intercept(url, init) {
      if (url !== '/pages/contact' || init.method) return;
      if (++reads === 1) return response({}, 401);
      if (reads === 2) return restart.promise;
    } });
    h.resume().click(); await settle();
    const old = structuredClone(h.page);
    h.page.updatedAt = nextNavigation;
    h.page.status = 'published';
    h.page.de.publishedAt = h.page.en.publishedAt = nextNavigation;
    h.page.de.slug = 'live-slug';
    const sibling = await editor('contact', 'published', false, { storage, intercept: url => url === '/pages/contact'
      ? response({ ...h.page, ownerUserId: owner, lastSaveId: null }) : undefined });
    sibling.editors[0]!.codemirror.replaceSelection('Local '); sibling.flushStash();
    restart.resolve(response({ ...old, ownerUserId: owner, lastSaveId: null })); await settle();
    await answer(h.dom, 'ok');
    expect(h.editors[0]!.value()).toBe('Local de body');
    h.el('saveBtn').click(); await settle();
    expect(pageWrites(h.requests)).toEqual([]);
    expect(h.dom.document.querySelector('.write-recovery')!.querySelector('details')!.hidden).toBe(false);
    h.choice(copy.en.writeRebase!).click(); await settle();
    expect(h.el('deSlug').readOnly).toBe(true);
    expect(h.el('deSlug').value).toBe('live-slug');
    h.el('saveBtn').click(); await settle();
    expect(h.el('adminConfirmTitle').textContent).toBe(copy.en.pagesSaveConfirm);
    await answer(h.dom, 'Escape');
    expect(pageWrites(h.requests)).toEqual([]);
    h.el('saveBtn').click(); await settle(); await answer(h.dom, 'ok');
    expect(pageWrites(h.requests)).toHaveLength(1);
    expect(JSON.parse(String(pageWrites(h.requests)[0]!.init.body))).toMatchObject({
      updatedAt: nextNavigation, de: { slug: 'live-slug', bodyMarkdown: 'Local de body' },
    });
  });

  it.each(['published', 'unchanged', 'created then deleted'])('protects URLs through same-base Restore when the page is %s', async outcome => {
    const absent = outcome === 'created then deleted';
    const draft = await editor('contact', 'draft', false, { intercept(url) {
      if (absent && url === '/pages/contact') return response(absentContact());
    } });
    draft.el('deSlug').value = 'local-only'; draft.el('deSlug').fire('input');
    draft.flushStash();
    const probe = Promise.withResolvers<Reply>();
    let reads = 0;
    const h = await editor('contact', 'draft', false, { storage: draft.storage, nativeConfirm: true, intercept(url) {
      if (url !== '/pages/contact') return;
      if (++reads === 2) return probe.promise;
      if (absent) return response(absentContact());
    } });
    await answer(h.dom, 'ok');
    expect(h.el('deSlug').value).toBe('local-only');
    expect(h.el('deSlug').readOnly).toBe(true);
    if (outcome === 'unchanged') {
      probe.resolve(undefined); await settle();
      expect(h.el('deSlug').readOnly).toBe(false);
      expect(h.el('deSlug').value).toBe('local-only');
      return;
    }
    probe.resolve(response({ ...h.page, status: 'published', updatedAt: nextNavigation, ownerUserId: owner,
      lastSaveId: null, de: { ...h.page.de, slug: 'public-url', publishedAt: nextNavigation } }));
    await settle();
    h.choice(copy.en.writeKeepEditing!).click(); await settle();
    if (absent) { h.check().click(); await settle(); expect(reads).toBe(3); }
    expect(h.el('deSlug').readOnly).toBe(true);
    expect(h.el('deSlug').value).toBe('local-only');
    h.el('deTitle').value = 'Local during comparison'; h.el('deTitle').fire('input');
    h.choice(copy.en.writeRebase!).click(); await settle();
    expect(h.el('deSlug').readOnly).toBe(!absent);
    expect(h.el('deSlug').value).toBe(absent ? 'local-only' : 'public-url');
    expect(h.el('deTitle').value).toBe('Local during comparison');
    expect([...h.storage.values()].map(raw => JSON.parse(raw).payload.de)).toContainEqual(
      expect.objectContaining({ slug: 'local-only', title: 'Local during comparison' }));
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it.each(['match', 'retry', 'unmatched'])('holds possible URL locks while recovering a live save behind an older draft: %s', async outcome => {
    const storage = new Map<string, string>();
    const initial = Promise.withResolvers<Reply>(), probe = Promise.withResolvers<Reply>(), put = Promise.withResolvers<Reply>();
    let reads = 0;
    const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true, intercept(url) {
      if (url !== '/pages/contact') return;
      if (++reads === 1) return initial.promise;
      if (reads === 2 && outcome === 'retry') return response({}, 503);
      return probe.promise;
    } });
    const sibling = await editor('contact', 'published', false, { storage, intercept(url, init) {
      if (init.method === 'PUT') return put.promise;
      if (url === '/pages/contact') return response({ ...h.page, status: 'published', ownerUserId: owner,
        lastSaveId: null, updatedAt: nextNavigation, de: { ...h.page.de, slug: 'published', publishedAt: nextNavigation } });
    } });
    sibling.editors[0]!.codemirror.replaceSelection('Local ');
    sibling.el('saveBtn').click(); await settle();
    const sent = JSON.parse(String(pageWrites(sibling.requests)[0]!.init.body));
    initial.resolve(undefined); await settle(); await answer(h.dom, 'ok');
    expect(h.el('deSlug').readOnly).toBe(true);
    expect(h.el('deSlug').value).toBe('published');
    expect(h.el('deTitle').readOnly).toBe(false);
    if (outcome === 'retry') {
      h.expectPageRetry(copy.en.writeUnknown);
      h.check().click(); await settle();
      expect(h.el('deSlug').readOnly).toBe(true);
    }
    h.editors[1]!.codemirror.replaceSelection('New ');
    h.el('deTitle').value = 'Keep'; h.el('deTitle').fire('input');
    const live = { ...h.page, ...sent, status: 'published', ownerUserId: owner,
      updatedAt: languageUpdatedAt, de: { ...sent.de, publishedAt: nextNavigation } };
    probe.resolve(response({ ...live, lastSaveId: outcome === 'unmatched' ? null : sent.saveId })); await settle();
    if (outcome === 'unmatched') {
      expect(h.el('deSlug').readOnly).toBe(true);
      h.choice(copy.en.writeRebase!).click(); await settle();
    }
    expect(h.el('deSlug').value).toBe('published');
    expect(h.el('deSlug').readOnly).toBe(true);
    expect(h.el('enSlug').readOnly).toBe(false);
    expect(h.editors[1]!.value()).toBe('New en body');
    expect(h.el('deTitle').value).toBe('Keep');
    expect(h.beforeUnload().defaultPrevented).toBe(true);
    h.el('saveBtn').click(); await settle();
    expect(h.el('adminConfirmTitle').textContent).toBe(copy.en.pagesSaveConfirm);
    await answer(h.dom, 'cancel');
    expect(pageWrites(h.requests)).toEqual([]);
    put.resolve(undefined); await settle();
  });

  it.each(['draft', 'absent', 'retry', 'absent retry'])('releases provisional slug locks after verifying a matching %s base', async outcome => {
    const storage = await localDraft(), [key, raw] = [...storage][0]!;
    const absent = outcome.startsWith('absent');
    const record = JSON.parse(raw);
    if (absent) record.recovery.baseUpdatedAt = null;
    record.recovery.attempts = [{ expectedOwnerId: owner, resource: 'contact', generation: 0, saveId: webcrypto.randomUUID(),
      baseUpdatedAt: '2026-10-28T00:00:00.000Z', sentPayload: record.payload }];
    storage.set(key, JSON.stringify(record));
    const release = Promise.withResolvers<Reply>();
    let reads = 0;
    const h = await editor('contact', 'draft', false, { storage, intercept(url) {
      if (url !== '/pages/contact') return;
      if (++reads === 1) return absent ? response(absentContact()) : undefined;
      if (reads === 2 && outcome.endsWith('retry')) return response({}, 503);
      return release.promise;
    } });
    expect(h.el('deSlug').readOnly).toBe(true);
    if (outcome.endsWith('retry')) {
      h.expectPageRetry(copy.en.writeUnknown);
      h.check().click(); await settle();
    }
    release.resolve(absent ? response(absentContact()) : undefined); await settle();
    expect(h.el('deSlug').readOnly).toBe(false);
    expect(h.el('deSlug').value).toBe(record.payload.de.slug);
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it('preserves a replacement draft slug through a stale published load, failed probe and reopen', async () => {
    const storage = new Map<string, string>();
    const held = Promise.withResolvers<Reply>();
    let reads = 0;
    const h = await editor('contact', 'published', false, { storage, nativeConfirm: true, intercept(url) {
      if (url !== '/pages/contact') return;
      if (++reads === 1) return held.promise;
      return reads === 2 ? response({}, 503) : response(absentContact());
    } });
    const replacement = await editor('contact', 'draft', false, { storage,
      intercept: url => url === '/pages/contact' ? response(absentContact()) : undefined });
    replacement.el('deTitle').value = 'Replacement'; replacement.el('deTitle').fire('input');
    replacement.el('deSlug').value = 'new-contact'; replacement.el('deSlug').fire('input');
    replacement.flushStash();
    const [key, raw] = [...storage][0]!;
    held.resolve(undefined); await settle(); await answer(h.dom, 'ok');
    h.expectPageRetry(copy.en.writeUnknown);
    expect(h.el('deSlug').value).toBe('new-contact');
    h.hide();
    const interrupted = new Map(storage);
    expect(JSON.parse([...interrupted.values()].at(-1)!).payload.de.slug).toBe('new-contact');
    h.check().click(); await settle();
    expect(h.dom.document.querySelector('.write-recovery')!.querySelector('details')!.hidden).toBe(false);
    h.choice(copy.en.writeRebase!).click(); await settle();
    expect(h.el('deSlug').readOnly).toBe(false);
    expect(h.el('deSlug').value).toBe('new-contact');
    expect(pageWrites(h.requests)).toEqual([]);
    expect(storage.get(key)).toBe(raw);
    const reopened = await editor('contact', 'draft', false, { storage: interrupted, nativeConfirm: true,
      intercept: url => url === '/pages/contact' ? response(absentContact()) : undefined });
    await answer(reopened.dom, 'ok');
    expect(reopened.el('deSlug').value).toBe('new-contact');
    expect(reopened.el('deSlug').readOnly).toBe(false);
    expect(reopened.el('deTitle').value).toBe('Replacement');
    expect(pageWrites(reopened.requests)).toEqual([]);
  });

  it('does not install a late publication response after owner loss', async () => {
    const gate = Promise.withResolvers<Reply>();
    let auth = 0;
    const h = await editor('contact', 'draft', false, { intercept(url) {
      if (url.endsWith('/publish')) return gate.promise;
      if (url === '/auth/me' && ++auth === 1) return response({}, 401);
    } });
    h.el('publishBtn').click(); await settle();
    h.editors[0]!.codemirror.replaceSelection('Unsaved ');
    h.dispatch('focus'); await settle();
    const original = [...h.storage];
    gate.resolve(response({ saved: { ...h.page, status: 'published', updatedAt: nextNavigation,
      de: { ...h.page.de, publishedAt: nextNavigation } }, build: { ok: true } })); await settle();
    expect(h.el('pageState').textContent).toBe(copy.en.pagesDraft);
    expect(h.el('deSlug').readOnly).toBe(false);
    expect(h.editors[0]!.value()).toBe('Unsaved de body');
    expect([...h.storage]).toEqual(original);
    expect(h.resume().hidden).toBe(false);
    h.resume().click(); await settle();
    expect(h.resume().hidden).toBe(true);
    expect(h.beforeUnload().defaultPrevented).toBe(true);
    expect(pageWrites(h.requests)).toHaveLength(1);
  });

  it.each([false, true])('does not send a live Save for a revision that landed during confirmation (preparation: %s)', async prepare => {
    const gate = Promise.withResolvers<Reply>();
    const h = await editor('contact', 'published', prepare, { revisions: [revision], nativeConfirm: true,
      intercept: url => url.endsWith('/rev-1') ? gate.promise : undefined });
    h.restore().click(); await settle();
    h.el('saveBtn').click(); await settle();
    expect(h.el('adminConfirm').open).toBe(true);
    gate.resolve(undefined); await settle();
    expect(h.editors[1]!.value()).toBe('Earlier English body');
    await answer(h.dom, 'ok');
    expect(pageWrites(h.requests)).toEqual([]);
    expect(h.el('actionError').textContent).toBe(copy.en.pagesChanged);
    expect(h.beforeUnload().defaultPrevented).toBe(true);
    h.el('saveBtn').click(); await settle(); await answer(h.dom, 'ok');
    expect(pageWrites(h.requests)).toHaveLength(1);
    expect(JSON.parse(String(pageWrites(h.requests)[0]!.init.body)).en.bodyMarkdown).toBe('Earlier English body');
  });

  it.each(['publish', 'unpublish', 'save'])('rejects edits during %s consent without sending or replaying', async action => {
    const h = await editor('contact', action === 'publish' ? 'draft' : 'published', false, { nativeConfirm: true });
    h.el(action + 'Btn').click(); await settle();
    h.el('deTitle').value = 'New heading'; h.el('deTitle').fire('input');
    await answer(h.dom, 'ok');
    expect(pageWrites(h.requests)).toEqual([]);
    expect(h.el('deTitle').value).toBe('New heading');
    expect(h.el('actionError').textContent).toBe(copy.en.pagesChanged);
  });

  it.each(['read', 'revision', 'save', 'publish', 'unpublish', 'delete'])('invalidates %s across A → paused → A even on the same page and generation', async action => {
    let auth = 0;
    const gate = Promise.withResolvers<Reply>();
    const h = await editor('contact', action === 'publish' ? 'draft' : 'published', false, { revisions: [revision], nativeConfirm: true,
      intercept(url) {
        if (url === '/auth/me' && ++auth === 1) return response({}, 401);
        if (action === 'read' && url.endsWith('/rev-1')) return gate.promise;
      } });
    if (action === 'revision') h.editors[1]!.codemirror.replaceSelection('Local ');
    if (action === 'read' || action === 'revision') h.restore().click();
    else h.el(action + 'Btn').click();
    await settle();
    h.dispatch('focus'); await settle();
    h.resume().click(); await settle();
    expect(h.resume().hidden).toBe(true);
    expect(h.reads()).toBe(2);
    if (action === 'read') { gate.resolve(undefined); await settle(); }
    else await answer(h.dom, 'ok');
    expect(h.el('actionError').textContent).toBe(copy.en.pagesChanged);
    expect(h.editors[0]!.value()).toBe('de body');
    expect(h.editors[1]!.value()).toBe(action === 'revision' ? 'Local en body' : 'en body');
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it('keeps the superseded attempt after Check again without blocking Restore or Delete on the acknowledged version', async () => {
    let puts = 0;
    const newBase = '2026-10-29T00:01:00.000Z';
    const h = await editor('contact', 'draft', false, { revisions: [revision], nativeConfirm: true, intercept(url, init) {
      if (init.method === 'PUT' && ++puts === 1) return response({}, 500);
      if (url.endsWith('/deletion')) return response({ ...impact('contact'), updatedAt: newBase });
    } });
    h.el('saveBtn').click(); await settle();
    const first = JSON.parse(String(pageWrites(h.requests)[0]!.init.body));
    expect(h.reads()).toBe(2);
    h.restore().click(); h.el('deleteBtn').click(); await settle();
    expect(h.dom.document.getElementById('adminConfirm')).toBeNull();
    expect(h.requests.filter(({ url }) => url.endsWith('/deletion') || url.endsWith('/rev-1'))).toEqual([]);
    h.el('deTitle').value = 'Different'; h.el('deTitle').fire('input');
    h.el('saveBtn').click(); await settle();
    h.page.updatedAt = newBase;
    h.check().click(); await settle();
    expect(h.reads()).toBe(3);
    expect(h.dom.document.querySelector('.write-recovery')!.textContent).not.toContain(copy.en.writeNotVisible);
    expect(pageWrites(h.requests)).toHaveLength(2);
    expect(JSON.parse(String(pageWrites(h.requests)[1]!.init.body)).saveId).not.toBe(first.saveId);
    h.el('deleteBtn').click(); await settle();
    expect(h.el('adminConfirmTitle').textContent).toBe(copy.en.pagesDelete);
    await answer(h.dom, 'cancel');
    h.restore().click(); await settle();
    expect(h.editors[0]!.value()).toBe('Earlier German body');
    h.flushStash();
    const record = JSON.parse([...h.storage.values()][0]!);
    expect(record.recovery).toMatchObject({ baseUpdatedAt: newBase, attempts: [{ saveId: first.saveId, baseUpdatedAt: stamp }] });
    expect(pageWrites(h.requests)).toHaveLength(2);
  });
});

describe('inline page upload owner checks', () => {
  it.each(['check', 'retry', 'check after ABA'])('does not let a delayed %s authenticate past a newer focus loss or bypass page Continue', async action => {
    const held = Promise.withResolvers<Reply>();
    let auth = 0, probes = 0, scope = bilingual;
    const image = { key: 'pages/contact/coast', src: 'https://journal.test/coast', width: 60, height: 40 };
    const h = await editor('contact', 'draft', false, { intercept(url) {
      if (url === '/language') return response(scope);
      if (url === '/auth/me') {
        if (++auth === 1) return held.promise;
        if (auth === 2) return response({ userId: otherOwner });
      }
      if (url.startsWith('/upload/receipts/')) {
        const uploadId = url.split('/').at(-1);
        if (++probes === 1) return action === 'retry'
          ? response({ state: 'retryable', ownerUserId: owner, uploadId, retryGeneration: 1 })
          : response({}, 404);
        return response({ state: 'accepted', ownerUserId: owner, uploadId, result: image });
      }
    } });
    const sends: FormData[] = [];
    // Use the real media client for /auth/me and receipts, replacing only XHR.
    Object.assign(h.context, { FormData, XMLHttpRequest: class {
      status = 200; responseText = ''; onload!: () => void; onerror!: () => void;
      open() {}
      send(form: FormData) {
        sends.push(form);
        if (sends.length === 1) { this.onerror(); return; }
        this.responseText = JSON.stringify({ ...image, state: 'accepted', ownerUserId: owner, uploadId: form.get('uploadId') });
        this.onload();
      }
    } });
    Reflect.set(h.el('deBodyImgFile'), 'files', [new File(['coast'], 'coast.jpg')]);
    h.el('deBodyImgUpload').click(); await settle();
    // A cursor notification at the unchanged position must not force manual placement.
    h.editors[0]!.codemirror.setCursor({ line: 0, ch: 0 });
    const manual = h.dom.created.find(b => b.tagName === 'BUTTON' && b.closest('.form-actions')
      && b.textContent === (action === 'retry' ? copy.en.uploadRetry : copy.en.uploadCheckAgain))!;
    manual.click(); await settle();
    h.dispatch('focus'); await settle();
    if (action === 'check after ABA') {
      h.resume().click(); await settle();
      expect(h.resume().hidden).toBe(true);
    }
    held.resolve(response({ userId: owner })); await settle();
    expect(h.resume().hidden).toBe(action === 'check after ABA');
    expect(h.el('deBodyImgStatus').textContent).toBe(copy.en.uploadOwnerChanged);
    if (action !== 'check after ABA') {
      scope = germanOnly;
      h.resume().click(); await settle();
      manual.click(); await settle();
      expect(h.resume().hidden).toBe(false);
      expect(h.dom.document.querySelector('.write-recovery')!.textContent).toContain(copy.en.pagesScopeChanged);
    }
    expect(h.editors[0]!.value()).toBe('de body');
    expect(probes).toBe(1);
    expect(sends).toHaveLength(1);
    scope = bilingual;
    if (action !== 'check after ABA') { h.resume().click(); await settle(); }
    expect(probes).toBe(1);
    expect(sends).toHaveLength(1);
    manual.click(); await settle();
    expect(h.editors[0]!.value()).toContain(image.src);
    expect(probes).toBe(action === 'retry' ? 1 : 2);
    expect(sends).toHaveLength(action === 'retry' ? 2 : 1);
    if (action === 'retry') {
      expect(sends[1]!.get('uploadId')).toBe(sends[0]!.get('uploadId'));
      expect(sends[1]!.get('retryGeneration')).toBe('1');
    }
    expect(pageWrites(h.requests)).toEqual([]);
  });
});

describe('page save evidence and language versions', () => {
  it.each(['match', 'mismatch', 'failed then match', 'failed then mismatch', 'same base then match', 'same base then mismatch'])(
    'checks a pristine conflict before retiring only its temporary evidence: %s', async outcome => {
      const storage = await localDraft(), sibling = [...storage];
      const receipt = Promise.withResolvers<Reply>();
      let reads = 0;
      const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true, intercept(url, init) {
        if (init.method === 'PUT') return response({ code: 'conflict' }, 409);
        if (url !== '/pages/contact') return;
        if (++reads === 2 && outcome.startsWith('failed')) return response({}, 503);
        if (reads === 2 && outcome.startsWith('same base')) return;
        if (reads > 1) return receipt.promise;
      } });
      await answer(h.dom, 'cancel');
      h.el('saveBtn').click(); await settle();
      const sent = JSON.parse(String(pageWrites(h.requests)[0]!.init.body));
      expect(storage.size).toBe(2);
      expect(JSON.parse([...storage.values()][1]!).recovery.attempts).toMatchObject([{ saveId: sent.saveId }]);
      if (outcome.includes('then')) {
        expect(h.dom.document.querySelector('.write-recovery')!.textContent).toContain(
          outcome.startsWith('failed') ? copy.en.writeUnknown : copy.en.writeNotVisible);
        h.check().click(); await settle();
      }
      const matched = !outcome.endsWith('mismatch');
      receipt.resolve(response({ ...h.page, ownerUserId: owner, updatedAt: nextNavigation, lastSaveId: matched ? sent.saveId : null }));
      await settle();
      expect(h.reads()).toBe(outcome.includes('then') ? 3 : 2);
      const panel = h.dom.document.querySelector('.write-recovery')!;
      expect(panel.textContent).toContain(matched ? copy.en.writeSaved : copy.en.writeChanged);
      expect(panel.querySelector('details')!.hidden).toBe(matched);
      if (!matched) expect(h.choice(copy.en.writeRebase!).disabled).toBe(true);
      expect([...storage]).toEqual(sibling);
      expect(h.beforeUnload().defaultPrevented).toBe(false);
      expect(pageWrites(h.requests)).toHaveLength(1);
      const fresh = await editor('contact', 'draft', false, { storage, nativeConfirm: true });
      await answer(fresh.dom, 'ok');
      expect(fresh.el('deTitle').value).toBe('Local heading');
      expect(pageWrites(fresh.requests)).toEqual([]);
    });

  it.each(['direct', 'owner pause', 'validation'])('retires only the pristine temporary Save on refusal (%s) and reoffers the real draft in a fresh session', async phase => {
    const storage = await localDraft(), original = [...storage];
    const held = Promise.withResolvers<Reply>();
    let scope = bilingual;
    const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true, intercept(url, init) {
      if (url === '/language') return response(scope);
      if (url === '/pages') return response(catalogue(scope));
      if (url === '/auth/me') return response({}, 401);
      if (init.method === 'PUT') return held.promise;
    } });
    await answer(h.dom, 'cancel');
    if (phase !== 'validation') scope = { ...germanOnly, updatedAt: revision.savedAt };
    h.el('saveBtn').click(); await settle();
    const sent = JSON.parse(String(pageWrites(h.requests)[0]!.init.body));
    expect(sent.languageUpdatedAt).toBe(languageUpdatedAt);
    expect(storage.size).toBe(2);
    if (phase === 'owner pause') {
      h.dispatch('focus'); await settle();
      expect(h.resume().hidden).toBe(false);
      expect(storage.size).toBe(2);
    }
    held.resolve(phase === 'validation' ? response({ error: 'Refused' }, 400) : response({ code: 'page_scope_changed' }, 409));
    await settle();
    expect(h.el('actionError').textContent).toBe(phase === 'validation' ? 'Refused' : copy.en.pagesScopeChanged);
    expect(h.beforeUnload().defaultPrevented).toBe(false);
    expect(pageWrites(h.requests)).toHaveLength(1);
    expect([...storage]).toEqual(original);
    scope = { ...bilingual, updatedAt: '2026-10-30T00:00:00.000Z' };
    const intercept: Intercept = url => url === '/language' ? response(scope) : url === '/pages' ? response(catalogue(scope)) : undefined;
    const same = await editor('contact', 'draft', false, { storage, session: h.session, intercept });
    expect(same.questions).toEqual([]);
    const fresh = await editor('contact', 'draft', false, { storage, nativeConfirm: true, intercept });
    expect(fresh.el('adminConfirmTitle').textContent).toBe(copy.en.pagesRestore);
    expect([...storage]).toEqual(original);
    await answer(fresh.dom, 'ok');
    expect(fresh.el('deTitle').value).toBe('Local heading');
    expect(fresh.editors[0]!.value()).toBe('Local de body');
    expect(pageWrites(fresh.requests)).toEqual([]);
  });

  it.each(['older', 'matching receipt', 'same', 'absent', 'malformed', ...extendedYears, '404', '503', 'malformed JSON', 'other owner', 'wrong page', 'missing receipt'])(
    'only releases an older attempt after an owner-bound same-base unmatched read: %s', async outcome => {
      const first = await editor();
      first.editors[1]!.codemirror.replaceSelection('Recovered ');
      first.fail(500, {}); first.el('saveBtn').click(); await settle();
      const storage = first.storage, [key, raw] = [...storage][0]!;
      const record = JSON.parse(raw);
      const attempt = record.recovery.attempts[0];
      if (outcome === 'absent') delete attempt.sentPayload.languageUpdatedAt;
      if (outcome === 'malformed') attempt.sentPayload.languageUpdatedAt = '2026-10-29T00:03:00Z';
      if (extendedYears.includes(outcome)) attempt.sentPayload.languageUpdatedAt = outcome;
      const original = JSON.stringify(record);
      storage.set(key, original);
      const scope = outcome === 'same' ? bilingual : { ...bilingual, updatedAt: revision.savedAt };
      const held = Promise.withResolvers<Reply>();
      let reads = 0;
      const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true, revisions: [revision], intercept(url) {
        if (url === '/language') return response(scope);
        if (url === '/pages') return response(catalogue(scope));
        if (url === '/pages/contact' && ++reads === 2) return held.promise;
      } });
      await answer(h.dom, 'ok');
      h.restore().click(); await settle();
      expect(h.requests.filter(r => r.url.endsWith('/rev-1'))).toEqual([]);
      const current = { ...h.page, ownerUserId: owner, lastSaveId: null };
      if (outcome === 'matching receipt') held.resolve(response({ ...current, updatedAt: nextNavigation,
        en: attempt.sentPayload.en, lastSaveId: attempt.saveId }));
      else if (outcome === '404' || outcome === '503') held.resolve(response({}, Number(outcome)));
      else if (outcome === 'malformed JSON') held.resolve({ ok: true, status: 200, json: async () => { throw new SyntaxError(); } });
      else if (outcome === 'other owner') held.resolve(response({ ...current, ownerUserId: otherOwner }));
      else if (outcome === 'wrong page') held.resolve(response({ ...current, key: 'about' }));
      else if (outcome === 'missing receipt') held.resolve(response({ ...current, lastSaveId: undefined }));
      else held.resolve(response(current));
      await settle();
      expect(h.reads()).toBe(2);
      expect(h.editors[1]!.value()).toBe('Recovered en body');
      if (outcome === 'matching receipt') {
        expect(h.storage.size).toBe(0);
        expect(h.beforeUnload().defaultPrevented).toBe(false);
        expect(h.dom.document.querySelector('.write-recovery')!.textContent).toContain(copy.en.writeSaved);
      } else {
        expect(h.beforeUnload().defaultPrevented).toBe(true);
        expect(storage.get(key)).toBe(original);
        h.restore().click(); await settle();
        expect(h.el('adminConfirm').open).toBe(outcome === 'older');
        expect(h.requests.filter(r => r.url.endsWith('/rev-1'))).toHaveLength(outcome === 'older' ? 1 : 0);
        if (outcome === 'older') {
          await answer(h.dom, 'ok');
          expect(h.editors[0]!.value()).toBe('Earlier German body');
          h.flushStash();
          expect(JSON.parse([...storage.values()].at(-1)!).recovery.attempts).toEqual([attempt]);
          expect(storage.get(key)).toBe(original);
        }
      }
      expect(pageWrites(h.requests)).toEqual([]);
    });

  it('keeps a newer sibling PUT pending when this tab’s initial read spans a language round trip', async () => {
    const storage = new Map<string, string>();
    const held = Promise.withResolvers<Reply>(), put = Promise.withResolvers<Reply>();
    let reads = 0;
    const older = await editor('contact', 'draft', false, { storage, nativeConfirm: true, revisions: [revision],
      intercept: url => url === '/pages/contact' && ++reads === 1 ? held.promise : undefined });
    const newer = { ...bilingual, updatedAt: revision.savedAt };
    const sibling = await editor('contact', 'draft', false, { storage, intercept(url, init) {
      if (url === '/language') return response(newer);
      if (url === '/pages') return response(catalogue(newer));
      if (init.method === 'PUT') return put.promise;
    } });
    sibling.editors[1]!.codemirror.replaceSelection('In flight ');
    sibling.el('saveBtn').click(); await settle();
    const [key, raw] = [...storage][0]!;
    expect(JSON.parse(raw).recovery.attempts[0].sentPayload.languageUpdatedAt).toBe(newer.updatedAt);
    held.resolve(undefined); await settle(); await answer(older.dom, 'ok');
    expect(older.reads()).toBe(2);
    older.restore().click(); await settle();
    expect(older.el('adminConfirm').open).toBe(false);
    expect(older.requests.filter(r => r.url.endsWith('/rev-1'))).toEqual([]);
    expect(older.editors[1]!.value()).toBe('In flight en body');
    expect(storage.get(key)).toBe(raw);
    expect(pageWrites(older.requests)).toEqual([]);
    put.resolve(undefined); await settle();
    expect(pageWrites(sibling.requests)).toHaveLength(1);
  });
});

describe('recovering a single-language draft in a bilingual page', () => {
  async function singleDraft(locale: 'de' | 'en', pending = false) {
    const scope = { primary: locale, locales: [locale], updatedAt: navigationUpdatedAt };
    const first = await editor('contact', 'draft', false, { intercept(url) {
      if (url === '/language') return response(scope);
      if (url === '/pages') return response(catalogue(scope));
    } });
    first.el(locale + 'Title').value = 'Local heading'; first.el(locale + 'Title').fire('input');
    first.el(locale + 'Slug').value = 'local-slug'; first.el(locale + 'Slug').fire('input');
    first.editors[locale === 'de' ? 0 : 1]!.codemirror.replaceSelection('Local ');
    if (pending) {
      first.fail(503, {}); first.el('saveBtn').click(); await settle();
    } else first.flushStash();
    const [key, original] = [...first.storage][0]!;
    const draft = JSON.parse(original);
    // The disabled row was part of the old form, never of the author's save.
    Object.assign(draft.payload[locale === 'de' ? 'en' : 'de'], {
      title: 'Stale', bodyMarkdown: 'Stale body', slug: 'stale', images: { old: { width: 1, height: 2 } },
    });
    const raw = JSON.stringify({ ...draft, savedAt: stamp });
    return { key, raw, storage: new Map([[key, raw]]) };
  }

  it.each(['de', 'en'] as const)('offers only %s, preserves the live slugs and other translation, and retires the exact copy on Save', async locale => {
    const { key, raw, storage } = await singleDraft(locale);
    const other = locale === 'de' ? 'en' : 'de';
    const h = await editor('contact', 'published', false, { storage, nativeConfirm: true });
    const time = vm.runInContext(`AdminFormat.dateTime("${stamp}")`, h.context);
    expect(h.el('adminConfirmBody').textContent).toBe(copy.en.pagesRestoreLocale!.replace('{locale}', locale.toUpperCase()).replace('{time}', time));
    expect(h.el(locale + 'Title').value).toBe(locale + ' title');
    await answer(h.dom, 'ok');
    expect(h.el(locale + 'Title').value).toBe('Local heading');
    expect(h.el(locale + 'Slug').value).toBe(locale + '-contact');
    expect(h.el(other + 'Title').value).toBe(other + ' title');
    expect(h.reads()).toBe(2);
    expect(pageWrites(h.requests)).toEqual([]);
    expect(h.beforeUnload().defaultPrevented).toBe(true);
    expect(storage.get(key)).toBe(raw);
    h.el('saveBtn').click(); await settle(); await answer(h.dom, 'ok');
    const sent = JSON.parse(String(pageWrites(h.requests)[0]!.init.body));
    expect(sent[locale]).toMatchObject({ bodyMarkdown: 'Local ' + locale + ' body', slug: locale + '-contact' });
    expect(sent[other]).toEqual({ locale: other, title: other + ' title', slug: other + '-contact', bodyMarkdown: other + ' body', images: {} });
    expect(storage.size).toBe(0);
    expect(h.beforeUnload().defaultPrevented).toBe(false);
  });

  it.each(['decline', 'new translation', 'account loss', 'changed bytes'])('does not widen a pending copy after %s', async change => {
    const { key, raw, storage } = await singleDraft('en', true);
    const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true,
      intercept: url => url === '/auth/me' ? response({ userId: otherOwner }) : undefined });
    expect(h.el('adminConfirmBody').textContent).toContain(copy.en.pagesRetainEvidence);
    if (change === 'new translation') h.editors[0]!.codemirror.replaceSelection('New ');
    if (change === 'account loss') { h.dispatch('focus'); await settle(); }
    if (change === 'changed bytes') storage.set(key, raw + ' ');
    await answer(h.dom, change === 'decline' ? 'cancel' : 'ok');
    expect(h.editors[0]!.value()).toBe(change === 'new translation' ? 'New de body' : 'de body');
    expect(h.editors[1]!.value()).toBe('en body');
    expect(h.reads()).toBe(1);
    expect(pageWrites(h.requests)).toEqual([]);
    expect(storage.get(key)).toBe(change === 'changed bytes' ? raw + ' ' : raw);
    expect(h.session.size).toBe(change === 'decline' ? 1 : 0);
  });

  it.each(['match', 'unmatched', '404', '503', '401'])('checks earlier evidence before allowing replacement: %s', async outcome => {
    const { key, raw, storage } = await singleDraft('de', true);
    const attempt = JSON.parse(raw).recovery.attempts[0];
    const probe = Promise.withResolvers<Reply>();
    let reads = 0;
    const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true, revisions: [revision],
      intercept: url => url === '/pages/contact' && ++reads === 2 ? probe.promise : undefined });
    await answer(h.dom, 'ok');
    expect(h.session.get(key + ':dismissed')).toBe(JSON.parse(raw).recordId);
    expect(h.editors[0]!.value()).toBe('Local de body');
    expect(h.editors[1]!.value()).toBe('en body');
    h.restore().click(); await settle();
    expect(h.requests.some(r => r.url.endsWith('/rev-1'))).toBe(false);
    if (outcome === 'match') probe.resolve(response({ ...h.page, de: attempt.sentPayload.de, ownerUserId: owner,
      lastSaveId: attempt.saveId, updatedAt: nextNavigation }));
    else if (outcome === 'unmatched') probe.resolve(undefined);
    else probe.resolve(response({}, Number(outcome)));
    await settle();
    if (outcome !== 'unmatched') {
      h.restore().click(); await settle();
      expect(h.requests.some(r => r.url.endsWith('/rev-1'))).toBe(false);
      if (outcome === 'match') {
        expect(h.dom.document.querySelector('.write-recovery')!.querySelector('details')!.hidden).toBe(false);
        h.el('saveBtn').click(); await settle();
      } else {
        if (outcome === '404') h.expectPageRetry(copy.en.writeUnknown);
        (outcome === '401' ? h.resume() : h.check()).click(); await settle();
        expect(h.reads()).toBe(3);
      }
    }
    if (outcome !== 'match') {
      h.restore().click(); await settle();
      expect(h.el('adminConfirmTitle').textContent).toBe(copy.en.revisionRestoreTitle);
      await answer(h.dom, 'cancel');
    }
    expect(h.beforeUnload().defaultPrevented).toBe(true);
    expect(JSON.parse([...storage.values()].at(-1)!).recovery).toMatchObject({
      editableLocales: ['de', 'en'], baseUpdatedAt: stamp, attempts: [attempt],
    });
    expect(storage.get(key)).toBe(raw);
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it('reopens both pending attempts and the new translation without accepting the earlier receipt as bilingual', async () => {
    const { key, raw, storage } = await singleDraft('de', true);
    const narrow = JSON.parse(raw).recovery.attempts[0];
    const put = Promise.withResolvers<Reply>();
    const wide = await editor('contact', 'draft', false, { storage, nativeConfirm: true,
      intercept: (_url, init) => init.method === 'PUT' ? put.promise : undefined });
    await answer(wide.dom, 'ok');
    wide.editors[1]!.codemirror.replaceSelection('Translated ');
    wide.el('saveBtn').click(); await settle();
    const sent = JSON.parse(String(pageWrites(wide.requests)[0]!.init.body));
    const [wideKey, wideRaw] = [...storage].at(-1)!;
    const { attempts } = JSON.parse(wideRaw).recovery;
    expect(attempts).toMatchObject([narrow, { saveId: sent.saveId, sentPayload: { de: sent.de, en: sent.en } }]);
    let reads = 0;
    const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true, revisions: [revision], intercept(url) {
      if (url === '/pages/contact' && ++reads === 3) return response({ ...wide.page, ownerUserId: owner,
        de: narrow.sentPayload.de, updatedAt: nextNavigation, lastSaveId: narrow.saveId });
    } });
    await answer(h.dom, 'ok');
    expect(h.editors[1]!.value()).toBe('Translated en body');
    h.restore().click(); await settle();
    expect(h.requests.some(r => r.url.endsWith('/rev-1'))).toBe(false);
    h.check().click(); await settle();
    const comparison = h.dom.document.querySelector('.write-recovery')!.querySelector('details')!;
    expect(comparison.hidden).toBe(false);
    expect(comparison.textContent).toContain('Translated en body');
    expect(h.beforeUnload().defaultPrevented).toBe(true);
    h.el('saveBtn').click(); await settle();
    expect(JSON.parse([...storage.values()].at(-1)!)).toMatchObject({
      recovery: { baseUpdatedAt: stamp, editableLocales: ['de', 'en'], attempts },
      payload: { de: { bodyMarkdown: 'Local de body' }, en: { bodyMarkdown: 'Translated en body' } },
    });
    expect(storage.get(key)).toBe(raw);
    expect(storage.get(wideKey)).toBe(wideRaw);
    expect(pageWrites(h.requests)).toEqual([]);
    put.resolve(response({}, 503)); await settle();
    expect(pageWrites(wide.requests)).toHaveLength(1);
  });

  it.each([stamp, null, undefined])('requires comparison at a different or unsafe original base: %s', async base => {
    const { key, raw, storage } = await singleDraft('en', true);
    const record = JSON.parse(raw);
    record.recovery.baseUpdatedAt = base;
    const source = JSON.stringify(record);
    storage.set(key, source);
    const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true });
    h.page.updatedAt = nextNavigation;
    await answer(h.dom, 'ok');
    expect(h.dom.document.querySelector('.write-recovery')!.querySelector('details')!.hidden).toBe(false);
    expect(h.editors[1]!.value()).toBe('Local en body');
    h.el('saveBtn').click(); await settle();
    expect(pageWrites(h.requests)).toEqual([]);
    const wider = JSON.parse([...storage.values()].at(-1)!);
    expect(wider.recovery.baseUpdatedAt).toBe(base === stamp ? stamp : undefined);
    expect(wider.recovery.attempts).toEqual(record.recovery.attempts);
    expect(storage.get(key)).toBe(source);
  });

  it.each([false, true])('requires a choice after mixing an older English read and newer German draft (pending: %s)', async pending => {
    const { key, raw, storage } = await singleDraft('de', pending);
    const held = Promise.withResolvers<Reply>();
    let reads = 0;
    const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true, intercept(url) {
      if (url !== '/pages/contact') return;
      if (++reads === 1) return held.promise;
      if (reads === 2) return response({}, 404);
    } });
    held.resolve(response({ ...h.page, ownerUserId: owner, lastSaveId: null, updatedAt: '2026-10-28T00:00:00.000Z' }));
    await settle();
    h.page.en.bodyMarkdown = 'Newer English';
    await answer(h.dom, 'ok');
    h.expectPageRetry(copy.en.writeUnknown);
    h.el('saveBtn').click(); await settle();
    h.hide();
    const wider = JSON.parse([...storage.values()].at(-1)!);
    expect(wider.payload.de.bodyMarkdown).toBe('Local de body');
    expect(wider.payload.en.bodyMarkdown).toBe('en body');
    expect(wider.recovery).not.toHaveProperty('baseUpdatedAt');
    expect(wider.recovery.attempts).toEqual(JSON.parse(raw).recovery.attempts);
    const interrupted = new Map(storage);
    h.check().click(); await settle();
    expect(h.reads()).toBe(3);
    expect(h.dom.document.querySelector('.write-recovery')!.querySelector('details')!.hidden).toBe(false);
    h.el('saveBtn').click(); await settle();
    expect(pageWrites(h.requests)).toEqual([]);
    expect(storage.get(key)).toBe(raw);

    const reopened = await editor('contact', 'draft', false, { storage: interrupted, nativeConfirm: true });
    reopened.page.en.bodyMarkdown = 'Newer English';
    await answer(reopened.dom, 'ok');
    const comparison = reopened.dom.document.querySelector('.write-recovery')!.querySelector('details')!;
    expect(comparison.hidden).toBe(false);
    expect(comparison.textContent).toContain('Newer English');
    expect(reopened.editors[0]!.value()).toBe('Local de body');
    reopened.el('saveBtn').click(); await settle();
    expect(pageWrites(reopened.requests)).toEqual([]);
    reopened.choice(copy.en.writeUseStored!).click(); await settle();
    expect(reopened.editors[1]!.value()).toBe('Newer English');
    expect(interrupted.get(key)).toBe(raw);
    expect(pageWrites(reopened.requests)).toEqual([]);
  });

  it.each([
    { resume: false, status: 404 }, { resume: false, status: 503 },
    { resume: true, status: 404 }, { resume: true, status: 503 },
  ])('keeps a comparison read-only after a failed recheck (resume: $resume, status: $status)', async ({ resume, status }) => {
    const { key, raw, storage } = await singleDraft('de', true);
    const record = JSON.parse(raw);
    record.recovery.baseUpdatedAt = nextNavigation;
    const original = JSON.stringify(record);
    storage.set(key, original);
    const held = Promise.withResolvers<Reply>();
    let reads = 0, auth = 0;
    const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true, intercept(url) {
      if (url === '/auth/me' && ++auth === 1) return response({}, 401);
      if (url === '/pages/contact' && ++reads === 3) return held.promise;
    } });
    await answer(h.dom, 'ok');
    const mine = h.choice(copy.en.writeRebase!), stored = h.choice(copy.en.writeUseStored!);
    expect(mine.disabled).toBe(false);
    expect(stored.disabled).toBe(false);
    if (resume) { h.dispatch('focus'); await settle(); }
    if (resume) expect(h.el('deSlug').readOnly).toBe(true);
    (resume ? h.resume() : h.check()).click(); await settle();
    expect(reads).toBe(3);
    expect(mine.disabled).toBe(true);
    expect(stored.disabled).toBe(true);
    held.resolve(response({}, status)); await settle();
    h.expectPageRetry(copy.en.writeUnknown);
    h.editors[1]!.codemirror.replaceSelection('Typing ');
    h.choice(copy.en.writeKeepEditing!).click(); await settle();
    expect(h.el('deSlug').readOnly).toBe(true);
    for (const choice of [stored, mine]) {
      expect(choice.disabled).toBe(true);
      choice.fire('click'); await settle();
    }
    h.el('saveBtn').click(); await settle();
    expect(h.editors[0]!.value()).toBe('Local de body');
    expect(h.editors[1]!.value()).toBe('Typing en body');
    expect(pageWrites(h.requests)).toEqual([]);
    h.page.en.bodyMarkdown = 'Current translation';
    h.page.updatedAt = languageUpdatedAt;
    h.check().click(); await settle();
    expect(reads).toBe(4);
    expect(mine.disabled).toBe(false);
    expect(stored.disabled).toBe(false);
    const comparison = h.dom.document.querySelector('.write-recovery')!.querySelector('details')!;
    expect(comparison.textContent).toContain('Current translation');
    (resume ? mine : stored).click(); await settle();
    expect(h.el('deSlug').readOnly).toBe(false);
    expect(h.editors[1]!.value()).toBe(resume ? 'Typing en body' : 'Current translation');
    expect(storage.get(key)).toBe(original);
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it('does not import a newer single-language PUT through an older held bilingual page read', async () => {
    const storage = new Map<string, string>();
    const held = Promise.withResolvers<Reply>(), put = Promise.withResolvers<Reply>();
    const older = await editor('contact', 'draft', false, { storage,
      intercept: url => url === '/pages/contact' ? held.promise : undefined });
    const scope = { ...germanOnly, updatedAt: revision.savedAt };
    const newer = await editor('contact', 'draft', false, { storage, intercept(url, init) {
      if (url === '/language') return response(scope);
      if (url === '/pages') return response(catalogue(scope));
      if (init.method === 'PUT') return put.promise;
    } });
    newer.editors[0]!.codemirror.replaceSelection('In flight ');
    newer.el('saveBtn').click(); await settle();
    const original = [...storage];
    expect(JSON.parse(original[0]![1]).recovery.attempts[0].sentPayload.languageUpdatedAt).toBe(scope.updatedAt);
    held.resolve(undefined); await settle();
    expect(older.questions).toEqual([]);
    expect(older.reads()).toBe(1);
    expect(older.editors[0]!.value()).toBe('de body');
    expect([...storage]).toEqual(original);
    expect(pageWrites(older.requests)).toEqual([]);
    put.resolve(undefined); await settle();
    expect(pageWrites(newer.requests)).toHaveLength(1);
  });

  it.each(['unscoped', 'preparation', 'mixed', 'wrong locale', 'unknown locale', 'older unversioned record',
    'wrong resource', 'invalid row', 'bad attempt', 'missing', 'equal', 'malformed', ...extendedYears])(
    'does not widen incompatible evidence: %s', async reason => {
      const { key, raw, storage } = await singleDraft('de', true);
      const record = JSON.parse(raw), state = record.recovery;
      const attempt = state.attempts[0], sent = attempt.sentPayload;
      if (reason === 'unscoped') delete state.editableLocales;
      if (reason === 'preparation') sent.prepareLocale = 'de';
      if (reason === 'mixed') state.attempts.push({ ...attempt, saveId: webcrypto.randomUUID(), sentPayload: { ...sent, en: record.payload.en } });
      if (reason === 'wrong locale') state.editableLocales = ['en'];
      if (reason === 'unknown locale') sent.fr = record.payload.de;
      if (reason === 'older unversioned record') delete state.version;
      if (reason === 'wrong resource') attempt.resource = 'about';
      if (reason === 'invalid row') record.payload.de.images = [];
      if (reason === 'bad attempt') sent.de.locale = 'en';
      if (reason === 'missing') delete sent.languageUpdatedAt;
      if (reason === 'equal') sent.languageUpdatedAt = languageUpdatedAt;
      if (reason === 'malformed') sent.languageUpdatedAt = '2026-10-29T00:01:00Z';
      if (extendedYears.includes(reason)) sent.languageUpdatedAt = reason;
      const original = JSON.stringify(record);
      storage.set(key, original);
      const h = await editor('contact', 'draft', false, { storage });
      expect(h.questions).toEqual([]);
      expect(h.reads()).toBe(1);
      expect(pageWrites(h.requests)).toEqual([]);
      expect(h.session.size).toBe(0);
      expect([...storage]).toEqual([[key, original]]);
    });
});

describe('page bootstrap and local recovery', () => {
  it.each(['suggested slug', 'trimmed title', 'image map'])('preserves a legacy hidden %s edit through DE-only Save and bilingual recovery', async difference => {
    const first = await editor();
    const stored = { ...first.page, ownerUserId: owner, lastSaveId: null, en: {
      ...first.page.en, slug: '', title: difference === 'trimmed title' ? ' en title ' : 'en title',
    } };
    // The legacy copy's only difference is in EN. The catalogue suggests
    // "contact" for this page, but that is not the stored slug.
    first.el('enSlug').value = difference === 'suggested slug' ? 'contact' : '';
    first.el('enSlug').fire('input'); first.flushStash();
    const storage = first.storage, [key, raw] = [...storage][0]!;
    const candidate = JSON.parse(raw);
    delete candidate.recovery.editableLocales;
    if (difference === 'image map') candidate.payload.en.images = { 'https://journal.test/lake': { width: 40, height: 30 } };
    storage.set(key, JSON.stringify(candidate));
    const [siblingKey, siblingRaw] = [...await localDraft()][0]!;
    storage.set(siblingKey, JSON.stringify({ ...JSON.parse(siblingRaw), savedAt: stamp }));
    const retained = [...storage];

    // A matching, older unscoped draft can still be used and cleaned. The
    // stored row includes publishedAt, which was never part of the draft.
    const [safeKey, safeRaw] = [...await localDraft()][0]!;
    const safe = JSON.parse(safeRaw);
    delete safe.recovery.editableLocales;
    safe.payload.en.slug = stored.en.slug;
    safe.payload.en.title = stored.en.title;
    storage.set(safeKey, JSON.stringify({ ...safe, savedAt: nextNavigation }));
    const de = await editor('contact', 'draft', false, { storage, singleLocale: true, nativeConfirm: true, intercept(url, init) {
      if (url !== '/pages/contact') return;
      if (!init.method) return response(stored);
      const sent = JSON.parse(String(init.body));
      return response({ ownerUserId: owner, saveId: sent.saveId, saved: { ...stored, de: sent.de, updatedAt: nextNavigation }, build: null });
    } });
    await answer(de.dom, 'ok');
    expect(de.el('deTitle').value).toBe('Local heading');
    expect(de.editors[0]!.value()).toBe('Local de body');
    de.el('saveBtn').click(); await settle();
    expect(pageWrites(de.requests)).toHaveLength(1);
    const sent = JSON.parse(String(pageWrites(de.requests)[0]!.init.body));
    expect(sent.en).toBeUndefined();
    expect(de.session.size).toBe(0);
    expect([...storage]).toEqual(retained);

    const current = { ...stored, de: sent.de, updatedAt: nextNavigation, lastSaveId: sent.saveId };
    const back = await editor('contact', 'draft', false, { storage, nativeConfirm: true,
      intercept: url => url === '/pages/contact' ? response(current) : undefined });
    expect(back.el('deTitle').value).toBe('Local heading');
    await answer(back.dom, 'ok');
    expect(back.el('deTitle').value).toBe('de title');
    expect(back.el('enSlug').value).toBe(candidate.payload.en.slug);
    expect(back.el('enTitle').value).toBe(candidate.payload.en.title);
    expect(back.dom.document.querySelector('.write-recovery')!.textContent).toContain(copy.en.writeChanged);
    expect(JSON.parse([...storage.values()].at(-1)!).payload.en).toEqual(candidate.payload.en);
    for (const [k, bytes] of retained) expect(storage.get(k)).toBe(bytes);
    expect(pageWrites(back.requests)).toEqual([]);
  });

  it.each(['deleted', 'created'])('uses the restarted page for history and suggested slugs after it was %s elsewhere', async change => {
    const storage = await localDraft(), before = [...storage];
    const absent = absentContact();
    const present = { ...absent, updatedAt: stamp, status: 'published',
      de: { ...absent.de, title: 'Published', slug: 'public-contact', publishedAt: stamp } };
    let exists = change === 'deleted', auth = 0;
    const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true, revisions: [revision], intercept(url) {
      if (url === '/auth/me' && ++auth === 1) return response({}, 401);
      if (url === '/pages/contact') return response(exists ? present : absent);
    } });
    expect(h.el('revisionsCard').hidden).toBe(!exists);
    expect(h.el('enSlug').value).toBe(exists ? '' : 'contact');
    h.dispatch('focus'); await settle(); await answer(h.dom, 'ok');
    exists = !exists;
    h.resume().click(); await settle();
    expect(h.el('adminConfirm').open).toBe(true);
    expect(h.el('deSlug').value).toBe(exists ? 'public-contact' : 'kontakt');
    expect(h.el('deSlug').readOnly).toBe(exists);
    expect(h.el('enSlug').value).toBe(exists ? '' : 'contact');
    expect(h.el('revisionsCard').hidden).toBe(!exists);
    expect(h.el('revisionsList').textContent.includes(revision.title)).toBe(exists);
    expect(h.requests.filter(r => r.url.endsWith('/revisions'))).toHaveLength(1);
    expect([...storage]).toEqual(before);
    await answer(h.dom, exists ? 'ok' : 'cancel');
    expect(h.el('deSlug').value).toBe(exists ? 'public-contact' : 'kontakt');
    if (exists) expect(h.el('deTitle').value).toBe('Local heading');
    for (const [key, raw] of before) expect(storage.get(key)).toBe(raw);
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it('still suggests both normal slugs for an uncreated page', async () => {
    const h = await editor('contact', 'draft', false, { intercept: url => url === '/pages/contact'
      ? response(absentContact())
      : undefined });
    expect(h.el('deSlug').value).toBe('kontakt');
    expect(h.el('enSlug').value).toBe('contact');
    expect(h.requests.some(r => r.url.endsWith('/revisions'))).toBe(false);
    expect(h.beforeUnload().defaultPrevented).toBe(false);
    expect(h.storage.size).toBe(0);
  });

  it.each(['keep editing', 'owner pause', 'load stored', 'rebase'])('does not mask a sibling with a pristine comparison on %s', async action => {
    let auth = 0;
    const h = await editor('contact', 'draft', false, {
      intercept: url => url === '/auth/me' && ++auth % 2 === 1 ? response({}, 401) : undefined,
    });
    h.dispatch('focus'); await settle();
    const sibling = await localDraft();
    for (const [key, raw] of sibling) h.storage.set(key, raw);
    h.page.updatedAt = nextNavigation;
    h.page.de.title = 'Another tab saved';
    h.resume().click(); await settle();
    expect(h.dom.document.querySelector('.write-recovery')!.textContent).toContain(copy.en.writeChanged);
    expect([...h.storage]).toEqual([...sibling]);
    if (action === 'keep editing') h.choice(copy.en.writeKeepEditing!).click();
    if (action === 'owner pause') { h.dispatch('focus'); await settle(); h.resume().click(); }
    if (action === 'load stored') h.choice(copy.en.writeUseStored!).click();
    if (action === 'rebase') expect(h.choice(copy.en.writeRebase!).disabled).toBe(true);
    await settle();
    h.flushStash(); h.hide();
    expect(h.el('deTitle').value).toBe(action === 'load stored' ? 'Another tab saved' : 'de title');
    expect(h.beforeUnload().defaultPrevented).toBe(false);
    expect([...h.storage]).toEqual([...sibling]);
    const reopened = await editor('contact', 'draft', false, { storage: h.storage, nativeConfirm: true });
    await answer(reopened.dom, 'ok');
    expect(reopened.el('deTitle').value).toBe('Local heading');
    if (action === 'rebase') {
      h.editors[0]!.codemirror.replaceSelection('My edit ');
      expect(h.choice(copy.en.writeRebase!).disabled).toBe(false);
      h.choice(copy.en.writeRebase!).click(); await settle();
      expect(h.beforeUnload().defaultPrevented).toBe(true);
      const edits = [...h.storage].filter(([key]) => !sibling.has(key)).map(([, raw]) => JSON.parse(raw));
      expect(edits.map(record => record.payload.de.bodyMarkdown)).toEqual(['My edit de body', 'My edit de body']);
      expect(edits.map(record => record.recovery.baseUpdatedAt)).toEqual([stamp, nextNavigation]);
    }
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it('retains the exact interrupted EN draft and sibling through DE-only Save, then compares on explicit bilingual restore', async () => {
    const sibling = await localDraft();
    const [siblingKey, siblingRaw] = [...sibling][0]!;
    const older = JSON.stringify({ ...JSON.parse(siblingRaw), savedAt: stamp });
    let auth = 0, reads = 0;
    const first = await editor('contact', 'draft', false, { intercept(url) {
      if (url === '/auth/me' && ++auth === 1) return response({}, 401);
      if (url === '/language' && ++reads === 2) return response(germanOnly);
    } });
    first.storage.set(siblingKey, older);
    first.editors[1]!.codemirror.replaceSelection('Private EN ');
    first.dispatch('focus'); await settle();
    const storage = first.storage, original = [...storage];
    expect(original).toHaveLength(2);
    expect(JSON.parse(original[1]![1]).recovery.editableLocales).toEqual(['de', 'en']);
    first.resume().click(); await settle();
    first.el('saveBtn').click(); await settle();
    expect(first.editors[1]!.value()).toBe('Private EN en body');
    expect(first.dom.document.querySelector('.write-recovery')!.textContent).toContain(copy.en.pagesScopeChanged);
    expect(pageWrites(first.requests)).toEqual([]);
    expect([...storage]).toEqual(original);

    const de = await editor('contact', 'draft', false, { storage, singleLocale: true });
    expect(de.questions).toEqual([]);
    expect(de.reads()).toBe(1);
    de.el('deTitle').value = 'New stored German'; de.el('deTitle').fire('input');
    de.flushStash();
    expect(JSON.parse([...storage.values()].at(-1)!).recovery.editableLocales).toEqual(['de']);
    de.el('saveBtn').click(); await settle();
    expect(pageWrites(de.requests)).toHaveLength(1);
    const sent = JSON.parse(String(pageWrites(de.requests)[0]!.init.body));
    expect(Object.keys(sent).sort()).toEqual(['de', 'expectedOwnerId', 'languageUpdatedAt', 'saveId', 'updatedAt']);
    expect(sent.languageUpdatedAt).toBe(languageUpdatedAt);
    expect(sent.de.title).toBe('New stored German');
    expect(de.beforeUnload().defaultPrevented).toBe(false);
    expect(de.session.size).toBe(0);
    expect([...storage]).toEqual(original);

    const saved = { ...de.page, de: sent.de, updatedAt: nextNavigation, lastSaveId: sent.saveId, ownerUserId: owner };
    const back = await editor('contact', 'draft', false, { storage, nativeConfirm: true,
      intercept: (url, init) => url === '/pages/contact' && !init.method ? response(saved) : undefined });
    expect(back.el('deTitle').value).toBe('New stored German');
    expect(back.editors[1]!.value()).toBe('en body');
    expect([...storage]).toEqual(original);
    await answer(back.dom, 'ok');
    expect(back.editors[1]!.value()).toBe('Private EN en body');
    expect(back.reads()).toBe(2);
    const comparison = back.dom.document.querySelector('.write-recovery')!.querySelector('details')!;
    expect(comparison.hidden).toBe(false);
    expect(comparison.textContent).toContain('New stored German');
    back.el('saveBtn').click(); await settle();
    expect(pageWrites(back.requests)).toEqual([]);
    expect(back.beforeUnload().defaultPrevented).toBe(true);
    for (const [key, raw] of original) expect(storage.get(key)).toBe(raw);
  });

  it.each(['hidden edit', 'hidden attempt', 'malformed scopes'])('skips newer incompatible %s before offering a matching legacy copy', async conflict => {
    const safe = await localDraft();
    const [key, raw] = [...safe][0]!;
    const legacy = JSON.parse(raw);
    delete legacy.recovery.editableLocales;
    safe.set(key, JSON.stringify({ ...legacy, savedAt: stamp }));
    const ineligible = new Map<string, string>();
    const scopes = conflict === 'malformed scopes' ? [null, 'de', {}, [], ['de', 'de'], [['de']], ['fr']] : [undefined];
    for (const scope of scopes) {
      const other = await editor();
      other.el('deTitle').value = 'Ineligible'; other.el('deTitle').fire('input');
      if (conflict === 'hidden edit') other.editors[1]!.codemirror.replaceSelection('Unsent ');
      if (conflict === 'hidden attempt') {
        other.editors[1]!.codemirror.replaceSelection('Attempted ');
        other.fail(500, {}); other.el('saveBtn').click(); await settle();
        other.editors[1]!.codemirror.undo();
      }
      other.flushStash();
      const [otherKey, otherRaw] = [...other.storage][0]!;
      const record = JSON.parse(otherRaw);
      record.recovery.editableLocales = scope;
      ineligible.set(otherKey, JSON.stringify(record));
    }
    for (const [otherKey, otherRaw] of ineligible) safe.set(otherKey, otherRaw);
    const de = await editor('contact', 'draft', false, { storage: safe, singleLocale: true, nativeConfirm: true });
    await answer(de.dom, 'ok');
    expect(de.el('deTitle').value).toBe('Local heading');
    expect(de.editors[1]!.value()).toBe('en body');
    expect(pageWrites(de.requests)).toEqual([]);
    de.el('saveBtn').click(); await settle();
    expect(pageWrites(de.requests)).toHaveLength(1);
    expect([...safe]).toEqual([...ineligible]);
    expect(de.session.size).toBe(0);
  });

  it('only retires the approved original after save, preserving independent work from a different tab', async () => {
    const storage = await localDraft();
    const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true });
    const other = await localDraft();
    for (const [key, raw] of other) storage.set(key, raw);
    await answer(h.dom, 'ok');
    h.el('deTitle').value = 'My edit'; h.el('deTitle').fire('input');
    h.el('saveBtn').click(); await settle();
    expect(pageWrites(h.requests)).toHaveLength(1);
    expect([...storage]).toEqual([...other]);
  });

  it('never stashes the nonempty server page while waiting or declining; a fresh tab restores, edits and saves the real copy', async () => {
    const storage = await localDraft();
    const original = [...storage];
    const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true });
    expect(h.el('adminConfirm').open).toBe(true);
    expect(h.editors[0]!.value()).toBe('de body');
    h.flushStash(); h.hide();
    expect(h.beforeUnload().defaultPrevented).toBe(false);
    expect([...storage]).toEqual(original);
    await answer(h.dom, 'Escape');
    h.flushStash(); h.hide();
    expect([...storage]).toEqual(original);
    const same = await editor('contact', 'draft', false, { storage, session: h.session });
    expect(same.questions).toEqual([]);
    expect(same.el('deTitle').value).toBe('de title');
    const reopened = await editor('contact', 'draft', false, { storage });
    expect(reopened.el('deTitle').value).toBe('Local heading');
    expect(reopened.editors[0]!.value()).toBe('Local de body');
    expect(reopened.requests.filter(({ url }) => url === '/pages/contact')).toHaveLength(2);
    expect(pageWrites(reopened.requests)).toEqual([]);
    reopened.editors[1]!.codemirror.replaceSelection('More ');
    reopened.el('saveBtn').click(); await settle();
    const writes = pageWrites(reopened.requests);
    expect(writes).toHaveLength(1);
    expect(JSON.parse(String(writes[0]!.init.body))).toMatchObject({ updatedAt: stamp, expectedOwnerId: owner,
      de: { title: 'Local heading', bodyMarkdown: 'Local de body' }, en: { bodyMarkdown: 'More en body' } });
    expect(reopened.beforeUnload().defaultPrevented).toBe(false);
    expect(storage.size).toBe(0);
  });

  it('does not install a delayed server body over input or allow an unbased save', async () => {
    const gate = Promise.withResolvers<Reply>();
    const h = await editor('contact', 'draft', false, { intercept: url => url === '/pages/contact' ? gate.promise : undefined });
    expect(h.el('deTitle').closest('[inert]')).not.toBeNull();
    h.el('deTitle').value = 'Before load'; h.el('deTitle').fire('input');
    h.editors[0]!.codemirror.replaceSelection('Before load body');
    gate.resolve(undefined); await settle();
    expect(h.el('deTitle').value).toBe('Before load');
    expect(h.editors[0]!.value()).toBe('Before load body');
    expect(h.el('actionStatus').textContent).toBe(copy.en.pagesChanged);
    h.el('saveBtn').click(); await settle();
    expect(pageWrites(h.requests)).toEqual([]);
    expect(h.beforeUnload().defaultPrevented).toBe(true);
  });

  it.each(['ok', 'cancel'] as const)('does not apply a stale %s over real typing or dismiss the original record', async choice => {
    const storage = await localDraft();
    const [key, raw] = [...storage][0]!;
    const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true });
    h.el('enTitle').value = 'Other work'; h.el('enTitle').fire('input');
    await answer(h.dom, choice);
    expect(h.el('enTitle').value).toBe('Other work');
    expect(h.el('deTitle').value).toBe('de title');
    expect(h.el('actionError').textContent).toBe(copy.en.pagesChanged);
    expect(h.session.size).toBe(0);
    h.flushStash();
    expect(storage.get(key)).toBe(raw);
    expect([...storage.values()].map(value => JSON.parse(value).payload.en.title)).toContain('Other work');
    expect(h.beforeUnload().defaultPrevented).toBe(true);
  });

  it.each(['ok', 'cancel'] as const)('rejects %s when another tab replaces the offered bytes at the same key', async choice => {
    const storage = await localDraft();
    const [key, raw] = [...storage][0]!;
    const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true });
    const changed = JSON.parse(raw); changed.payload.de.title = 'Other tab';
    storage.set(key, JSON.stringify(changed));
    await answer(h.dom, choice);
    expect(h.el('actionError').textContent).toBe(copy.en.pagesChanged);
    expect(h.el('deTitle').value).toBe('de title');
    expect(h.session.size).toBe(0);
    expect(h.beforeUnload().defaultPrevented).toBe(false);
    const again = await editor('contact', 'draft', false, { storage, session: h.session });
    expect(again.el('deTitle').value).toBe('Other tab');
  });

  it.each(['bootstrap', 'prompt'])('pauses on owner loss during %s without a blank or pristine stash', async phase => {
    const storage = await localDraft();
    const original = [...storage];
    const gate = Promise.withResolvers<Reply>();
    const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true, intercept(url) {
      if (url === '/auth/me') return phase === 'bootstrap' ? response({}, 401) : response({ userId: '22222222-2222-4222-8222-222222222222' });
      if (phase === 'bootstrap' && url === '/pages/contact') return gate.promise;
    } });
    h.dispatch('focus'); await settle();
    expect(h.dom.document.querySelector('.write-recovery')!.textContent).toContain(copy.en.writeOwnerChanged);
    if (phase === 'prompt') await answer(h.dom, 'ok');
    else { gate.resolve(undefined); await settle(); }
    h.flushStash(); h.hide();
    expect(h.el('deTitle').value).not.toBe('Local heading');
    expect([...storage]).toEqual(original);
    expect(h.session.size).toBe(0);
    const again = await editor('contact', 'draft', false, { storage, session: h.session });
    expect(again.el('deTitle').value).toBe('Local heading');
  });

  it.each(['direct', 'paused'])('retains newer EN edits on page_scope_changed without replay (%s)', async phase => {
    const held = Promise.withResolvers<Reply>();
    let auth = 0, scope = bilingual;
    const h = await editor('contact', 'draft', false, { intercept(url, init) {
      if (url === '/language') return response(scope);
      if (url === '/pages') return response(catalogue(scope));
      if (url === '/auth/me' && ++auth === 1) return response({}, 401);
      if (init.method === 'PUT') return held.promise;
    } });
    scope = germanOnly;
    h.editors[1]!.codemirror.replaceSelection('Private EN ');
    h.el('saveBtn').click(); await settle();
    const sent = JSON.parse(String(pageWrites(h.requests)[0]!.init.body));
    expect(sent).toMatchObject({ languageUpdatedAt, en: { bodyMarkdown: 'Private EN en body' } });
    h.editors[1]!.codemirror.replaceSelection('Later ');
    if (phase === 'paused') { h.dispatch('focus'); await settle(); }
    held.resolve(response({ code: 'page_scope_changed', error: 'Server text' }, 409)); await settle();
    expect(h.el('actionError').hidden).toBe(false);
    expect(h.el('actionError').textContent).toBe(copy.en.pagesScopeChanged);
    expect(h.el('actionStatus').textContent).toBe('');
    expect(h.reads()).toBe(1);
    if (phase === 'paused') {
      expect(h.resume().hidden).toBe(false);
      scope = { ...bilingual, updatedAt: revision.savedAt };
      h.resume().click(); await settle();
      expect(h.resume().hidden).toBe(true);
      expect(h.reads()).toBe(2);
    }
    expect(h.editors[1]!.value()).toContain('Later ');
    expect(JSON.parse([...h.storage.values()][0]!)).toMatchObject({
      payload: { en: { bodyMarkdown: h.editors[1]!.value() } }, recovery: { baseUpdatedAt: stamp, attempts: [] },
    });
    expect(h.beforeUnload().defaultPrevented).toBe(true);
    expect(pageWrites(h.requests)).toHaveLength(1);
  });

  it.each(['direct', 'probe', 'direct with typing', 'probe with typing'])('accepts a normalized gallery by versioned receipt (%s)', async mode => {
    const held = Promise.withResolvers<Reply>();
    const src = 'https://journal.test/beach';
    const source = '```gallery\n' + src + ' | 30x40 | alt="Beach"\n```';
    const normalized = '```gallery\n' + src + '\n```';
    let sent = false;
    const h = await editor('contact', 'draft', false, { intercept(url, init) {
      if (url !== '/pages/contact') return;
      if (init.method === 'PUT') {
        sent = true;
        if (mode.startsWith('probe')) return response({}, 500);
      }
      if (sent) return held.promise;
    } });
    h.editors[1]!.value(source); h.el('saveBtn').click(); await settle();
    const payload = JSON.parse(String(pageWrites(h.requests)[0]!.init.body));
    expect(payload).toMatchObject({ languageUpdatedAt, en: { bodyMarkdown: source, images: {} } });
    expect(JSON.parse([...h.storage.values()][0]!).recovery.attempts[0].sentPayload.languageUpdatedAt).toBe(languageUpdatedAt);
    const saved = { ...h.page, updatedAt: nextNavigation, en: { ...h.page.en, bodyMarkdown: normalized,
      images: { [src]: { width: 30, height: 40, alt: 'Beach' } } } };
    if (mode.endsWith('typing')) h.editors[0]!.codemirror.replaceSelection('Newer ');
    held.resolve(response(mode.startsWith('probe')
      ? { ...saved, ownerUserId: owner, lastSaveId: payload.saveId }
      : { saved, ownerUserId: owner, saveId: payload.saveId, build: null }));
    await settle();
    expect(h.dom.document.querySelector('.write-recovery')!.querySelector('details')!.hidden).toBe(true);
    expect(h.beforeUnload().defaultPrevented).toBe(mode.endsWith('typing'));
    if (mode.endsWith('typing')) {
      expect(JSON.parse([...h.storage.values()][0]!)).toMatchObject({
        payload: { de: { bodyMarkdown: 'Newer de body' } }, recovery: { baseUpdatedAt: nextNavigation, attempts: [] },
      });
    } else expect(h.storage.size).toBe(0);
    expect(h.reads()).toBe(mode.startsWith('probe') ? 2 : 1);
    expect(pageWrites(h.requests)).toHaveLength(1);
  });

  it('retains a legacy misacknowledged EN edit and its original evidence after 401 and re-enabling EN', async () => {
    const first = await editor();
    first.editors[1]!.codemirror.replaceSelection('Unsubmitted ');
    first.fail(500, {}); first.el('saveBtn').click(); await settle();
    const [key, raw] = [...first.storage][0]!;
    const legacy = JSON.parse(raw);
    const attempt = legacy.recovery.attempts[0];
    delete attempt.sentPayload.languageUpdatedAt;
    // Neither recovery metadata nor a fresh setup proves the old PUT had the scope check.
    legacy.recovery.languageUpdatedAt = languageUpdatedAt;
    const original = JSON.stringify(legacy);
    first.storage.set(key, original);
    const held = Promise.withResolvers<Reply>();
    let auth = 0, reads = 0, scope = bilingual;
    const receipt = { ...first.page, de: attempt.sentPayload.de, updatedAt: nextNavigation, lastSaveId: attempt.saveId, ownerUserId: owner };
    const h = await editor('contact', 'draft', false, { storage: first.storage, intercept(url) {
      if (url === '/language') return response(scope);
      if (url === '/pages') return response(catalogue(scope));
      if (url === '/auth/me' && ++auth === 1) return response({}, 401);
      if (url === '/pages/contact' && ++reads > 1) return reads === 2 ? held.promise : response(receipt);
    } });
    expect(h.editors[1]!.value()).toBe('Unsubmitted en body');
    scope = germanOnly;
    h.dispatch('focus'); await settle();
    held.resolve(response(receipt)); await settle();
    scope = { ...bilingual, updatedAt: revision.savedAt };
    h.resume().click(); await settle();
    expect(h.reads()).toBe(3);
    const comparison = h.dom.document.querySelector('.write-recovery')!.querySelector('details')!;
    expect(comparison.hidden).toBe(false);
    expect(comparison.textContent).toContain('Unsubmitted en body');
    expect(comparison.textContent).toContain(attempt.saveId);
    h.el('saveBtn').click(); await settle();
    expect(pageWrites(h.requests)).toEqual([]);
    expect(h.beforeUnload().defaultPrevented).toBe(true);
    expect(h.storage.get(key)).toBe(original);
    expect(h.editors[1]!.value()).toBe('Unsubmitted en body');
  });

  it('reconciles a restored attempt by receipt without replaying it or cleaning later typing', async () => {
    const first = await editor();
    first.editors[0]!.codemirror.replaceSelection('Pending ');
    first.fail(500, {}); first.el('saveBtn').click(); await settle();
    const sent = JSON.parse(String(pageWrites(first.requests)[0]!.init.body));
    const gate = Promise.withResolvers<Reply>();
    let reads = 0;
    const h = await editor('contact', 'draft', false, { storage: first.storage, intercept(url) {
      if (url === '/pages/contact' && ++reads === 2) return gate.promise;
    } });
    expect(h.editors[0]!.value()).toBe('Pending de body');
    h.editors[1]!.codemirror.replaceSelection('After receipt ');
    gate.resolve(response({ ...h.page, ...sent, ownerUserId: owner, lastSaveId: sent.saveId, updatedAt: nextNavigation }));
    await settle();
    expect(pageWrites(h.requests)).toEqual([]);
    expect(h.beforeUnload().defaultPrevented).toBe(true);
    expect([...h.storage.values()].map(raw => JSON.parse(raw))).toContainEqual(expect.objectContaining({
      payload: expect.objectContaining({ en: expect.objectContaining({ bodyMarkdown: 'After receipt en body' }) }),
      recovery: expect.objectContaining({ baseUpdatedAt: nextNavigation, attempts: [] }),
    }));
  });
});

describe('page revision consent', () => {
  it.each(['headers', 'body'])('releases a stalled revision %s without losing edits or timing out consent', async phase => {
    const other = { ...revision, id: 'rev-2', title: 'Alternative' };
    const details: string[] = [];
    const h = await editor('contact', 'draft', false, { nativeConfirm: true, revisions: [revision, other], intercept(url, init) {
      if (!url.includes('/revisions/')) return;
      details.push(url);
      if (details.length === 1) return stalledRead(phase, init.signal);
    } });
    h.editors[0]!.codemirror.replaceSelection('Keep ');
    h.flushStash();
    const original = [...h.storage];
    h.restore().click(); await settle();
    h.restore(1).click(); await settle();
    h.flushStash(); await settle();
    expect(details).toEqual(['/pages/contact/revisions/rev-1']);
    expect(h.el('actionError').textContent).toBe(copy.en.pagesRevisionRetry);
    expect(h.editors[0]!.value()).toBe('Keep de body');
    expect([...h.storage]).toEqual(original);
    const index = phase === 'headers' ? 0 : 1;
    h.restore(index).click(); await settle();
    expect(h.el('adminConfirmBody').textContent).toContain(index ? other.title : revision.title);
    h.flushStash(); await settle();
    await answer(h.dom, 'ok');
    expect(h.el('deTitle').value).toBe(index ? other.title : revision.title);
    expect(h.beforeUnload().defaultPrevented).toBe(true);
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it.each([401, 403])('allows revision comparison after a live PUT was definitely refused (%i), without another save', async status => {
    const held = Promise.withResolvers<Reply>();
    const h = await editor('contact', 'published', false, { nativeConfirm: true, revisions: [revision],
      intercept: (_url, init) => init.method === 'PUT' ? held.promise : undefined });
    const [key, raw] = [...await localDraft()][0]!;
    const sibling = JSON.stringify({ ...JSON.parse(raw), savedAt: stamp });
    h.storage.set(key, sibling);
    // Exercise both a clean dispatch with later typing and an already dirty one.
    if (status === 403) { h.el('deTitle').value = 'My live edit'; h.el('deTitle').fire('input'); }
    h.el('saveBtn').click(); await settle(); await answer(h.dom, 'ok');
    if (status === 401) { h.el('deTitle').value = 'My live edit'; h.el('deTitle').fire('input'); }
    h.editors[1]!.codemirror.replaceSelection('Newer ');
    held.resolve(response({ code: 'owner_changed' }, status)); await settle();
    expect(h.context.location).toMatchObject({ href: status === 401 ? '/login?next=' + encodeURIComponent('/admin/about.html?key=contact') : '' });
    expect(h.resume().hidden).toBe(false);
    expect(h.reads()).toBe(1);
    expect(pageWrites(h.requests)).toHaveLength(1);
    expect(h.storage.size).toBe(2);
    expect(JSON.parse([...h.storage.values()].at(-1)!)).toMatchObject({
      ownerUserId: owner, payload: { de: { title: 'My live edit' }, en: { bodyMarkdown: 'Newer en body' } },
      recovery: { expectedOwnerId: owner, baseUpdatedAt: stamp, attempts: [] },
    });
    let current = h;
    if (status === 401) {
      current = await editor('contact', 'published', false, { storage: h.storage, nativeConfirm: true, revisions: [revision] });
      await answer(current.dom, 'ok');
    } else { h.resume().click(); await settle(); }
    expect(current.reads()).toBe(2);
    expect(current.beforeUnload().defaultPrevented).toBe(true);
    current.restore().click(); await settle();
    expect(current.el('adminConfirmTitle').textContent).toBe(copy.en.revisionRestoreTitle);
    await answer(current.dom, 'cancel');
    expect(current.el('deTitle').value).toBe('My live edit');
    expect(current.editors[1]!.value()).toBe('Newer en body');
    current.restore().click(); await settle(); await answer(current.dom, 'ok');
    expect(current.editors[1]!.value()).toBe('Earlier English body');
    expect(current.el('deSlug').value).toBe('de-contact');
    expect(h.storage.get(key)).toBe(sibling);
    expect(pageWrites(current.requests)).toHaveLength(status === 401 ? 0 : 1);
  });

  it.each([401, 503, 200])('forwards only auth loss from obsolete warning navigation during revision consent (%i)', async status => {
    const source = '```gallery\nhttps://journal.test/sea | 40x30 | capton="Sea"\n```';
    const inspected = 'New paragraph\n' + source;
    const held = Promise.withResolvers<Reply>();
    const h = await editor('contact', 'draft', false, { nativeConfirm: true, revisions: [revision], intercept(url, init) {
      if (url === '/gallery/analyze' && JSON.parse(String(init.body)).bodyMarkdown === inspected) return held.promise;
      if (init.method === 'PUT') {
        const sent = JSON.parse(String(init.body));
        return response({ ownerUserId: owner, saveId: sent.saveId, saved: {
          key: 'contact', status: 'draft', updatedAt: nextNavigation, de: sent.de, en: sent.en,
        }, galleryWarnings: [{ locale: 'en', code: 'invalid_gallery_metadata', line: 2, column: 36, field: 'unknown', reason: 'unknown_field' }] });
      }
    } });
    const en = h.editors[1]!;
    en.value(source);
    h.el('saveBtn').click(); await settle();
    const warnings = h.el('galleryMetadataWarnings'), saved = warnings.textContent;
    en.codemirror.replaceSelection('New paragraph\n');
    warnings.querySelector('button')!.click(); await settle();
    expect(h.requests.filter(r => r.url === '/gallery/analyze' && JSON.parse(String(r.init.body)).bodyMarkdown === inspected)).toHaveLength(1);
    // Make the analysis obsolete *before* opening the question. Its consent
    // generation is still current when the held response arrives.
    en.codemirror.replaceSelection('Unsaved ');
    const current = en.value(), undo = [...en.undo];
    h.restore().click(); await settle();
    expect(h.el('adminConfirmTitle').textContent).toBe(copy.en.revisionRestoreTitle);
    held.resolve(response({ bodyMarkdown: inspected, blocks: [] }, status)); await settle();
    expect(h.resume().hidden).toBe(status !== 401);
    expect(h.context.location).toMatchObject({ href: status === 401 ? '/login?next=' + encodeURIComponent('/admin/about.html?key=contact') : '' });
    expect(warnings.textContent).toBe(saved);
    expect(en.selection).toBeNull();
    expect(h.el('tabbtn-de').getAttribute('aria-selected')).toBe('true');
    expect(h.dom.document.activeElement).toBe(h.el('adminConfirmCancel'));
    await answer(h.dom, 'ok');
    if (status === 401) {
      expect(h.el('actionError').textContent).toBe(copy.en.pagesChanged);
      expect(en.value()).toBe(current);
      expect(en.undo).toEqual(undo);
      expect(h.editors[0]!.value()).toBe('de body');
      expect(JSON.parse([...h.storage.values()][0]!)).toMatchObject({
        ownerUserId: owner, payload: { en: { bodyMarkdown: current } }, recovery: { baseUpdatedAt: nextNavigation, attempts: [] },
      });
    } else expect(en.value()).toBe('Earlier English body');
    expect(pageWrites(h.requests)).toHaveLength(1);
  });

  it.each(['deTitle', 'deSlug'])('accepts a focused %s edit made during the read, not a later real change', async field => {
    const held = Promise.withResolvers<Reply>();
    const h = await editor('contact', 'draft', false, { nativeConfirm: true, revisions: [revision],
      intercept: url => url.endsWith('/rev-1') ? held.promise : undefined });
    h.restore().click(); await settle();
    const input = h.el(field);
    input.focus(); input.value = 'current-edit'; input.fire('input');
    expect(h.dom.document.activeElement).toBe(input);
    held.resolve(undefined); await settle();
    expect(h.dom.document.activeElement).toBe(h.el('adminConfirmCancel'));
    input.fire('change'); // Browsers dispatch the pending change as showModal takes focus.
    await answer(h.dom, 'ok');
    expect(input.value).toBe(field === 'deTitle' ? revision.title : 'old-contact');
    expect(h.el('actionError').hidden).toBe(true);
    h.restore().click(); await settle();
    input.value = 'real-edit'; input.fire('input');
    await answer(h.dom, 'ok');
    expect(h.el('actionError').textContent).toBe(copy.en.pagesChanged);
    expect(input.value).toBe('real-edit');
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it.each(['deTitle', 'deBodyImgFile'])('still fences change-only events from %s during consent', async field => {
    const h = await editor('contact', 'draft', false, { nativeConfirm: true, revisions: [revision] });
    h.el('deTitle').value = 'In progress'; h.el('deTitle').fire('input');
    h.restore().click(); await settle();
    if (field === 'deTitle') h.el(field).value = 'New heading';
    h.el(field).fire('change');
    await answer(h.dom, 'ok');
    expect(h.el('actionError').textContent).toBe(copy.en.pagesChanged);
    expect(h.editors[0]!.value()).toBe('de body');
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it('loads a clean revision without a question and keeps the page save base, not the revision date', async () => {
    const h = await editor('contact', 'draft', false, { revisions: [revision] });
    h.restore().click(); await settle();
    expect(h.questions).toEqual([]);
    expect(h.el('deSlug').value).toBe('old-contact');
    expect(h.editors[1]!.value()).toBe('Earlier English body');
    expect(pageWrites(h.requests)).toEqual([]);
    expect(h.beforeUnload().defaultPrevented).toBe(true);
    h.el('saveBtn').click(); await settle();
    expect(JSON.parse(String(pageWrites(h.requests)[0]!.init.body))).toMatchObject({ updatedAt: stamp,
      de: { images: { 'https://journal.test/old': { width: 40, height: 30 } } } });
  });

  it('serializes requests, asks after a held read, and preserves both documents, images, history and recovery on Escape', async () => {
    const gate = Promise.withResolvers<Reply>();
    const h = await editor('contact', 'draft', false, { nativeConfirm: true,
      revisions: [revision, { ...revision, id: 'rev-2' }], intercept: url => url.endsWith('/rev-1') ? gate.promise : undefined });
    h.restore().click(); h.restore(1).click(); await settle();
    expect(h.requests.filter(({ url }) => url.includes('/revisions/'))).toHaveLength(1);
    expect(h.dom.document.getElementById('adminConfirm')).toBeNull();
    h.el('deTitle').value = 'Current title'; h.el('deTitle').fire('input');
    h.el('enSlug').value = 'current-slug'; h.el('enSlug').fire('input');
    const cm = h.editors[0]!.codemirror;
    cm.replaceSelection('Current '); h.flushStash();
    const original = [...h.storage];
    h.restore().focus();
    gate.resolve(undefined); await settle();
    expect(h.el('adminConfirmBody').textContent).toContain('Earlier German heading');
    expect(h.el('adminConfirmBody').textContent).toContain(vm.runInContext(`AdminFormat.dateTime("${revision.savedAt}")`, h.context));
    expect(h.el('adminConfirmBody').textContent).toContain('DE, EN');
    expect(h.el('adminConfirmBody').textContent).toContain('Nothing will be saved or published.');
    expect(h.dom.document.activeElement).toBe(h.el('adminConfirmCancel'));
    await answer(h.dom, 'Escape');
    expect(h.dom.document.activeElement).toBe(h.restore());
    expect(h.el('deTitle').value).toBe('Current title');
    expect(h.el('enSlug').value).toBe('current-slug');
    expect(cm.getValue()).toBe('Current de body');
    expect(h.editors[1]!.value()).toBe('en body');
    h.flushStash();
    expect([...h.storage]).toEqual(original);
    expect(h.beforeUnload().defaultPrevented).toBe(true);
    expect(JSON.parse([...h.storage.values()][0]!).payload.de.images).toEqual({});
    cm.undo();
    expect(cm.getValue()).toBe('de body');
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it('rechecks the generation after consent, even when a change was undone; a fresh approval resets undo without writing', async () => {
    const h = await editor('contact', 'draft', false, { nativeConfirm: true, revisions: [revision] });
    const cm = h.editors[0]!.codemirror;
    cm.replaceSelection('Unsent '); h.restore().click(); await settle();
    cm.replaceSelection('temporary'); cm.undo();
    await answer(h.dom, 'ok');
    expect(h.el('actionError').textContent).toBe(copy.en.pagesChanged);
    expect(cm.getValue()).toBe('Unsent de body');
    h.restore().click(); await settle(); await answer(h.dom, 'ok');
    cm.undo();
    expect(cm.getValue()).toBe('Earlier German body');
    expect(h.el('enTitle').value).toBe('Earlier English heading');
    expect(h.beforeUnload().defaultPrevented).toBe(true);
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it('refuses an approved revision after an account pause', async () => {
    const h = await editor('contact', 'draft', false, { nativeConfirm: true, revisions: [revision],
      intercept: url => url === '/auth/me' ? response({}, 401) : undefined });
    h.editors[0]!.codemirror.replaceSelection('Mine ');
    h.restore().click(); await settle();
    h.dispatch('focus'); await settle(); await answer(h.dom, 'ok');
    expect(h.editors[0]!.value()).toBe('Mine de body');
    expect(h.beforeUnload().defaultPrevented).toBe(true);
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it('does not share the revision answer with a competing live Save', async () => {
    const h = await editor('contact', 'published', false, { nativeConfirm: true, revisions: [revision] });
    h.editors[1]!.codemirror.replaceSelection('Mine ');
    h.restore().click(); await settle();
    h.el('saveBtn').click(); await settle();
    expect(h.el('adminConfirmTitle').textContent).toBe(copy.en.revisionRestoreTitle);
    await answer(h.dom, 'ok');
    expect(h.editors[1]!.value()).toBe('Earlier English body');
    expect(h.el('deSlug').value).toBe('de-contact');
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it('handles legacy slug omission, retains locked slugs, and still validates a restored blank heading', async () => {
    const row = { title: '', bodyMarkdown: 'Legacy', images: {} };
    const snapshot = { de: Object.freeze({ ...row, locale: 'de' }), en: Object.freeze({ ...row, locale: 'en', slug: 'older' }) };
    const h = await editor('contact', 'published', false, { revisions: [revision], intercept: url => url.endsWith('/rev-1')
      ? response({ ...revision, title: '', snapshot }) : undefined });
    h.editors[0]!.codemirror.replaceSelection('Unsent ');
    h.restore().click(); await settle();
    expect(h.questions[0]!.body).toContain(copy.en.revisionUntitled);
    expect(h.editors[0]!.value()).toBe('Legacy');
    expect(h.editors[1]!.value()).toBe('Legacy');
    expect(h.el('deSlug').value).toBe('de-contact');
    expect(h.el('enSlug').value).toBe('en-contact');
    h.el('saveBtn').click(); await settle();
    expect(h.el('deTitle').getAttribute('aria-invalid')).toBe('true');
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it('confirms only the candidate translation and leaves the hidden locale untouched', async () => {
    const h = await editor('contact', 'published', true, { revisions: [revision] });
    h.el('enTitle').value = 'My English'; h.el('enTitle').fire('input');
    h.restore().click(); await settle();
    expect(h.questions[0]!.body).toContain('for EN.');
    expect(h.questions[0]!.body).toContain('translation in preparation (English)');
    expect(h.el('enSlug').value).toBe('earlier-contact');
    expect(h.editors[1]!.value()).toBe('Earlier English body');
    expect(h.el('deTitle').value).toBe('de title');
    expect(h.editors[0]!.value()).toBe('de body');
    h.flushStash();
    expect(JSON.parse([...h.storage.values()][0]!).payload.de.images).toEqual({});
    expect(pageWrites(h.requests)).toEqual([]);
    h.el('saveBtn').click(); await settle();
    const sent = JSON.parse(String(pageWrites(h.requests)[0]!.init.body));
    expect(sent.de).toBeUndefined();
    expect(sent).toMatchObject({ updatedAt: stamp, prepareLocale: 'en', en: { title: 'Earlier English heading' } });
  });

  it.each(['network', 'HTTP', 'invalid second locale'])('leaves the entire dirty form alone on %s failure and allows a fresh read', async failure => {
    let failed = false;
    const h = await editor('contact', 'draft', false, { revisions: [revision], intercept(url) {
      if (failed || !url.endsWith('/rev-1')) return;
      failed = true;
      if (failure === 'network') throw new Error('offline');
      if (failure === 'HTTP') return response({}, 404);
      const row = { title: 'Old', bodyMarkdown: 'Old body', images: {} };
      return response({ ...revision, snapshot: { de: { ...row, locale: 'de' }, en: { ...row, locale: 'en', images: [] } } });
    } });
    h.editors[0]!.codemirror.replaceSelection('My ');
    h.flushStash();
    const original = [...h.storage];
    h.restore().click(); await settle();
    expect(h.el('actionError').hidden).toBe(false);
    expect(h.questions).toEqual([]);
    expect(h.el('deTitle').value).toBe('de title');
    expect(h.editors[0]!.value()).toBe('My de body');
    h.flushStash();
    expect([...h.storage]).toEqual(original);
    h.confirm(false); h.restore().click(); await settle();
    expect(h.questions).toHaveLength(1);
    expect(h.editors[0]!.value()).toBe('My de body');
    expect(pageWrites(h.requests)).toEqual([]);
  });
});

describe('superseded page context', () => {
  it.each([
    { via: 'Save', late: 'reply' },
    { via: 'Continue', late: 'decode' },
    { via: 'Continue', late: 'failure' },
    { via: 'Continue', late: 'timeout' },
  ])('allows another Restore after $via without letting the old $late release it', async ({ via, late }) => {
    const old = Promise.withResolvers<Reply>(), fresh = Promise.withResolvers<Reply>();
    let details = 0, auth = 0;
    const h = await editor('contact', 'draft', false, { nativeConfirm: true, revisions: [revision], intercept(url) {
      if (url === '/auth/me' && ++auth === 1) return response({}, 401);
      if (!url.endsWith('/rev-1')) return;
      if (++details > 1) return fresh.promise;
      if (late === 'decode') return { ...response(null), json: async () => (await old.promise)?.json() };
      return old.promise;
    } });
    const first = h.restore();
    first.click(); await settle();
    if (via === 'Save') {
      h.editors[0]!.codemirror.replaceSelection('Saved ');
      h.el('saveBtn').click(); await settle();
      expect(h.restore()).not.toBe(first);
    } else {
      h.dispatch('focus'); await settle();
      expect(h.resume().hidden).toBe(false);
      h.resume().click(); await settle();
      expect(h.restore()).toBe(first);
    }
    h.editors[1]!.codemirror.replaceSelection('New ');
    h.restore().click(); await settle();
    expect(details).toBe(2);
    if (late === 'failure') old.reject(new Error('offline'));
    else if (late === 'timeout') old.reject(new DOMException('Timed out', 'AbortError'));
    else old.resolve(response({ ...revision, snapshot: h.page }));
    await settle();
    expect(h.el('actionError').hidden).toBe(true);
    expect(h.dom.document.getElementById('adminConfirm')?.open).not.toBe(true);
    h.restore().click(); await settle();
    expect(details).toBe(2);
    fresh.resolve(undefined); await settle();
    expect(h.el('adminConfirmTitle').textContent).toBe(copy.en.revisionRestoreTitle);
    expect(h.editors[1]!.value()).toBe('New en body');
    await answer(h.dom, 'ok');
    expect(h.editors[1]!.value()).toBe('Earlier English body');
    expect(pageWrites(h.requests).map(r => r.init.method)).toEqual(via === 'Save' ? ['PUT'] : []);
  });

  it.each(['malformed', 'rejected'])('ignores a %s decode superseded by Save even before a new Restore', async result => {
    const body = Promise.withResolvers<unknown>();
    const h = await editor('contact', 'draft', false, { revisions: [revision],
      intercept: url => url.endsWith('/rev-1') ? { ...response(null), json: () => body.promise } : undefined });
    h.restore().click(); await settle();
    h.editors[0]!.codemirror.replaceSelection('Saved ');
    h.el('saveBtn').click(); await settle();
    if (result === 'malformed') body.resolve({});
    else body.reject(new SyntaxError());
    await settle();
    expect(h.el('actionError').hidden).toBe(true);
    expect(h.editors[0]!.value()).toBe('Saved de body');
    expect(h.beforeUnload().defaultPrevented).toBe(false);
    expect(pageWrites(h.requests)).toHaveLength(1);
  });

  it('honors a superseded revision 401 before decoding and invalidates the newer approval', async () => {
    const old = Promise.withResolvers<Reply>();
    let details = 0, decoded = false;
    const h = await editor('contact', 'draft', false, { nativeConfirm: true, revisions: [revision], intercept(url) {
      if (url.endsWith('/rev-1') && ++details === 1) return old.promise;
    } });
    h.restore().click(); await settle();
    h.el('saveBtn').click(); await settle();
    h.editors[0]!.codemirror.replaceSelection('New ');
    h.restore().click(); await settle();
    expect(h.el('adminConfirmTitle').textContent).toBe(copy.en.revisionRestoreTitle);
    old.resolve({ status: 401, ok: false, json: async () => { decoded = true; throw new SyntaxError(); } });
    await settle();
    expect(decoded).toBe(false);
    expect(h.resume().hidden).toBe(false);
    expect(h.context.location).toMatchObject({ href: '/login?next=' + encodeURIComponent('/admin/about.html?key=contact') });
    await answer(h.dom, 'ok');
    expect(h.editors[0]!.value()).toBe('New de body');
    expect(JSON.parse([...h.storage.values()].at(-1)!).payload.de.bodyMarkdown).toBe('New de body');
    expect(details).toBe(2);
    expect(pageWrites(h.requests)).toHaveLength(1);
  });

  it.each(['after save', 'HTTP', 'malformed', 'decode failure', 'consent', '401'])(
    'preserves a newer copy-before-reload warning across late revision feedback: %s', async phase => {
      const detail = Promise.withResolvers<Reply>(), json = Promise.withResolvers<unknown>();
      let saves = 0;
      const h = await editor('contact', 'draft', false, { revisions: [revision], nativeConfirm: true, intercept(url, init) {
        if (url.endsWith('/rev-1')) {
          if (phase === 'malformed' || phase === 'decode failure') return { status: 200, ok: true, json: () => json.promise };
          if (phase !== 'consent') return detail.promise;
        }
        if (init.method === 'PUT' && (++saves > 1 || phase !== 'after save')) return response({ code: 'page_scope_changed' }, 409);
      } });
      h.editors[0]!.codemirror.replaceSelection('Local ');
      h.restore().click(); await settle();
      if (phase === 'after save') {
        h.el('saveBtn').click(); await settle();
        expect(h.beforeUnload().defaultPrevented).toBe(false);
      }
      h.editors[1]!.codemirror.replaceSelection('Keep ');
      h.el('saveBtn').click(); await settle();
      expect(h.el('actionError').textContent).toBe(copy.en.pagesScopeChanged);
      if (phase === 'consent') await answer(h.dom, 'ok');
      else if (phase === 'malformed') json.resolve({});
      else if (phase === 'decode failure') json.reject(new SyntaxError('Truncated'));
      else detail.resolve(phase === 'after save' ? undefined : response({}, phase === '401' ? 401 : 503));
      await settle();
      expect(h.el('actionError').hidden).toBe(false);
      expect(h.el('actionError').textContent).toBe(copy.en.pagesScopeChanged);
      expect(h.resume().hidden).toBe(phase !== '401');
      expect(h.beforeUnload().defaultPrevented).toBe(phase !== '401');
      if (phase === '401') expect(h.context.location).toMatchObject({
        href: '/login?next=' + encodeURIComponent('/admin/about.html?key=contact'),
      });
      expect(JSON.parse([...h.storage.values()].at(-1)!).payload).toMatchObject({
        de: { bodyMarkdown: 'Local de body' }, en: { bodyMarkdown: 'Keep en body' },
      });
      expect(h.editors[0]!.value()).toBe('Local de body');
      expect(h.editors[1]!.value()).toBe('Keep en body');
      expect(pageWrites(h.requests)).toHaveLength(phase === 'after save' ? 2 : 1);
    });

  it('refuses a late revision read after the current page was saved, even though the form is clean again', async () => {
    const gate = Promise.withResolvers<Reply>();
    const h = await editor('contact', 'draft', false, { revisions: [revision],
      intercept: url => url.endsWith('/rev-1') ? gate.promise : undefined });
    h.restore().click();
    h.editors[0]!.codemirror.replaceSelection('New ');
    h.el('saveBtn').click(); await settle();
    expect(h.beforeUnload().defaultPrevented).toBe(false);
    gate.resolve(undefined); await settle();
    expect(h.el('actionError').textContent).toBe(copy.en.pagesChanged);
    expect(h.editors[0]!.value()).toBe('New de body');
    expect(h.beforeUnload().defaultPrevented).toBe(false);
    expect(pageWrites(h.requests)).toHaveLength(1);
  });
});

describe('generalized page editor', () => {
  it.each(['about', 'contact', 'privacy', 'legal'])('retains the actual restored base and full copy when rebasing %s', async (key) => {
    const first = await editor(key);
    first.el('deTitle').value = 'Private German';
    first.el('enTitle').value = 'Private English';
    first.el('deTitle').fire('input'); first.flushStash();
    const [sourceKey, sourceRaw] = [...first.storage][0]!;
    const source = JSON.parse(sourceRaw);
    source.payload.de.bodyMarkdown = 'German body with a photo';
    source.payload.en.bodyMarkdown = 'English body with a photo';
    source.payload.de.images = { 'https://journal.test/images/de': { width: 640, height: 480 } };
    source.payload.en.images = { 'https://journal.test/images/en': { width: 480, height: 640 } };
    source.recovery.baseUpdatedAt = '2026-10-01T00:00:00.000Z';
    first.storage.set(sourceKey, JSON.stringify(source));
    const restored = await editor(key, 'draft', false, { storage: first.storage });
    expect(restored.el('deTitle').value).toBe('Private German');
    expect(restored.el('enTitle').value).toBe('Private English');
    const comparison = restored.dom.document.querySelector('details')!;
    expect(comparison.hidden).toBe(false);
    restored.el('saveBtn').click(); await settle();
    expect(restored.requests.some(({ init }) => init.method === 'PUT')).toBe(false);
    comparison.querySelectorAll('button')[1]!.click(); await settle();
    expect(restored.storage.get(sourceKey)).toBe(JSON.stringify(source));
    expect(restored.el('deTitle').value).toBe('Private German');
    restored.el('saveBtn').click(); await settle();
    const sent = JSON.parse(String(restored.requests.find(({ init }) => init.method === 'PUT')!.init.body));
    expect(sent.updatedAt).toBe(stamp);
    expect(sent.de.title).toBe('Private German'); expect(sent.en.title).toBe('Private English');
    expect(sent.de.bodyMarkdown).toBe(source.payload.de.bodyMarkdown);
    expect(sent.en.bodyMarkdown).toBe(source.payload.en.bodyMarkdown);
    expect(sent.de.images).toEqual(source.payload.de.images);
    expect(sent.en.images).toEqual(source.payload.en.images);
    expect(restored.storage.get(sourceKey)).toBe(JSON.stringify(source));
  });
  it.each(['Use mine', 'Load stored'])('recovers interrupted history without authorizing replacement before %s on a missing base', async action => {
    const storage = await localDraft(), [key, raw] = [...storage][0]!;
    const draft = JSON.parse(raw);
    delete draft.recovery.baseUpdatedAt;
    storage.set(key, JSON.stringify(draft));
    const [sibling, bytes] = [...await localDraft()][0]!;
    storage.set(sibling, JSON.stringify({ ...JSON.parse(bytes), savedAt: stamp }));
    const retained = [...storage];
    const old = Promise.withResolvers<Reply>(), fresh = Promise.withResolvers<Reply>();
    let lists = 0, auth = 0;
    const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true, revisions: [revision], intercept(url) {
      if (url.endsWith('/revisions')) return ++lists === 1 ? old.promise : fresh.promise;
      if (url === '/auth/me' && ++auth === 1) return response({}, 401);
    } });
    await answer(h.dom, 'ok');
    expect(h.el('deTitle').value).toBe('Local heading');
    expect(h.dom.document.querySelector('details')!.hidden).toBe(false);
    h.dispatch('focus'); await settle();
    expect(h.resume().hidden).toBe(false);
    h.resume().click(); await settle();
    expect(lists).toBe(2);
    fresh.resolve(response([revision])); await settle();
    old.resolve(response([])); await settle();
    expect(h.el('revisionsCard').hidden).toBe(false);
    expect(h.el('revisionsList').textContent).toContain(revision.title);
    h.restore().click(); h.el('saveBtn').click(); await settle();
    expect(h.requests.some(r => r.url.endsWith('/rev-1'))).toBe(false);
    expect(h.el('adminConfirm').open).toBe(false);
    expect(h.editors[0]!.value()).toBe('Local de body');
    expect(pageWrites(h.requests)).toEqual([]);
    const mine = action === 'Use mine';
    h.choice(mine ? copy.en.writeRebase! : copy.en.writeUseStored!).click(); await settle();
    expect(h.editors[0]!.value()).toBe(mine ? 'Local de body' : 'de body');
    h.restore().click(); await settle();
    expect(h.el('adminConfirm').open).toBe(mine);
    if (mine) await answer(h.dom, 'ok');
    expect(h.editors[0]!.value()).toBe('Earlier German body');
    expect(h.requests.filter(r => r.url.endsWith('/rev-1'))).toHaveLength(1);
    expect(lists).toBe(2);
    expect(pageWrites(h.requests)).toEqual([]);
    for (const [k, original] of retained) expect(storage.get(k)).toBe(original);
  });

  it.each(['Use mine', 'Load stored'])('retires completed history on Continue without changing the manuscript before %s', async action => {
    const fresh = { ...revision, id: 'rev-2', title: 'Recreated history' };
    let lists = 0, auth = 0, deleted = false;
    const h = await editor('contact', 'draft', false, { revisions: [fresh], intercept(url) {
      if (url.endsWith('/revisions') && ++lists === 1) return response([revision]);
      if (url === '/auth/me' && ++auth % 2 === 1) return response({}, 401);
      if (url === '/pages/contact' && deleted) return response(absentContact());
    } });
    const obsolete = h.restore();
    const evidence = [...await localDraft()];
    for (const [key, raw] of evidence) h.storage.set(key, raw);
    h.editors[0]!.codemirror.replaceSelection('Private ');
    h.dispatch('focus'); await settle();
    deleted = true;
    h.resume().click(); await settle();
    expect(lists).toBe(1);
    expect(h.el('revisionsCard').hidden).toBe(true);
    expect(h.el('revisionsList').textContent).toBe('');
    expect(h.editors[0]!.value()).toBe('Private de body');
    expect(h.el('deSlug').value).toBe('de-contact');
    expect(JSON.parse([...h.storage.values()].at(-1)!).recovery.baseUpdatedAt).toBe(stamp);
    const mine = action === 'Use mine';
    h.choice(mine ? copy.en.writeRebase! : copy.en.writeUseStored!).click(); await settle();
    expect(h.editors[0]!.value()).toBe(mine ? 'Private de body' : '');
    expect(h.el('deSlug').value).toBe(mine ? 'de-contact' : 'kontakt');
    expect(h.el('saveBtn').disabled).toBe(false);
    expect(h.el('revisionsCard').hidden).toBe(true);
    obsolete.click(); await settle();
    expect(h.requests.some(r => r.url.endsWith('/rev-1'))).toBe(false);
    deleted = false;
    h.page.updatedAt = nextNavigation;
    h.dispatch('focus'); await settle();
    h.resume().click(); await settle();
    expect(lists).toBe(2);
    expect(h.el('revisionsList').textContent).toContain(fresh.title);
    h.choice(copy.en.writeUseStored!).click(); await settle();
    obsolete.click(); h.restore().click(); await settle();
    expect(h.requests.filter(r => r.url.includes('/revisions/')).map(r => r.url)).toEqual(['/pages/contact/revisions/rev-2']);
    expect(h.el('deTitle').value).toBe(fresh.title);
    for (const [key, bytes] of evidence) expect(h.storage.get(key)).toBe(bytes);
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it.each(['lost PUT', 'draft'])('clears completed history on an automatic %s probe and reads the recreation only on Check again', async source => {
    const storage = source === 'draft' ? await localDraft() : new Map<string, string>();
    const original = [...storage], probe = Promise.withResolvers<Reply>();
    let reads = 0, lists = 0;
    const fresh = { ...revision, id: 'rev-2', title: 'New page history' };
    const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true, revisions: [fresh], intercept(url, init) {
      if (url.endsWith('/revisions') && ++lists === 1) return response([revision]);
      if (url !== '/pages/contact') return;
      if (init.method === 'PUT') throw new TypeError('Lost reply');
      if (++reads === 2) return probe.promise;
    } });
    expect(h.el('revisionsList').textContent).toContain(revision.title);
    if (source === 'draft') await answer(h.dom, 'ok');
    else {
      h.editors[0]!.codemirror.replaceSelection('Local ');
      h.el('saveBtn').click(); await settle();
    }
    h.editors[1]!.codemirror.replaceSelection('Later ');
    probe.resolve(response(absentContact())); await settle();
    expect(h.el('revisionsList').textContent).toBe('');
    expect(h.el('revisionsCard').hidden).toBe(true);
    expect(lists).toBe(1);
    expect(h.reads()).toBe(2);
    const state = JSON.parse([...storage.values()].at(-1)!);
    expect(state.recovery.baseUpdatedAt).toBe(stamp);
    expect(state.recovery.attempts).toHaveLength(source === 'draft' ? 0 : 1);
    expect(state.payload.en.bodyMarkdown).toBe('Later en body');
    h.page.updatedAt = nextNavigation;
    h.check().click(); await settle();
    expect(h.el('revisionsCard').hidden).toBe(false);
    expect(h.el('revisionsList').textContent).toContain(fresh.title);
    h.choice(copy.en.writeRebase!).click(); await settle();
    expect(h.editors[0]!.value()).toBe('Local de body');
    expect(h.editors[1]!.value()).toBe('Later en body');
    expect(h.el('revisionsList').textContent).toContain(fresh.title);
    expect(lists).toBe(2);
    for (const [key, raw] of original) expect(storage.get(key)).toBe(raw);
    expect(pageWrites(h.requests)).toHaveLength(source === 'draft' ? 0 : 1);
  });

  it.each(['delivery', 'decode', '401'])('disowns a pending list on automatic same-epoch absence before late %s', async phase => {
    const held = Promise.withResolvers<void>();
    let lists = 0, reads = 0;
    const h = await editor('contact', 'draft', false, { storage: await localDraft(), nativeConfirm: true, async intercept(url) {
      if (url === '/pages/contact' && ++reads === 2) return response(absentContact());
      if (url.endsWith('/revisions') && ++lists === 1) {
        if (phase !== 'decode') await held.promise;
        if (phase === '401') return response({}, 401);
        return { ok: true, status: 200, json: async () => { await held.promise; return [revision]; } };
      }
    } });
    await answer(h.dom, 'ok');
    expect(h.reads()).toBe(2);
    held.resolve(); await settle();
    expect(h.resume().hidden).toBe(phase !== '401');
    expect(h.el('revisionsList').textContent).toBe('');
    expect(h.el('revisionsCard').hidden).toBe(true);
    h.page.updatedAt = nextNavigation;
    (phase === '401' ? h.resume() : h.check()).click(); await settle();
    expect(lists).toBe(2);
    expect(h.el('revisionsEmpty').hidden).toBe(false);
    expect(h.editors[0]!.value()).toBe('Local de body');
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it('retires deleted history but not the uncertain identity of a pristine conflicting Save', async () => {
    const storage = await localDraft(), sibling = [...storage];
    const absence = Promise.withResolvers<Reply>();
    let reads = 0, lists = 0;
    const fresh = { ...revision, id: 'rev-2', title: 'New page history' };
    const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true, revisions: [fresh], intercept(url, init) {
      if (url.endsWith('/revisions') && ++lists === 1) return response([revision]);
      if (url !== '/pages/contact') return;
      if (init.method === 'PUT') return response({ code: 'conflict' }, 409);
      if (++reads === 2) return absence.promise;
    } });
    await answer(h.dom, 'cancel');
    const old = h.restore();
    h.el('saveBtn').click(); await settle();
    const sent = JSON.parse(String(pageWrites(h.requests)[0]!.init.body));
    const pending = [...storage];
    expect(JSON.parse(pending[1]![1]).recovery).toMatchObject({
      baseUpdatedAt: stamp, attempts: [{ saveId: sent.saveId }],
    });
    absence.resolve(response(absentContact())); await settle();
    expect(h.el('revisionsCard').hidden).toBe(true);
    expect(h.el('revisionsList').textContent).toBe('');
    expect(h.dom.document.querySelector('.write-recovery')!.textContent).toContain(copy.en.writeUnknown);
    old.click(); h.el('saveBtn').click(); await settle();
    expect(h.requests.some(r => r.url.endsWith('/rev-1'))).toBe(false);
    expect(h.reads()).toBe(2);
    expect(lists).toBe(1);
    expect([...storage]).toEqual(pending);
    expect(h.el('deTitle').value).toBe('de title');
    h.page.updatedAt = nextNavigation;
    h.check().click(); await settle();
    expect(h.reads()).toBe(3);
    expect(h.el('revisionsList').textContent).toContain(fresh.title);
    expect(lists).toBe(2);
    expect([...storage]).toEqual(sibling);
    expect(pageWrites(h.requests)).toHaveLength(1);
  });

  it('leaves an uncertain pristine conflict behind after loading a newer page and then resuming after deletion', async () => {
    let reads = 0, auth = 0;
    const h = await editor('contact', 'draft', false, { intercept(url, init) {
      if (url === '/auth/me' && ++auth === 1) return response({}, 401);
      if (url !== '/pages/contact') return;
      if (init.method === 'PUT') return response({ code: 'conflict' }, 409);
      if (++reads === 2) return response({}, 503);
      if (reads === 4) return response(absentContact());
    } });
    h.el('saveBtn').click(); await settle();
    h.expectPageRetry(copy.en.writeUnknown);
    h.editors[0]!.codemirror.replaceSelection('Local ');
    h.page.updatedAt = nextNavigation;
    h.check().click(); await settle();
    h.choice(copy.en.writeUseStored!).click(); await settle();
    const retained = [...h.storage];
    expect(JSON.parse(retained.at(-1)![1]).payload.de.bodyMarkdown).toBe('Local de body');
    h.dispatch('focus'); await settle(); h.resume().click(); await settle();
    expect(reads).toBe(4);
    expect(h.dom.document.querySelector('.write-recovery')!.querySelector('details')!.hidden).toBe(false);
    h.choice(copy.en.writeUseStored!).click(); await settle();
    expect(h.el('deTitle').value).toBe('');
    expect(h.el('deSlug').value).toBe('kontakt');
    expect([...h.storage]).toEqual(retained);
    expect(pageWrites(h.requests)).toHaveLength(1);
  });

  it.each(['404', 'malformed', 'contradictory receipt', 'wrong owner', 'stale epoch'])('keeps completed history on an unproven deletion: %s', async outcome => {
    const held = Promise.withResolvers<Reply>();
    let reads = 0;
    const h = await editor('contact', 'draft', false, { revisions: [revision], intercept(url, init) {
      if (url === '/auth/me') return response({}, 401);
      if (url !== '/pages/contact') return;
      if (init.method === 'PUT') return response({ code: 'conflict' }, 409);
      if (++reads === 2) return held.promise;
    } });
    h.editors[0]!.codemirror.replaceSelection('Local ');
    h.el('saveBtn').click(); await settle();
    if (outcome === 'stale epoch') { h.dispatch('focus'); await settle(); }
    const absent = absentContact();
    if (outcome === '404') held.resolve(response(absent, 404));
    else if (outcome === 'malformed') held.resolve(response({ ...absent, en: null }));
    else if (outcome === 'contradictory receipt') held.resolve(response({ ...absent, lastSaveId: owner }));
    else if (outcome === 'wrong owner') held.resolve(response({ ...absent, ownerUserId: otherOwner }));
    else held.resolve(response(absent));
    await settle();
    expect(h.reads()).toBe(2);
    expect(h.el('revisionsCard').hidden).toBe(false);
    expect(h.el('revisionsList').textContent).toContain(revision.title);
    expect(pageWrites(h.requests)).toHaveLength(1);
  });

  it('lets a recreated page restore while the previous revision is pending and ignores the old completion', async () => {
    const old = Promise.withResolvers<Reply>(), next = Promise.withResolvers<Reply>();
    const fresh = { ...revision, id: 'rev-2', title: 'New revision' };
    let reads = 0, lists = 0, restores = 0;
    const h = await editor('contact', 'draft', false, { revisions: [revision, fresh], intercept(url, init) {
      if (url.endsWith('/revisions')) return response([++lists === 1 ? revision : fresh]);
      if (url.endsWith('/rev-1')) return old.promise;
      if (url.endsWith('/rev-2')) { restores++; return next.promise; }
      if (init.method === 'PUT') return response({}, 503);
      if (url === '/pages/contact' && ++reads === 2) return response(absentContact());
    } });
    h.restore().click(); await settle();
    h.editors[0]!.codemirror.replaceSelection('Local ');
    h.el('saveBtn').click(); await settle();
    expect(h.el('revisionsCard').hidden).toBe(true);
    h.page.updatedAt = nextNavigation;
    h.check().click(); await settle();
    h.choice(copy.en.writeUseStored!).click(); await settle();
    h.restore().click(); await settle();
    expect(restores).toBe(1);
    old.resolve(undefined); await settle();
    expect(h.el('actionError').hidden).toBe(true);
    expect(h.el('deTitle').value).toBe('de title');
    h.restore().click(); await settle();
    expect(restores).toBe(1);
    next.resolve(undefined); await settle();
    expect(h.el('deTitle').value).toBe(fresh.title);
    expect(lists).toBe(2);
    expect(pageWrites(h.requests)).toHaveLength(1);
  });

  it('waits for an explicit check when a draft probe finds a newly created page', async () => {
    const storage = await localDraft(), before = [...storage];
    let reads = 0, lists = 0;
    const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true, revisions: [revision], intercept(url) {
      if (url.endsWith('/revisions')) lists++;
      if (url === '/pages/contact' && ++reads === 1) return response(absentContact());
    } });
    h.page.updatedAt = nextNavigation;
    await answer(h.dom, 'ok');
    expect(h.reads()).toBe(2);
    expect(lists).toBe(0);
    expect(h.el('revisionsCard').hidden).toBe(true);
    h.check().click(); await settle();
    expect(lists).toBe(1);
    expect(h.el('revisionsList').textContent).toContain(revision.title);
    h.choice(copy.en.writeUseStored!).click(); await settle();
    expect(h.el('revisionsCard').hidden).toBe(false);
    for (const [key, raw] of before) expect(storage.get(key)).toBe(raw);
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it.each([
    ['missing', 'Use mine'], ['missing', 'Load stored'],
    ['null', 'Use mine'], ['null', 'Load stored'],
  ])('skips absent history after sibling deletion without losing the %s-base choice: %s', async (base, action) => {
    const storage = await localDraft(), [key, raw] = [...storage][0]!;
    const draft = JSON.parse(raw);
    if (base === 'missing') delete draft.recovery.baseUpdatedAt;
    else draft.recovery.baseUpdatedAt = null;
    const original = JSON.stringify(draft);
    storage.set(key, original);
    const old = Promise.withResolvers<Reply>();
    let lists = 0, auth = 0, deleted = false;
    const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true, intercept(url, init) {
      if (url.endsWith('/revisions')) return ++lists === 1 ? old.promise : response({}, 404);
      if (url === '/auth/me' && ++auth % 2 === 1) return response({}, 401);
      if (url === '/pages/contact' && !init.method && deleted) return response(absentContact());
    } });
    await answer(h.dom, 'ok');
    expect(h.el('deTitle').value).toBe('Local heading');
    expect(h.dom.document.querySelector('details')!.hidden).toBe(false);
    h.dispatch('focus'); await settle();
    expect(h.resume().hidden).toBe(false);
    deleted = true;
    h.resume().click(); await settle();
    expect(h.reads()).toBe(3);
    expect(lists).toBe(1);
    old.resolve(response([revision])); await settle();
    expect(h.el('revisionsCard').hidden).toBe(true);
    expect(h.dom.document.querySelector('details')!.hidden).toBe(false);
    h.el('saveBtn').click(); await settle();
    expect(h.editors[0]!.value()).toBe('Local de body');
    expect(pageWrites(h.requests)).toEqual([]);
    const mine = action === 'Use mine';
    h.choice(mine ? copy.en.writeRebase! : copy.en.writeUseStored!).click(); await settle();
    expect(h.dom.document.querySelector('details')!.hidden).toBe(true);
    expect(h.editors[0]!.value()).toBe(mine ? 'Local de body' : '');
    expect(h.beforeUnload().defaultPrevented).toBe(mine);
    if (mine) expect(JSON.parse([...storage.values()].at(-1)!).recovery.baseUpdatedAt).toBeNull();
    h.dispatch('focus'); await settle();
    h.resume().click(); await settle();
    expect(lists).toBe(1);
    expect(h.el('revisionsCard').hidden).toBe(true);
    expect(storage.get(key)).toBe(original);
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it('uses only the current Continue probe for history across a failed read, deletion and recreation', async () => {
    const storage = await localDraft(), [key, raw] = [...storage][0]!;
    const draft = JSON.parse(raw);
    draft.recovery.baseUpdatedAt = null;
    const original = JSON.stringify(draft);
    storage.set(key, original);
    let lists = 0, auth = 0, probe: Reply;
    const h = await editor('contact', 'draft', false, { storage, nativeConfirm: true, revisions: [revision], intercept(url, init) {
      if (url.endsWith('/revisions') && ++lists === 1) return response({}, 503);
      if (url === '/auth/me' && ++auth % 2 === 1) return response({}, 401);
      if (url === '/pages/contact' && !init.method) return probe;
    } });
    await answer(h.dom, 'ok');
    const resume = async (reply: Reply) => {
      probe = reply;
      h.dispatch('focus'); await settle();
      expect(h.resume().hidden).toBe(false);
      h.resume().click(); await settle();
      expect(h.resume().hidden).toBe(true);
      expect(h.editors[0]!.value()).toBe('Local de body');
      expect(h.dom.document.querySelector('details')!.hidden).toBe(false);
    };
    await resume(response({}, 503));
    expect(lists).toBe(1);
    await resume(response(absentContact()));
    expect(lists).toBe(1);
    await resume(response({ ...h.page, updatedAt: nextNavigation, ownerUserId: owner, lastSaveId: null }));
    expect(lists).toBe(2);
    expect(h.el('revisionsList').textContent).toContain(revision.title);
    expect(storage.get(key)).toBe(original);
    expect(pageWrites(h.requests)).toEqual([]);
  });

  it.each([undefined, 'not-a-token', ...extendedYears])('blocks a missing/malformed page base until explicit compare/rebase (%s)', async (base) => {
    const first = await editor();
    first.el('deTitle').value = 'Unsubmitted text'; first.el('deTitle').fire('input'); first.flushStash();
    const [key, raw] = [...first.storage][0]!;
    const record = JSON.parse(raw); record.recovery.baseUpdatedAt = base;
    first.storage.set(key, JSON.stringify(record));
    const h = await editor('contact', 'draft', false, { storage: first.storage });
    h.el('saveBtn').click(); await settle();
    expect(h.requests.some(({ init }) => init.method === 'PUT')).toBe(false);
    expect(h.dom.document.querySelector('details')!.hidden).toBe(false);
    h.dom.document.querySelector('details')!.querySelectorAll('button')[1]!.click(); await settle();
    h.el('saveBtn').click(); await settle();
    expect(JSON.parse(String(h.requests.find(({ init }) => init.method === 'PUT')!.init.body)).updatedAt).toBe(stamp);
    expect(h.storage.get(key)).toBe(JSON.stringify(record));
  });
  it('loads the stored page in a fresh context without deleting the previous complete record', async () => {
    const h = await editor();
    h.el('deTitle').value = 'Keep DE'; h.el('enTitle').value = 'Keep EN';
    h.el('deTitle').fire('input');
    h.page.updatedAt = '2026-10-29T00:02:00.000Z';
    h.el('saveBtn').click(); await settle();
    h.dom.document.querySelector('details')!.querySelector('button')!.click(); await settle();
    expect(h.el('deTitle').value).toBe(h.page.de.title);
    const recovered = [...h.storage.values()].map(raw => JSON.parse(raw));
    expect(recovered.some(record => record.payload.de.title === 'Keep DE' && record.payload.en.title === 'Keep EN')).toBe(true);
    expect(h.requests.filter(({ init }) => init.method === 'PUT')).toHaveLength(1);
  });
  it('never offers another account’s page records or unknown-owner legacy bytes, even to admins', async () => {
    const first = await editor('about');
    first.el('deTitle').value = 'A private'; first.el('deTitle').fire('input'); first.flushStash();
    first.storage.set('swl:draft:about', '{"title":"Unknown private"}');
    const before = [...first.storage];
    const second = await editor('about', 'draft', false, { storage: first.storage, userId: '22222222-2222-4222-8222-222222222222' });
    expect(second.questions).toEqual([]);
    expect(second.el('deTitle').value).toBe('de title');
    expect([...second.storage]).toEqual(before);
  });
  it('edits a non-About slug and saves a draft without a publication confirmation', async () => {
    const h = await editor(); expect(h.el('deSlugFields').hidden).toBe(false); expect(h.el('deSlug').readOnly).toBe(false);
    expect(h.el('saveBtn').textContent).toBe(ui.en['editor.chrome.pagesSave']);
    h.el('deSlug').value = 'new-contact'; h.el('saveBtn').click(); await settle();
    const put = h.requests.find(({ init }) => init.method === 'PUT')!;
    expect(put.url).toBe('/pages/contact'); expect(JSON.parse(String(put.init.body)).de.slug).toBe('new-contact');
    expect(h.questions).toEqual([]); expect(h.el('actionStatus').textContent).toContain(ui.en['admin.build.noBuild']);
  });
  it('preserves local inputs after a conflict, clears the busy status and compares the differing fields in words', async () => {
    const h = await editor('contact', 'published'); h.el('deTitle').value = 'My unsaved title';
    h.page.updatedAt = '2026-10-29T00:02:00.000Z';
    h.page.de.title = 'Other tab title';
    h.fail(409, { code: 'conflict', error: 'Saved elsewhere' });
    h.el('saveBtn').click(); await settle();
    expect(h.el('deTitle').value).toBe('My unsaved title');
    // "Saving the change…" must not outlive a save that produced no outcome to report.
    expect(h.el('actionStatus').textContent).toBe('');
    const panel = h.dom.document.querySelector('.write-recovery')!;
    expect(panel.textContent).toContain('Heading (DE)');
    expect(panel.textContent).toContain('My unsaved title');
    expect(panel.textContent).toContain('Other tab title');
    // Only the fields that differ are compared; the unchanged body and slug stay out of the way.
    expect(panel.textContent).not.toContain('Body (DE)');
    expect(panel.textContent).not.toContain('Slug (DE)');
    expect(h.requests.filter(({ url }) => url === '/pages/contact')).toHaveLength(3);
    expect(h.requests.filter(({ init }) => init.method === 'PUT')).toHaveLength(1);
  });
  it('shows the exact destructive scope and cancellation performs no deletion', async () => {
    const h = await editor('contact', 'published'); h.confirm(false);
    h.el('deleteBtn').click(); await settle();
    expect(h.questions[0]!.body).toContain('Revisions: 3'); expect(h.questions[0]!.body).toContain('footer: Write to Simon');
    expect(h.questions[0]!.body).toContain('Possible body references: 2'); expect(h.questions[0]!.body).toContain('/en/en-contact/');
    expect(h.requests.some(({ init }) => init.method === 'DELETE')).toBe(false);
    expect(h.context.location).toMatchObject({ href: '' });
    h.confirm(true); h.el('deleteBtn').click(); await settle();
    const request = h.requests.find(({ init }) => init.method === 'DELETE')!;
    expect(JSON.parse(String(request.init.body))).toEqual(reviewed);
    expect(h.requests.filter(({ url }) => url.endsWith('/deletion'))).toHaveLength(2);
  });
  it.each([200, 401])('does not let a late revision %s replace the Delete conflict or bypass sign-in', async status => {
    const detail = Promise.withResolvers<Reply>();
    let restores = 0;
    const h = await editor('contact', 'draft', false, { revisions: [revision], nativeConfirm: true, intercept(url, init) {
      if (url.endsWith('/rev-1') && ++restores === 1) return detail.promise;
      if (init.method === 'DELETE') return response({ code: 'conflict' }, 409);
    } });
    h.restore().click(); await settle();
    h.el('deleteBtn').click(); await settle(); await answer(h.dom, 'ok');
    expect(h.el('actionError').textContent).toBe(copy.en.pagesDeleteChanged);
    detail.resolve(status === 401 ? response({}, 401) : undefined); await settle();
    expect(h.editors[0]!.value()).toBe('de body');
    expect(h.el('actionError').textContent).toBe(copy.en.pagesDeleteChanged);
    expect(h.resume().hidden).toBe(status !== 401);
    if (status === 200) {
      h.restore().click(); await settle();
      expect(h.editors[0]!.value()).toBe('Earlier German body');
    }
    expect(pageWrites(h.requests).map(r => r.init.method)).toEqual(['DELETE']);
  });

  it.each(['409', 'redirect', 'typing', 'owner loss'])('reserves the page only during confirmed Delete and fences an earlier Restore: %s', async outcome => {
    const detail = Promise.withResolvers<Reply>(), deletion = Promise.withResolvers<Reply>();
    let restores = 0, auth = 0;
    const h = await editor('contact', 'draft', false, { nativeConfirm: true, revisions: [revision], intercept(url, init) {
      if (url.endsWith('/rev-1') && ++restores === 1) return detail.promise;
      if (init.method === 'DELETE') return deletion.promise;
      if (url === '/auth/me' && ++auth === 1) return response({}, 401);
    } });
    const oldButton = h.restore();
    oldButton.click(); await settle();
    h.el('deleteBtn').click(); await settle(); await answer(h.dom, 'ok');
    expect(deletions(h.requests)).toEqual([reviewed]);
    detail.resolve(undefined); await settle();
    expect(h.editors[0]!.value()).toBe('de body');
    expect(h.beforeUnload().defaultPrevented).toBe(false);
    expect(h.storage.size).toBe(0);
    oldButton.click(); h.el('saveBtn').click(); h.el('publishBtn').click(); await settle();
    expect(restores).toBe(1);
    expect(h.el('adminConfirm').open).toBe(false);
    expect(pageWrites(h.requests).map(r => r.init.method)).toEqual(['DELETE']);
    if (outcome === 'typing') {
      h.editors[0]!.codemirror.replaceSelection('Genuine ');
      h.flushStash();
    }
    if (outcome === 'owner loss') { h.dispatch('focus'); await settle(); }
    const before = [...h.storage];
    deletion.resolve(outcome === '409' ? response({ code: 'conflict' }, 409) : undefined);
    await settle();
    expect([...h.storage]).toEqual(before);
    expect(h.context.location).toMatchObject({ href: outcome === 'redirect' ? '/admin/pages.html' : '' });
    if (outcome === '409') {
      expect(h.el('actionError').textContent).toBe(copy.en.pagesDeleteChanged);
      expect(h.el('deleteBtn').disabled).toBe(false);
      h.restore().click(); await settle();
      expect(restores).toBe(2);
      expect(h.editors[0]!.value()).toBe('Earlier German body');
    } else if (outcome !== 'redirect') {
      if (outcome === 'owner loss') { h.resume().click(); await settle(); }
      for (const id of ['saveBtn', 'deleteBtn', 'publishBtn', 'unpublishBtn', 'previewBtn']) expect(h.el(id).disabled).toBe(true);
      oldButton.click(); await settle();
      expect(restores).toBe(1);
      expect(h.reads()).toBe(1);
      expect(h.editors[0]!.value()).toBe(outcome === 'typing' ? 'Genuine de body' : 'de body');
      expect(h.beforeUnload().defaultPrevented).toBe(outcome === 'typing');
    }
    expect(pageWrites(h.requests).map(r => r.init.method)).toEqual(['DELETE']);
  });

  it.each(['delivery', 'decode', '401'])('keeps deleted history closed across late list %s and Continue with unsaved input', async phase => {
    const list = Promise.withResolvers<void>(), deletion = Promise.withResolvers<Reply>();
    let lists = 0, auth = 0, deleted = false, decoded = false;
    const h = await editor('contact', 'draft', false, { nativeConfirm: true, async intercept(url, init) {
      if (init.method === 'DELETE') return deletion.promise;
      if (url === '/pages/contact' && deleted) return response({}, 404);
      if (url === '/auth/me' && phase !== '401' && ++auth === 1) return response({}, 401);
      if (url.endsWith('/revisions')) {
        lists++;
        if (phase !== 'decode') await list.promise;
        return { ok: phase !== '401', status: phase === '401' ? 401 : 200,
          json: async () => { decoded = true; await list.promise; return [revision]; } };
      }
    } });
    h.el('deleteBtn').click(); await settle(); await answer(h.dom, 'ok');
    h.editors[0]!.codemirror.replaceSelection('New ');
    deleted = true; deletion.resolve(undefined); await settle();
    expect(h.el('actionError').textContent).toBe(copy.en.pagesDeletedWithEdits);
    list.resolve(); await settle();
    expect(decoded).toBe(phase === 'decode');
    expect(h.el('revisionsCard').hidden).toBe(true);
    if (phase !== '401') { h.dispatch('focus'); await settle(); }
    expect(h.resume().hidden).toBe(false);
    h.resume().click(); await settle();
    expect(h.resume().hidden).toBe(true);
    expect(lists).toBe(1);
    expect(h.el('revisionsCard').hidden).toBe(true);
    expect(h.el('revisionsList').textContent).toBe('');
    expect(h.el('saveBtn').disabled).toBe(true);
    expect(h.editors[0]!.value()).toBe('New de body');
    expect(h.beforeUnload().defaultPrevented).toBe(true);
    expect(pageWrites(h.requests).map(r => r.init.method)).toEqual(['DELETE']);
  });

  it.each(['impact', 'confirmation', 'HTTP', '401'])('keeps the scope warning when an earlier Delete returns: %s', async phase => {
    const gate = Promise.withResolvers<Reply>();
    const h = await editor('contact', 'draft', false, { nativeConfirm: true, intercept(url, init) {
      if (url.endsWith('/deletion') && phase !== 'confirmation') return gate.promise;
      if (init.method === 'PUT') return response({ code: 'page_scope_changed' }, 409);
    } });
    h.el('deleteBtn').click(); await settle();
    h.editors[1]!.codemirror.replaceSelection('Keep ');
    h.el('saveBtn').click(); await settle();
    expect(h.el('actionError').textContent).toBe(copy.en.pagesScopeChanged);
    if (phase === 'confirmation') await answer(h.dom, 'ok');
    else { gate.resolve(phase === 'impact' ? undefined : response({}, phase === 'HTTP' ? 503 : 401)); await settle(); }
    expect(h.el('actionError').textContent).toBe(copy.en.pagesScopeChanged);
    expect(h.resume().hidden).toBe(phase !== '401');
    expect(h.editors[1]!.value()).toBe('Keep en body');
    expect(pageWrites(h.requests).map(({ init }) => init.method)).toEqual(['PUT']);
  });

  it.each(['impact', 'consent', 'delete'])('keeps edits made during %s and never sends a stale delete', async phase => {
    const gate = Promise.withResolvers<Reply>();
    const h = await editor('contact', 'draft', false, { nativeConfirm: true, intercept(url, init) {
      if (phase === 'impact' && url.endsWith('/deletion') || phase === 'delete' && init.method === 'DELETE') return gate.promise;
    } });
    h.el('deleteBtn').click(); await settle();
    if (phase === 'delete') await answer(h.dom, 'ok');
    h.editors[0]!.codemirror.replaceSelection('New ');
    h.flushStash();
    const before = [...h.storage];
    if (phase === 'consent') await answer(h.dom, 'ok');
    else { gate.resolve(undefined); await settle(); }
    if (phase === 'impact') expect(h.dom.document.getElementById('adminConfirm')).toBeNull();
    expect(deletions(h.requests)).toEqual(phase === 'delete' ? [reviewed] : []);
    expect(h.context.location).toMatchObject({ href: '' });
    expect(h.el('actionError').textContent).toBe(phase === 'delete' ? copy.en.pagesDeletedWithEdits : copy.en.pagesChanged);
    if (phase === 'delete') {
      expect(h.el('actionStatus').textContent).toContain(ui.en['admin.build.noBuild']);
      expect(h.el('saveBtn').disabled).toBe(true);
      expect(h.el('deleteBtn').disabled).toBe(true);
    }
    expect([...h.storage]).toEqual(before);
    expect(h.editors[0]!.value()).toBe('New de body');
    expect(h.beforeUnload().defaultPrevented).toBe(true);
  });
  it('requires another explicit Delete and fresh review after navigation changed in another tab', async () => {
    let version = navigationUpdatedAt;
    const h = await editor('contact', 'draft', false, { nativeConfirm: true, intercept(url, init) {
      if (url.endsWith('/deletion')) return response(impact('contact', version));
      if (init.method === 'DELETE' && JSON.parse(String(init.body)).navigationUpdatedAt !== version) return response({ code: 'conflict' }, 409);
    } });
    h.el('deleteBtn').focus(); h.el('deleteBtn').click(); await settle();
    expect(h.el('adminConfirmBody').textContent).toContain('Write to Simon');
    version = nextNavigation;
    await answer(h.dom, 'ok');
    expect(h.el('actionError').textContent).toBe(copy.en.pagesDeleteChanged);
    expect(h.context.location).toMatchObject({ href: '' });
    expect(h.dom.document.activeElement).toBe(h.el('deleteBtn'));
    expect(deletions(h.requests)).toEqual([reviewed]);
    expect(h.requests.filter(({ url }) => url.endsWith('/deletion'))).toHaveLength(1);
    h.el('deleteBtn').click(); await settle();
    expect(h.el('adminConfirmBody').textContent).toContain('New footer link');
    await answer(h.dom, 'ok');
    expect(deletions(h.requests)).toEqual([reviewed, { ...reviewed, navigationUpdatedAt: nextNavigation }]);
    expect(h.context.location).toMatchObject({ href: '/admin/pages.html' });
  });
  it.each([{ key: 'legal' }, { updatedAt: null }, { updatedAt: '2026-10-29' }, { navigationUpdatedAt: undefined },
    { languageUpdatedAt: undefined }, { languageUpdatedAt: '2026-10-29T00:03:00Z' }, { languageUpdatedAt: null },
    ...extendedYears.flatMap(value => [{ updatedAt: value }, { navigationUpdatedAt: value }, { languageUpdatedAt: value }]),
    { navigationUpdatedAt: 'invalid' }, { navigationUpdatedAt: '2026-10-29T00:01:00Z' }])('refuses mismatched or incomplete impact %j before confirmation', async invalid => {
    const h = await editor('contact', 'draft', false, { intercept: url => url.endsWith('/deletion') ? response({ ...impact('contact'), ...invalid }) : undefined });
    h.el('deleteBtn').click(); await settle();
    expect(h.el('actionError').textContent).toBe(copy.en.pagesDeleteUnavailable);
    expect(h.questions).toEqual([]);
    expect(deletions(h.requests)).toEqual([]);
    expect(h.el('deleteBtn').disabled).toBe(false);
  });
  it('returns to the Pages list after a deletion, carrying the outcome and without an unload prompt', async () => {
    const h = await editor('contact', 'published');
    h.el('deleteBtn').click(); await settle();
    expect(h.requests.some(({ init }) => init.method === 'DELETE')).toBe(true);
    expect(h.context.location).toMatchObject({ href: '/admin/pages.html' });
    const flash = h.flash();
    expect(flash).toContain(ui.en['admin.build.deleteDraft'].replace('{title}', ui.en['editor.chrome.pagesContact']));
    expect(flash).toContain(ui.en['admin.build.noBuild']);
    expect(h.flash()).toBe('');
    expect(h.beforeUnload().defaultPrevented).toBe(false);
  });
  it('restores keyboard focus to Delete after cancelling its native confirmation', async () => {
    const h = await editor('contact', 'published');
    vm.runInContext(readFileSync('public/admin-confirm.js', 'utf8'), h.context);
    h.el('deleteBtn').focus();
    h.el('deleteBtn').click(); await settle();
    const dialog = h.el('adminConfirm');
    expect(dialog.open).toBe(true);
    dialog.returnValue = '';
    dialog.close(); h.dom.flushDialogEvents(); await settle();
    expect(h.el('deleteBtn').disabled).toBe(false);
    expect(h.dom.document.activeElement).toBe(h.el('deleteBtn'));
    expect(h.requests.some(({ init }) => init.method === 'DELETE')).toBe(false);
  });
  it.each(['publish', 'unpublish'])('protects edits typed while %s waits for a rebuild', async (action) => {
    const h = await editor('contact', action === 'publish' ? 'draft' : 'published');
    const release = h.pauseLifecycle();
    h.el(action + 'Btn').click(); await settle();
    // Gallery analysis also POSTs; the lifecycle request is the one to /pages/:key/:action.
    expect(h.requests.find(({ url, init }) => init.method === 'POST' && url.endsWith('/' + action))?.init.body).toBe(JSON.stringify({ updatedAt: stamp }));
    h.el('deTitle').value = 'New work not in the lifecycle request';
    h.el('deTitle').fire('input'); h.flushStash();
    release(); await settle();
    const records = [...h.storage].filter(([key]) => key.startsWith('swl:draft:u:' + owner + ':page:contact:'));
    expect(records).toHaveLength(1);
    const retained = JSON.parse(records[0]![1]);
    expect(retained).toMatchObject({ ownerUserId: owner, resource: 'page:contact',
      payload: { de: { title: 'New work not in the lifecycle request' } } });
    expect(h.storage.has('swl:draft:page:contact')).toBe(false);
    expect(h.beforeUnload().defaultPrevented).toBe(true);
    expect(h.el('deTitle').value).toBe('New work not in the lifecycle request');
  });
  it('keeps About undeletable with no editable slug and preserves live-save confirmation', async () => {
    const h = await editor('about', 'published');
    expect(h.el('deleteBtn').hidden).toBe(true); expect(h.el('unpublishBtn').hidden).toBe(true); expect(h.el('deSlugFields').hidden).toBe(true);
    h.confirm(false); h.el('saveBtn').click(); await settle();
    expect(h.requests.some(({ init }) => init.method === 'PUT')).toBe(false); expect(h.questions[0]!.body).toContain('rebuilds immediately');
  });
  it('prepares only the inactive locale, retaining an editable never-public slug', async () => {
    const h = await editor('contact', 'published', true);
    expect(h.el('tab-de').hidden).toBe(true); expect(h.el('tab-en').hidden).toBe(false);
    expect(h.el('enSlug').readOnly).toBe(false); expect(h.el('publishBtn').hidden).toBe(true);
    h.el('enSlug').value = 'prepared-contact'; h.el('saveBtn').click(); await settle();
    const payload = JSON.parse(String(h.requests.find(({ init }) => init.method === 'PUT')!.init.body));
    expect(payload.de).toBeUndefined(); expect(payload.prepareLocale).toBe('en'); expect(payload.en.slug).toBe('prepared-contact');
    expect(h.el('preparationNotice').textContent).toContain('not public');
    expect(h.el('actionStatus').textContent).toContain(ui.en['admin.build.page']);
  });
  it('keeps ordinary and inactive-language recovery records separate across saves', async () => {
    const storage = new Map<string, string>();
    const options = { storage, singleLocale: true };
    const preparation = await editor('contact', 'published', true, options);
    preparation.el('enTitle').value = 'Unsent English preparation';
    preparation.el('enTitle').fire('input'); preparation.flushStash();
    const retainedPreparation = [...storage.entries()];

    const ordinary = await editor('contact', 'published', false, options);
    expect(ordinary.el('enTitle').value).toBe('en title');
    expect([...storage.entries()]).toEqual(retainedPreparation);
    ordinary.el('deTitle').value = 'Unsent German edit';
    ordinary.el('deTitle').fire('input'); ordinary.flushStash();
    const retainedOrdinary = [...storage.entries()].find(([, raw]) => JSON.parse(raw).payload.de.title === 'Unsent German edit')!;

    const restoredPreparation = await editor('contact', 'published', true, options);
    expect(restoredPreparation.el('enTitle').value).toBe('Unsent English preparation');
    expect(restoredPreparation.el('deTitle').value).toBe('de title');
    restoredPreparation.el('saveBtn').click(); await settle();
    expect(storage.get(retainedOrdinary[0])).toBe(retainedOrdinary[1]);

    const restoredOrdinary = await editor('contact', 'published', false, options);
    expect(restoredOrdinary.el('deTitle').value).toBe('Unsent German edit');
  });
  it('offers the command bar actions a draft page, a published page and About each need, with the state beside them', async () => {
    const draft = await editor('contact', 'draft');
    const chrome = ui.en;
    expect(draft.el('pagesBack').textContent).toBe(chrome['editor.chrome.pagesBack']);
    expect(draft.el('pagesBack').getAttribute('href')).toBe('/admin/pages.html');
    expect(draft.el('saveBtn').textContent).toBe(chrome['editor.chrome.pagesSave']);
    expect(draft.el('previewBtn').textContent).toBe(chrome['editor.chrome.pagesPreview']);
    expect(draft.el('previewBtn').disabled).toBe(false);
    expect(draft.el('publishBtn').hidden).toBe(false);
    expect(draft.el('unpublishBtn').hidden).toBe(true);
    expect(draft.el('deleteBtn').hidden).toBe(false);
    expect(draft.el('pageState').textContent).toBe(chrome['editor.chrome.pagesDraft']);
    // Loading is the normal state and says nothing; the status line is for outcomes.
    expect(draft.el('actionStatus').textContent).toBe('');
    const published = await editor('contact', 'published');
    expect(published.el('saveBtn').textContent).toBe(chrome['editor.chrome.pagesSaveLive']);
    expect(published.el('saveBtn').classList.contains('btn-primary-publish')).toBe(true);
    expect(published.el('publishBtn').hidden).toBe(true);
    expect(published.el('unpublishBtn').hidden).toBe(false);
    expect(published.el('deleteBtn').hidden).toBe(false);
    expect(published.el('pageState').textContent).toBe(chrome['editor.chrome.pagesPublished']);
    const about = await editor('about', 'draft');
    expect(about.el('saveBtn').textContent).toBe(chrome['editor.chrome.pagesSave']);
    expect(about.el('publishBtn').hidden).toBe(false);
    expect(about.el('unpublishBtn').hidden).toBe(true);
    expect(about.el('deleteBtn').hidden).toBe(true);
    expect(about.el('deSlugFields').hidden).toBe(true);
    for (const h of [draft, published, about]) {
      const bar = h.dom.document.querySelector('.commandbar')!;
      for (const id of ['pagesBack', 'tabbtn-de', 'saveBtn', 'publishBtn', 'previewBtn', 'unpublishBtn', 'deleteBtn', 'pageState', 'actionStatus', 'actionError']) {
        expect(bar.contains(h.el(id))).toBe(true);
      }
    }
  });
  it('writes the body through the manuscript’s Markdown view and round-trips it through save, revision restore and recovery', async () => {
    const storage = new Map<string, string>();
    const h = await editor('contact', 'draft', false, { storage, revisions: [{ id: 'rev-1', savedAt: '2026-10-29T10:05:00.000Z', title: 'Earlier German heading' }] });
    // No visual engine in this environment: the Markdown view stays editable and says why Visual is off.
    expect(h.el('deRichError').hidden).toBe(false);
    expect(h.el('deRichError').textContent).toBe(ui.en['editor.chrome.richTextUnavailable']);
    expect(h.el('deVisualMode').disabled).toBe(true);
    expect(h.el('deMarkdownBody').hidden).toBe(false);
    expect(h.el('deRichBody').hidden).toBe(true);
    expect(h.editors[0]!.value()).toBe('de body'); expect(h.editors[1]!.value()).toBe('en body');
    // The Photo tray belongs to the toolbar and names its fields by language code.
    expect(h.el('dePhotoPanel').hidden).toBe(true);
    h.el('dePhotoToggle').click();
    expect(h.el('dePhotoPanel').hidden).toBe(false);
    expect(h.dom.document.activeElement).toBe(h.el('deBodyImgFile'));
    expect(h.dom.document.querySelector('label[for="deBodyImgAlt"]')!.textContent).toBe('Alt text (DE)');
    h.el('dePhotoPanel').fire('keydown', { key: 'Escape' });
    expect(h.el('dePhotoPanel').hidden).toBe(true);
    h.editors[0]!.value('Rewritten German body'); h.flushStash();
    expect(h.beforeUnload().defaultPrevented).toBe(true);
    h.el('saveBtn').click(); await settle();
    const sent = JSON.parse(String(h.requests.find(({ init }) => init.method === 'PUT')!.init.body));
    expect(sent.de.bodyMarkdown).toBe('Rewritten German body');
    expect(sent.en.bodyMarkdown).toBe('en body');
    // Revisions read in the one admin date format and restoring fills the same Markdown document.
    const when = vm.runInContext('AdminFormat.dateTime("2026-10-29T10:05:00.000Z")', h.context) as string;
    expect(when).toMatch(/^\d{1,2} \w{3} \d{4}, \d{2}:\d{2}$/);
    const row = h.el('revisionsList').querySelector('li')!;
    expect(row.querySelector('span')!.textContent).toBe(when + ' — Earlier German heading');
    expect(row.querySelector('button')!.getAttribute('aria-label')).toBe('Restore the revision from ' + when + ' into the editor');
    row.querySelector('button')!.click(); await settle();
    expect(h.editors[0]!.value()).toBe('Earlier German body');
    expect(h.el('deTitle').value).toBe('Earlier German heading');
    expect(h.el('actionStatus').textContent).toBe('Restored the revision from ' + when + ' into the editor — review it, then Save draft to keep it.');
    // The restored body is unsaved work: it is stashed and offered again in a fresh tab, from the Markdown document.
    h.flushStash();
    const again = await editor('contact', 'draft', false, { storage });
    expect(again.questions.at(-1)!.body).toMatch(/^Found unsaved changes from \d{1,2} \w{3} \d{4}, \d{2}:\d{2}\.$/);
    expect(again.editors[0]!.value()).toBe('Earlier German body');
    expect(again.el('deTitle').value).toBe('Earlier German heading');
  });
  it('carries each locale’s state in its tab chip and follows typing', async () => {
    const h = await editor('contact', 'draft');
    const name = ui.en['editor.chrome.languagePageEmpty'].replace('{language}', ui.en['editor.chrome.languageEnglish']);
    expect(h.el('tabbtn-en').textContent).not.toContain(name);
    expect(h.el('tabbtn-en').getAttribute('title')).toBeFalsy();
    h.el('enTitle').value = ''; h.editors[1]!.value('');
    h.el('enTitle').fire('input');
    expect(h.el('tabbtn-en').textContent).toContain(name);
    expect(h.el('tabbtn-en').getAttribute('title')).toBe(name);
    expect(h.el('tabbtn-de').textContent).not.toContain(ui.en['editor.chrome.languageGerman'] + ':');
    h.editors[1]!.value('Some English text');
    expect(h.el('tabbtn-en').textContent).not.toContain(name);
    expect(h.el('tabbtn-en').getAttribute('title')).toBeFalsy();
  });
  it.each(['contact', 'about'])('refuses to save %s without a primary-language heading and says so under the field', async (key) => {
    const h = await editor(key, 'draft');
    h.el('tabbtn-en').click();
    h.el('deTitle').value = '   ';
    h.el('saveBtn').click(); await settle();
    expect(h.requests.some(({ init }) => init.method === 'PUT')).toBe(false);
    expect(h.questions).toEqual([]);
    expect(h.el('tabbtn-de').getAttribute('aria-selected')).toBe('true');
    expect(h.el('deTitle').getAttribute('aria-invalid')).toBe('true');
    expect(h.el('deTitleError').textContent).toBe(ui.en['editor.chrome.pagesHeadingRequired'].replace('{language}', ui.en['editor.chrome.languageGerman']));
    expect(h.el('deTitle').getAttribute('aria-describedby')).toContain('deTitleError');
    expect(h.dom.document.activeElement).toBe(h.el('deTitle'));
    expect(h.el('actionStatus').textContent).toBe('');
    h.el('deTitle').value = 'Kontakt'; h.el('deTitle').fire('input');
    expect(h.el('deTitle').getAttribute('aria-invalid')).toBeNull();
    expect(h.el('deTitleError').hidden).toBe(true);
    h.el('saveBtn').click(); await settle();
    expect(JSON.parse(String(h.requests.find(({ init }) => init.method === 'PUT')!.init.body)).de.title).toBe('Kontakt');
  });
  it('keeps a prepared translation saveable without a heading, since its default heading is used', async () => {
    const h = await editor('about', 'published', true);
    h.el('enTitle').value = '';
    h.el('saveBtn').click(); await settle();
    expect(JSON.parse(String(h.requests.find(({ init }) => init.method === 'PUT')!.init.body)).en.title).toBe('');
  });
});

describe('page catalogue DOM', () => {
  interface ListedPage { key: string; known: boolean; exists: boolean; status: string; deletable: boolean; locales: { de: { title: string }; en: { title: string } } }
  const catalogue = async (options: {
    pages: ListedPage[]; language?: { primary: 'de' | 'en'; locales: ('de' | 'en')[] }; flash?: string; search?: string;
    deletion?: (pages: ListedPage[]) => ListedPage[]; intercept?: Intercept;
  }) => {
    const html = readFileSync('public/pages.html', 'utf8'); const dom = editorDocument(html);
    const requests: { url: string; init: RequestInit }[] = []; const titles: string[] = [];
    const stored = new Map<string, string>(options.flash ? [['admin.flash', options.flash]] : []);
    let pages = options.pages;
    const context: Record<string, unknown> = {
      document: dom.document, URLSearchParams, EditorCopy: copy, BuildCopy: buildCopy, location: { search: options.search ?? '', href: '' },
      Auth: { ensureAuthed: async () => ({ isAdmin: true }), renderHeader() {}, setPageTitle: (page: string) => { titles.push(page); } },
      sessionStorage: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value); }, removeItem: (key: string) => { stored.delete(key); } },
      fetch: async (url: string, init: RequestInit = {}) => {
        requests.push({ url, init });
        if (options.intercept) {
          const override = await options.intercept(url, init);
          if (override) return override;
        }
        if (url.endsWith('/deletion')) return response(impact(url.split('/')[2]!));
        if (init.method === 'DELETE') { pages = options.deletion!(pages); return { ok: true, status: 200, json: async () => ({ deleted: true }) }; }
        return { ok: true, status: 200, json: async () => ({ pages, language: options.language ?? { primary: 'en', locales: ['en'] } }) };
      },
    };
    context.window = context; vm.createContext(context);
    for (const file of ['build-reporting.js', 'language.js', 'admin-ui.js', 'admin-confirm.js', 'pages-ui.js']) vm.runInContext(readFileSync('public/' + file, 'utf8'), context);
    vm.runInContext(html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>')), context); await settle();
    const list = dom.document.getElementById('pagesList')!;
    return { dom, list, requests, titles, stored, rows: () => list.querySelectorAll('section') };
  };
  const page = (key: string, overrides: Partial<ListedPage> = {}): ListedPage => ({
    key, known: key !== 'retired-kind', exists: key === 'about' || key === 'contact' || key === 'retired-kind',
    status: key === 'about' ? 'published' : 'draft', deletable: key !== 'about',
    locales: { de: { title: 'INACTIVE GERMAN' }, en: { title: '<img src=x onerror=alert(1)>' } }, ...overrides,
  });
  const chipsOf = (row: EditorElement) => row.querySelectorAll('.lang-chip').map((chip) => ({ code: chip.textContent, className: chip.className, name: chip.getAttribute('aria-label') }));

  it('shows only the active locale as a chip with its heading, escapes authored titles, and leaves unknown kinds delete-only', async () => {
    const h = await catalogue({ pages: ['about', 'contact', 'privacy', 'legal', 'retired-kind'].map((key) => page(key)) });
    const rows = h.rows();
    expect(rows).toHaveLength(5);
    expect(rows[0]!.querySelector('button')).toBeNull();
    expect(rows[1]!.querySelector('a')!.href).toBe('/admin/about.html?key=contact');
    expect(chipsOf(rows[1]!)).toEqual([{ code: 'EN', className: 'lang-chip', name: 'English: heading set' }]);
    expect(rows[1]!.querySelectorAll('.pages-row__locale')[0]!.textContent).toBe('EN<img src=x onerror=alert(1)>');
    expect(rows[1]!.textContent).not.toContain('INACTIVE GERMAN');
    expect(rows[1]!.querySelector('img')).toBeNull();
    // A page that is not created yet has nothing to say per language.
    expect(chipsOf(rows[2]!)).toEqual([]);
    expect(rows[2]!.querySelector('a')!.textContent).toBe(ui.en['editor.chrome.pagesCreate']);
    expect(rows[4]!.querySelector('a')).toBeNull(); expect(rows[4]!.querySelector('button')).not.toBeNull();
  });

  it('marks each enabled locale written or still without a heading, in primary order', async () => {
    const h = await catalogue({
      pages: [page('about', { locales: { de: { title: 'Über mich' }, en: { title: 'About me' } } }), page('contact', { locales: { de: { title: 'Kontakt' }, en: { title: '' } } })],
      language: { primary: 'de', locales: ['de', 'en'] },
    });
    const [about, contact] = h.rows();
    expect(chipsOf(about!)).toEqual([{ code: 'DE', className: 'lang-chip', name: 'German: heading set' }, { code: 'EN', className: 'lang-chip', name: 'English: heading set' }]);
    expect(about!.querySelectorAll('.pages-row__locale').map((item) => item.textContent)).toEqual(['DEÜber mich', 'ENAbout me']);
    expect(chipsOf(contact!)).toEqual([{ code: 'DE', className: 'lang-chip', name: 'German: heading set' }, { code: 'EN', className: 'lang-chip is-missing', name: 'English: no heading yet' }]);
    expect(contact!.querySelectorAll('.pages-row__locale')[1]!.textContent).toBe('EN' + ui.en['editor.chrome.pagesNone']);
  });

  it('leads with a lede, titles itself through the shared page title, and keeps every row’s action in the actions column with About’s note under its kind', async () => {
    const h = await catalogue({ pages: [page('about'), page('contact')] });
    expect(h.dom.document.querySelector('.lede')!.textContent).toBe(ui.en['editor.chrome.pagesIntro']);
    expect(h.titles).toEqual([ui.en['editor.chrome.pagesTitle']]);
    const [about, contact] = h.rows();
    for (const row of [about!, contact!]) {
      const actions = row.querySelectorAll('.pages-row__actions')[0]!;
      expect(actions.querySelectorAll('a').map((a) => a.textContent)).toEqual([ui.en['editor.chrome.pagesEdit']]);
      expect(actions.querySelector('.pages-row__fixed')).toBeNull();
    }
    expect(about!.querySelectorAll('.pages-row__kind')[0]!.querySelector('.pages-row__fixed')!.textContent).toBe(ui.en['editor.chrome.pagesFixed']);
    expect(contact!.querySelector('.pages-row__fixed')).toBeNull();
    expect(about!.querySelector('a')!.getAttribute('aria-label')).toBe('Edit About');
  });

  it('shows a message carried over from the page editor once in its status line, then forgets it', async () => {
    const h = await catalogue({ pages: [page('about')], flash: 'Deleted “Contact”. The site was not rebuilt.' });
    const outcome = h.dom.document.getElementById('pagesOutcome')!;
    expect(outcome.getAttribute('role')).toBe('status');
    expect(outcome.textContent).toBe('Deleted “Contact”. The site was not rebuilt.');
    expect(h.stored.has('admin.flash')).toBe(false);
  });

  it('returns keyboard focus to the catalogue Delete button after Escape', async () => {
    const h = await catalogue({ pages: [page('contact', { locales: { de: { title: 'Kontakt' }, en: { title: 'Contact' } } })] });
    const remove = h.list.querySelector('button')!;
    remove.focus(); remove.click(); await settle();
    const dialog = h.dom.document.getElementById('adminConfirm')!;
    expect(dialog.open).toBe(true);
    dialog.fire('keydown', { key: 'Escape' }); h.dom.flushDialogEvents(); await settle();
    expect(remove.disabled).toBe(false);
    expect(h.dom.document.activeElement).toBe(remove);
    expect(h.requests.some(({ init }) => init.method === 'DELETE')).toBe(false);
    expect(h.list.querySelector('button')).toBe(remove);
  });

  it('binds overlapping row reads to the one displayed decision', async () => {
    const gate = Promise.withResolvers<Reply>();
    const h = await catalogue({ pages: [page('contact'), page('legal', { exists: true })], deletion: pages => pages,
      intercept: url => url === '/pages/contact/deletion' ? gate.promise : undefined });
    const [contact, legal] = h.list.querySelectorAll('button');
    contact!.click(); legal!.click(); await settle();
    const body = h.dom.document.getElementById('adminConfirmBody')!;
    expect(body.textContent).toContain(copy.en.pagesLegal);
    gate.resolve(undefined); await settle();
    expect(body.textContent).toContain(copy.en.pagesLegal);
    await answer(h.dom, 'ok');
    expect(h.requests.filter(({ init }) => init.method === 'DELETE').map(({ url }) => url)).toEqual(['/pages/legal']);
  });

  it('requires fresh public paths when EN is re-enabled without changing the page or navigation', async () => {
    const enabledAt = '2026-10-29T00:04:00.000Z';
    let bilingual = false;
    const h = await catalogue({ pages: [page('contact', { status: 'published' })], deletion: pages => pages.map(item => ({ ...item, exists: false })),
      intercept(url, init) {
        if (url.endsWith('/deletion')) {
          const info = impact('contact');
          if (bilingual) info.languageUpdatedAt = enabledAt;
          else info.paths = ['/de-contact/'];
          return response(info);
        }
        if (init.method === 'DELETE' && JSON.parse(String(init.body)).languageUpdatedAt !== enabledAt) return response({ code: 'conflict' }, 409);
      } });
    const remove = h.list.querySelector('button')!;
    remove.click(); await settle();
    const body = h.dom.document.getElementById('adminConfirmBody')!;
    expect(body.textContent).toContain('/de-contact/');
    expect(body.textContent).not.toContain('/en/en-contact/');
    bilingual = true;
    await answer(h.dom, 'ok');
    expect(deletions(h.requests)).toEqual([reviewed]);
    expect(h.dom.document.getElementById('pagesError')!.textContent).toBe(copy.en.pagesDeleteChanged);
    expect(h.list.querySelector('button')).toBe(remove);
    remove.click(); await settle();
    expect(body.textContent).toContain('/de-contact/');
    expect(body.textContent).toContain('/en/en-contact/');
    await answer(h.dom, 'ok');
    expect(deletions(h.requests)).toEqual([reviewed, { ...reviewed, languageUpdatedAt: enabledAt }]);
    expect(h.list.textContent).toContain(copy.en.pagesMissing);
  });

  it('requires fresh catalogue impact and another decision after conflict, without automatically retrying', async () => {
    let version = navigationUpdatedAt;
    const h = await catalogue({ pages: [page('contact')], deletion: pages => pages.map(item => ({ ...item, exists: false })),
      intercept(url, init) {
        if (url.endsWith('/deletion')) return response(impact('contact', version));
        if (init.method === 'DELETE' && version === navigationUpdatedAt) return response({ code: 'conflict' }, 409);
      } });
    const remove = h.list.querySelector('button')!;
    remove.click(); await settle(); await answer(h.dom, 'ok');
    expect(h.dom.document.getElementById('pagesError')!.textContent).toBe(copy.en.pagesDeleteChanged);
    expect(h.requests.filter(({ url }) => url.endsWith('/deletion'))).toHaveLength(1);
    expect(deletions(h.requests)).toEqual([reviewed]);
    version = nextNavigation;
    remove.click(); await settle();
    expect(h.dom.document.getElementById('adminConfirmBody')!.textContent).toContain('New footer link');
    await answer(h.dom, 'ok');
    expect(deletions(h.requests)).toEqual([reviewed, { ...reviewed, navigationUpdatedAt: nextNavigation }]);
    expect(h.list.textContent).toContain(copy.en.pagesMissing);
  });

  it('rejects an old server impact from the catalogue without opening a destructive dialog', async () => {
    const h = await catalogue({ pages: [page('contact')], intercept: url => url.endsWith('/deletion')
      ? response({ ...impact('contact'), navigationUpdatedAt: undefined }) : undefined });
    h.list.querySelector('button')!.click(); await settle();
    expect(h.dom.document.getElementById('adminConfirm')).toBeNull();
    expect(h.dom.document.getElementById('pagesError')!.textContent).toBe(copy.en.pagesDeleteUnavailable);
    expect(deletions(h.requests)).toEqual([]);
  });

  it('hands keyboard focus to the row’s Create link after deleting its page', async () => {
    const h = await catalogue({
      pages: [page('about'), page('contact', { locales: { de: { title: 'Kontakt' }, en: { title: 'Contact' } } })],
      deletion: (pages) => pages.map((item) => item.key === 'contact' ? { ...item, exists: false, status: 'draft' } : item),
    });
    const remove = h.list.querySelector('button')!;
    remove.focus(); remove.click(); await settle();
    // Confirm as the native <form method="dialog"> would: result "ok", then close.
    const dialog = h.dom.document.getElementById('adminConfirm')!;
    dialog.returnValue = 'ok'; dialog.close(); h.dom.flushDialogEvents(); await settle();
    expect(h.requests.some(({ init }) => init.method === 'DELETE')).toBe(true);
    const contact = h.rows()[1]!;
    expect(contact.textContent).toContain(ui.en['editor.chrome.pagesMissing']);
    const create = contact.querySelector('a')!;
    expect(create.textContent).toBe(ui.en['editor.chrome.pagesCreate']);
    expect(h.dom.document.activeElement).toBe(create);
    expect(h.dom.document.getElementById('pagesOutcome')!.textContent).toBe('Deleted draft “Contact” from the CMS. This action did not trigger a rebuild.');
  });
});
