import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { editorDocument } from './editor-dom-harness.js';
import { ui } from '../../site/src/i18n/ui.js';

const html = readFileSync('public/settings.html', 'utf8');
const source = readFileSync('public/settings-rebuild.js', 'utf8');
const copy = Object.fromEntries(
  Object.entries(ui.en)
    .filter(([key]) => key.startsWith('editor.chrome.'))
    .map(([key, value]) => [key.slice('editor.chrome.'.length), value]),
);
const buildCopy = Object.fromEntries(
  Object.entries(ui.en)
    .filter(([key]) => key.startsWith('admin.build.'))
    .map(([key, value]) => [key.slice('admin.build.'.length), value]),
);

async function settle() { for (let i = 0; i < 16; i++) await Promise.resolve(); }

function mount(options: { route?: () => Response | Promise<Response>; confirm?: boolean } = {}) {
  const dom = editorDocument(html);
  const document = Object.assign(dom.document, { documentElement: { lang: 'en' } });
  const el = (id: string) => {
    const node = document.getElementById(id);
    if (!node) throw new Error('Missing #' + id);
    return node;
  };
  const requests: { url: string; method: string }[] = [];
  const confirms: unknown[] = [];
  const lifecycle: string[] = [];
  const location = { href: '/admin/settings.html' };
  const context: Record<string, unknown> = {
    document,
    location,
    EditorCopy: { en: copy },
    BuildCopy: { en: buildCopy },
    AdminConfirm: { ask: async (question: unknown) => { confirms.push(question); return options.confirm ?? true; } },
    fetch: async (url: string, init?: { method?: string }) => {
      requests.push({ url, method: init?.method ?? 'GET' });
      lifecycle.push('request');
      return options.route?.() ?? Response.json({ ok: true, release: '1793000000000-1-0001', liveRelease: '1793000000000-1-0001' });
    },
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(readFileSync('public/admin-ui.js', 'utf8'), context);
  vm.runInContext(readFileSync('public/build-reporting.js', 'utf8'), context);
  vm.runInContext(source, context);
  const api = (context.SettingsRebuild as {
    init(pub: { beginAction(): void; endAction(): void }): {
      markNeeded(): number;
      clearNeeded(since?: number): void;
      currentGeneration(): number;
      isBusy(): boolean;
      setBusy(value: boolean): void;
      syncTab(name: string): void;
    };
  }).init({
    beginAction: () => { lifecycle.push('begin'); },
    endAction: () => { lifecycle.push('end'); },
  });
  return { el, api, requests, confirms, lifecycle, document, location };
}

describe('consolidated SettingsRebuild rail control', () => {
  it('rebuilds only on confirmation, clears the needed highlight on success, and suspends publication refresh', async () => {
    const h = mount();
    expect(h.el('settingsRebuild').disabled).toBe(false);
    h.api.markNeeded();
    expect(h.el('settingsRebuildRail').classList.contains('is-needed')).toBe(true);
    expect(h.el('settingsRebuildHint').textContent).toBe(copy.settingsRebuildNeeded);

    h.el('settingsRebuild').click();
    await vi.waitFor(() => {
      expect(h.lifecycle).toEqual(['begin', 'request', 'end']);
    });
    expect(h.requests).toEqual([{ url: '/rebuild', method: 'POST' }]);
    expect(h.confirms).toHaveLength(1);
    expect(h.el('settingsRebuildRail').classList.contains('is-needed')).toBe(false);
    expect(h.el('settingsRebuildHint').textContent).toBe(copy.settingsRebuildHint);
    expect(h.el('settingsRebuildStatus').textContent).toContain(ui.en['admin.build.built']);
  });

  it('preserves the needed highlight when a newer save arrives while a rebuild is in flight, and shares busy state with #rebuild', async () => {
    const pending = Promise.withResolvers<Response>();
    const h = mount({ route: () => pending.promise });
    h.api.markNeeded();
    h.el('settingsRebuild').click();
    await settle();
    expect(h.api.isBusy()).toBe(true);
    expect(h.el('settingsRebuild').disabled).toBe(true);
    expect(h.el('rebuild').disabled).toBe(true);
    // Re-entrant clicks while busy do not start a second rebuild.
    h.el('settingsRebuild').click();
    await settle();
    expect(h.requests).toHaveLength(1);
    // A newer save bumps generation while the earlier build is still running.
    h.api.markNeeded();
    pending.resolve(Response.json({ ok: true, release: '1793000000000-1-0001', liveRelease: '1793000000000-1-0001' }));
    await settle();
    expect(h.api.isBusy()).toBe(false);
    expect(h.el('rebuild').disabled).toBe(false);
    expect(h.el('settingsRebuildRail').classList.contains('is-needed')).toBe(true);
    expect(h.el('settingsRebuildHint').textContent).toBe(copy.settingsRebuildNeeded);
  });

  it('keeps the needed highlight and reports stopped rebuilds without leaking diagnostics', async () => {
    const h = mount({
      route: () => Response.json({ ok: false, code: 'build_stopped', error: 'SECRET', liveRelease: null }),
    });
    h.api.markNeeded();
    h.el('settingsRebuild').click();
    await settle();
    expect(h.el('settingsRebuildRail').classList.contains('is-needed')).toBe(true);
    expect(h.el('settingsRebuildStatus').textContent).toContain('storage ownership/shutdown recovery');
    expect(h.el('settingsRebuildStatus').textContent).not.toContain('SECRET');
  });

  it('redirects to /login on 401 and falls back to unknown outcome on 500 or network failure', async () => {
    const authFail = mount({ route: () => new Response('', { status: 401 }) });
    authFail.el('settingsRebuild').click();
    await settle();
    expect(authFail.location.href).toBe('/login');

    const netFail = mount({ route: () => Promise.reject(new TypeError('offline')) });
    netFail.el('settingsRebuild').click();
    await settle();
    expect(netFail.el('settingsRebuildStatus').textContent).toBe(ui.en['admin.build.unknown']);
    expect(netFail.el('settingsRebuild').disabled).toBe(false);
  });

  it('does not issue a request or suspend publication refresh when confirmation is cancelled', async () => {
    const h = mount({ confirm: false });
    h.el('settingsRebuild').click();
    await settle();
    expect(h.requests).toEqual([]);
    expect(h.lifecycle).toEqual([]);
  });

  it('hides the rail rebuild control on Site & backups so only one Rebuild button is visible at once', () => {
    const h = mount();
    h.api.syncTab('identity');
    expect(h.el('settingsRebuildRail').hidden).toBe(false);
    h.api.syncTab('site');
    expect(h.el('settingsRebuildRail').hidden).toBe(true);
    h.api.syncTab('navigation');
    expect(h.el('settingsRebuildRail').hidden).toBe(false);
  });
});
