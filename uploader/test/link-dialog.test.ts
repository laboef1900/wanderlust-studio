import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { ui } from '../../site/src/i18n/ui.js';
import { EditorEvent, editorDocument, type EditorElement } from './editor-dom-harness.js';

const copy = Object.fromEntries(Object.entries(ui.en)
  .filter(([key]) => key.startsWith('editor.chrome.'))
  .map(([key, value]) => [key.slice('editor.chrome.'.length), value]));

const catalog = {
  locale: 'de', alternateLocale: 'en',
  targets: [
    { id: 'page:about', kind: 'about', title: 'About', path: '/uber-mich/', alternatePath: '/en/about-me/' },
    { id: 'page:contact', kind: 'page', title: 'Kontakt', path: '/kontakt/', alternatePath: null },
  ],
  links: [{ from: '/uber-mich/', to: '/en/about-me/' }],
};
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

interface LinkDialog {
  open(options: { current?: string; locale: string; extraValidate?: (value: string) => string }): Promise<string | null>;
  map(locale: string): Promise<{ from: string; to: string }[]>;
  markdown(cm: unknown, locale: string, notice?: (message: string) => void): Promise<void>;
  wireMarkdown(cm: unknown, locale: string, notice?: (message: string) => void): void;
}
interface LinkDialogFactory {
  create(options: { copy: Record<string, string>; onUnauthed: () => void }): LinkDialog;
  escapeDestination(value: string): string;
  destinationError(value: string): string;
  isEscapedDestination(value: string): boolean;
}

function setup(fetcher?: (url: string, init: RequestInit) => Promise<Response>) {
  const dom = editorDocument('<!doctype html><html><body></body></html>');
  const requests: string[] = [];
  const notices: string[] = [];
  const ctx: Record<string, unknown> = {
    document: dom.document,
    location: { origin: 'https://admin.test' },
    URL,
    AbortController, setTimeout, clearTimeout,
    console,
    RichTextEditor: {
      safeLink: (value: string) => {
        const cleaned = value.replace(/[\u0000-\u0020\u007f-\u009f\s]/g, '');
        if (!cleaned) return false;
        const scheme = /^([a-z][a-z\d+.-]*):/i.exec(cleaned);
        return !scheme || /^(https?|mailto|tel)$/i.test(scheme[1] ?? '');
      },
    },
    AdminConfirm: { prompt: async () => null },
    fetch: async (url: string, init: RequestInit) => {
      requests.push(String(url));
      return fetcher ? fetcher(String(url), init) : response(catalog);
    },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(readFileSync('public/link-dialog.js', 'utf8'), ctx);
  // The script assigns the factory to window; the vm context is that window.
  const factory = ctx.InternalLinkDialog as LinkDialogFactory;
  const api = factory.create({ copy, onUnauthed: () => { ctx.unauthed = true; } });
  const dialog = () => dom.document.getElementById('internalLinkDialog')!;
  const input = () => dialog().querySelector('#internalLinkText') as EditorElement;
  const select = () => dialog().querySelector('#internalLinkTarget') as EditorElement;
  async function finish(value: string, closeValue = 'ok') {
    input().value = value;
    dialog().returnValue = closeValue;
    dialog().close();
    dom.flushDialogEvents();
  }
  return { dom, ctx, factory, api, requests, notices, dialog, input, select, finish };
}

async function ready(h: { api: LinkDialog }) {
  await h.api.map('de');
  await Promise.resolve();
}
async function untilOpen(h: { dom: { document: { getElementById(id: string): { open?: boolean } | null } } }) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (h.dom.document.getElementById('internalLinkDialog')?.open) return;
    await Promise.resolve();
  }
  throw new Error('dialog did not open');
}

function editor(text: string, from = 1, to = 2) {
  let doc = {};
  const history: string[] = [];
  const listeners = new Map<string, Set<() => void>>();
  function change(next: string) {
    history.push(text);
    text = next;
    listeners.get('change')?.forEach(listener => listener());
  }
  return {
    getDoc: () => doc,
    swapDoc() { doc = {}; },
    getValue: () => text,
    setValue: change,
    undo() {
      text = history.pop()!;
      listeners.get('change')?.forEach(listener => listener());
    },
    history,
    listeners,
    on(event: string, listener: () => void) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(listener);
    },
    off(event: string, listener: () => void) {
      const handlers = listeners.get(event)!;
      handlers.delete(listener);
      if (!handlers.size) listeners.delete(event);
    },
    listSelections: () => [{ anchor: { line: 0, ch: from }, head: { line: 0, ch: to } }],
    indexFromPos: (position: { ch: number }) => position.ch,
    posFromIndex: (index: number) => ({ line: 0, ch: index }),
    replaceRange(value: string, start: { ch: number }, end: { ch: number }) {
      change(text.slice(0, start.ch) + value + text.slice(end.ch));
    },
  };
}

const linkAnalysis = { kind: 'link', link: {
  start: 3, end: 11, labelStart: 4, labelEnd: 5,
  destinationStart: 7, destinationEnd: 10, url: '/a/', removalSafe: true,
} };
const actions = [
  { action: 'create', text: '𐐀 x', from: 3, result: { kind: 'text', label: 'Wort' }, value: 'https://e.test/?q=x]', expected: '𐐀 [Wort](https://e.test/?q=x])' },
  { action: 'edit', text: '𐐀 [x](/a/)', from: 4, result: linkAnalysis, value: '/new/', expected: '𐐀 [x](/new/)' },
  { action: 'remove', text: '𐐀 [x](/a/)', from: 4, result: linkAnalysis, value: '', expected: '𐐀 x' },
];

describe('internal link dialog', () => {
  it('loads the catalog, pre-selects the matching page and applies a target path', async () => {
    const h = setup();
    const pending = h.api.open({ current: '/kontakt/', locale: 'de' });
    await ready(h);
    expect(h.dialog().open).toBe(true);
    expect(h.dialog().getAttribute('aria-labelledby')).toBe('internalLinkTitle');
    expect(h.dialog().getAttribute('aria-describedby')).toBe('internalLinkBody');
    expect(h.select().disabled).toBe(false);
    expect(h.select().value).toBe('/kontakt/');
    expect(h.input().value).toBe('/kontakt/');
    await h.finish('/uber-mich/');
    await expect(pending).resolves.toBe('/uber-mich/');
    expect(h.requests).toEqual(['/internal-links?locale=de']);
  });

  it('applies an empty address and reports a failed catalog without blocking free entry', async () => {
    const empty = setup();
    const emptyPending = empty.api.open({ current: '/uber-mich/', locale: 'de' });
    await ready(empty);
    await empty.finish('');
    await expect(emptyPending).resolves.toBe('');

    const failed = setup(async (url) => (url.startsWith('/internal-links?') ? response({ error: 'down' }, 500) : response(catalog)));
    const failedPending = failed.api.open({ current: '', locale: 'de' });
    await failed.api.map('de').catch(() => undefined);
    await Promise.resolve();
    expect(failed.dialog().querySelector('#internalLinkStatus')!.textContent).toBe(copy.linkTargetsFailed);
    await failed.finish('https://e.test/');
    await expect(failedPending).resolves.toBe('https://e.test/');
  });

  it('returns the server map unchanged and exposes safe destination helpers', async () => {
    const h = setup();
    await expect(h.api.map('de')).resolves.toEqual(catalog.links);
    expect(h.factory.escapeDestination('/my page')).toBe('/my%20page');
    expect(h.factory.escapeDestination('/a)b')).toBe('/a\\)b');
    expect(h.factory.escapeDestination('/a|b')).toBe('/a\\|b');
    expect(h.factory.destinationError('a\nb')).toBe('destination-control');
    expect(h.factory.isEscapedDestination('/a%20b')).toBe(true);
    expect(h.factory.isEscapedDestination('/a b')).toBe(false);
    expect(h.factory.isEscapedDestination('/a\\)b')).toBe(true);
  });

  describe.each(actions)('$action', ({ text, from, result, value, expected }) => {
    it.each(['analysis', 'dialog'])('preserves newer edits during %s', async (wait) => {
      const gate = Promise.withResolvers<Response>();
      const h = setup(async url => url === '/internal-links/analyze' ? gate.promise : response(catalog));
      const cm = editor(text, from, from + 1);
      const pending = h.api.markdown(cm, 'de', message => h.notices.push(message));
      if (wait === 'dialog') {
        gate.resolve(response(result));
        await untilOpen(h);
        cm.setValue('replacement');
        await h.finish(value);
      } else {
        cm.replaceRange('prefix\n', { ch: 0 }, { ch: 0 });
        gate.resolve(response(result));
      }
      await pending;
      expect(cm.getValue()).toBe(wait === 'dialog' ? 'replacement' : 'prefix\n' + text);
      expect(cm.history).toEqual([text]);
      expect(cm.listeners.size).toBe(0);
      expect(h.notices).toEqual([copy.linkChanged]);
      if (wait === 'analysis') {
        expect(h.dialog()).toBeNull();
        expect(h.requests).toEqual(['/internal-links/analyze']);
      }
    });

    it.each([false, true])('applies one undoable edit (reversed: %s)', async reversed => {
      let analysis: unknown;
      const h = setup(async (url, init) => {
        if (url !== '/internal-links/analyze') return response(catalog);
        analysis = JSON.parse(String(init.body));
        return response(result);
      });
      const cm = reversed ? editor(text, from + 1, from) : editor(text, from, from + 1);
      const pending = h.api.markdown(cm, 'de');
      await untilOpen(h);
      expect(analysis).toEqual({ bodyMarkdown: text, from, to: from + 1 });
      await h.finish(value);
      await pending;
      expect(cm.getValue()).toBe(expected);
      expect(cm.history).toEqual([text]);
      expect(cm.listeners.size).toBe(0);
      cm.undo();
      expect(cm.getValue()).toBe(text);
    });
  });

  it.each(['undo', 'swap'])('refuses identical bytes after %s while the dialog is open', async kind => {
    const h = setup(async url => url === '/internal-links/analyze' ? response(linkAnalysis) : response(catalog));
    const cm = editor('𐐀 [x](/a/)', 4, 5);
    const pending = h.api.markdown(cm, 'de', message => h.notices.push(message));
    await untilOpen(h);
    if (kind === 'undo') {
      cm.setValue('temporary');
      cm.undo();
    } else cm.swapDoc();
    await h.finish('');
    await pending;
    expect(cm.getValue()).toBe('𐐀 [x](/a/)');
    expect(cm.history).toEqual([]);
    expect(h.notices).toEqual([copy.linkChanged]);
  });

  it('reserves a single decision across analysis, dialog and queued close', async () => {
    const h = setup(async url => url === '/internal-links/analyze' ? response(linkAnalysis) : response(catalog));
    const cm = editor('𐐀 [x](/a/)', 4, 5);
    const other = editor('other');
    const pending = h.api.markdown(cm, 'de');
    await h.api.markdown(other, 'en');
    await untilOpen(h);
    await expect(h.api.open({ current: '/other/', locale: 'en' })).resolves.toBeNull();
    expect(h.input().value).toBe('/a/');
    h.input().value = '/new/';
    h.dialog().returnValue = 'ok';
    h.dialog().close();
    await h.api.markdown(other, 'en');
    h.dom.flushDialogEvents();
    await pending;
    expect(cm.getValue()).toBe('𐐀 [x](/new/)');
    expect(other.history).toEqual([]);
    expect(h.requests).toEqual(['/internal-links/analyze', '/internal-links?locale=de']);
  });

  it.each(['headers', 'body'])('releases both locales after a stalled analysis (%s), not during the dialog', async phase => {
    vi.useFakeTimers();
    try {
      let first = true;
      const h = setup(async (url, init) => {
        if (url !== '/internal-links/analyze') return response(catalog);
        if (!first) return response(linkAnalysis);
        first = false;
        const stalled = new Promise<never>((_, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        });
        if (phase === 'headers') return stalled;
        const res = response({});
        res.json = () => stalled;
        return res;
      });
      const cm = editor('𐐀 [x](/a/)', 4, 5);
      const pending = h.api.markdown(cm, 'de', message => h.notices.push(message));
      await vi.advanceTimersByTimeAsync(15000);
      expect(h.notices).toEqual([copy.linkTimeout]);
      await pending;
      expect(cm.history).toEqual([]);
      expect(cm.listeners.size).toBe(0);
      expect(h.requests).toEqual(['/internal-links/analyze']);
      const other = h.api.open({ locale: 'en' });
      await untilOpen(h);
      await h.finish('', 'cancel');
      await expect(other).resolves.toBeNull();
      const retry = h.api.markdown(cm, 'de');
      await untilOpen(h);
      await vi.advanceTimersByTimeAsync(30000);
      await expect(h.api.open({ locale: 'en' })).resolves.toBeNull();
      await h.finish('/new/');
      await retry;
      expect(cm.getValue()).toBe('𐐀 [x](/new/)');
      expect(cm.history).toEqual(['𐐀 [x](/a/)']);
    } finally { vi.useRealTimers(); }
  });

  it('releases the editor after failed analysis and cancellation', async () => {
    let failed = true;
    const h = setup(async url => url === '/internal-links/analyze'
      ? response(linkAnalysis, failed ? 500 : 200) : response(catalog));
    const cm = editor('𐐀 [x](/a/)', 4, 5);
    await h.api.markdown(cm, 'de', message => h.notices.push(message));
    expect(h.notices).toEqual([copy.linkEditInSource]);
    expect(cm.listeners.size).toBe(0);
    failed = false;
    const retry = h.api.markdown(cm, 'de');
    await untilOpen(h);
    await h.finish('', 'cancel');
    await retry;
    expect(cm.listeners.size).toBe(0);
    expect(cm.history).toEqual([]);
  });

  it.each([200, 500])('ignores a previous catalog after reopening (%s)', async status => {
    const gate = Promise.withResolvers<Response>();
    const h = setup(async url => url.endsWith('de') ? gate.promise : response({ targets: [] }));
    const first = h.api.open({ locale: 'de', current: '/kontakt/' });
    await h.finish('', 'cancel');
    await first;
    const second = h.api.open({ locale: 'en', current: '/other/' });
    await h.api.map('en');
    gate.resolve(response(catalog, status));
    await h.api.map('de').catch(() => undefined);
    expect(h.select().querySelectorAll('option')).toHaveLength(1);
    expect(h.dialog().querySelector('#internalLinkStatus')!.textContent).toBe('');
    await h.finish('', 'cancel');
    await second;
  });

  it('refuses without a selection and never edits', async () => {
    const h = setup();
    const cm = {
      getValue: () => 'text',
      listSelections: () => [{ anchor: { line: 0, ch: 2 }, head: { line: 0, ch: 2 } }],
      indexFromPos: (position: { ch: number }) => position.ch,
      posFromIndex: (index: number) => ({ line: 0, ch: index }),
      replaceRange() { throw new Error('must not edit'); },
    };
    await h.api.markdown(cm, 'de', (message) => h.notices.push(message));
    expect(h.notices).toEqual([copy.linkSelectText]);
    expect(h.requests).toEqual([]);
    expect(h.dom.document.getElementById('internalLinkDialog')).toBeNull();
  });

  it('removes a link only when the server proves it safe, preserving the raw label', async () => {
    const manifest: Record<string, { kind: string; link?: Record<string, unknown> }> = {
      '[x](/a/)': { kind: 'link', link: { start: 0, end: 9, labelStart: 1, labelEnd: 2, destinationStart: 4, destinationEnd: 6, url: '/a/', removalSafe: true } },
    };
    const h = setup(async (url, init) => {
      if (url !== '/internal-links/analyze') return response(catalog);
      const { bodyMarkdown } = JSON.parse(String(init.body)) as { bodyMarkdown: string };
      return response(manifest[bodyMarkdown] ?? { kind: 'text', label: 'Wort' });
    });
    // The same selection can have different removal permissions.
    const safe = editor('[x](/a/)');
    const removal = h.api.markdown(safe, 'de', (message) => h.notices.push(message));
    await ready(h);
    await untilOpen(h);
    await h.finish('');
    await removal;
    expect(safe.getValue()).toBe('x');

    manifest['[x](/a/)']!.link!.removalSafe = false;
    const unsafe = editor('[x](/a/)');
    const refused = h.api.markdown(unsafe, 'de', (message) => h.notices.push(message));
    await ready(h);
    await untilOpen(h);
    await h.finish('');
    await refused;
    expect(unsafe.getValue()).toBe('[x](/a/)');
    expect(h.notices).toContain(copy.linkEditInSource);
  });

  it('keeps titles, table structure and an unchanged URL byte-identical', async () => {
    const bodies: Record<string, { kind: string; link?: Record<string, unknown> }> = {
      '[x](/a/ "About")': { kind: 'link', link: { start: 0, end: 16, labelStart: 1, labelEnd: 2, destinationStart: 4, destinationEnd: 7, url: '/a/', removalSafe: true } },
      '| a |\n| - |\n| [x](/a/) | y |': { kind: 'link', link: { start: 14, end: 22, labelStart: 15, labelEnd: 16, destinationStart: 18, destinationEnd: 21, url: '/a/', removalSafe: true } },
    };
    const h = setup(async (url, init) => {
      if (url !== '/internal-links/analyze') return response(catalog);
      const { bodyMarkdown } = JSON.parse(String(init.body)) as { bodyMarkdown: string };
      return response(bodies[bodyMarkdown] ?? { kind: 'text', label: 'Wort' });
    });
    const titled = editor('[x](/a/ "About")', 1, 2);
    const titlePending = h.api.markdown(titled, 'de');
    await ready(h);
    await untilOpen(h);
    await h.finish('/neu/');
    await titlePending;
    expect(titled.getValue()).toBe('[x](/neu/ "About")');

    const table = editor('| a |\n| - |\n| [x](/a/) | y |', 15, 16);
    const tablePending = h.api.markdown(table, 'de');
    await ready(h);
    await untilOpen(h);
    await h.finish('/neu/');
    await tablePending;
    expect(table.getValue()).toBe('| a |\n| - |\n| [x](/neu/) | y |');

    const unchanged = editor('[x](/a/ "About")', 1, 2);
    const noop = h.api.markdown(unchanged, 'de');
    await ready(h);
    await untilOpen(h);
    await h.finish('/a/');
    await noop;
    expect(unchanged.getValue()).toBe('[x](/a/ "About")');
  });

  it('refuses inline code, multiple ranges and keeps an invalid destination open', async () => {
    const h = setup(async (url, init) => {
      if (url !== '/internal-links/analyze') return response(catalog);
      const { bodyMarkdown } = JSON.parse(String(init.body)) as { bodyMarkdown: string };
      return response(bodyMarkdown === '`x`' ? { kind: 'inlineCode' } : { kind: 'text', label: 'Wort' });
    });
    const inline = editor('`x`');
    await h.api.markdown(inline, 'de', (message) => h.notices.push(message));
    expect(inline.listeners.size).toBe(0);
    expect(h.notices).toContain(copy.linkEditInSource);

    const multi = { ...inline, listSelections: () => [
      { anchor: { line: 0, ch: 0 }, head: { line: 0, ch: 1 } },
      { anchor: { line: 0, ch: 2 }, head: { line: 0, ch: 3 } },
    ] };
    const before = h.requests.length;
    await h.api.markdown(multi, 'de', (message) => h.notices.push(message));
    expect(h.notices).toContain(copy.linkSelectText);
    expect(h.requests).toHaveLength(before);

    const pending = h.api.open({ current: '', locale: 'de', extraValidate: () => 'bad' });
    await ready(h);
    h.input().value = 'https://e.test/';
    h.input().dispatchEvent(new EditorEvent('keydown', { key: 'Enter' }));
    h.dom.flushDialogEvents();
    expect(h.dialog().open).toBe(true);
    expect(h.dialog().querySelector('#internalLinkError')!.textContent).toBe('bad');
    await h.finish('', 'cancel');
    await expect(pending).resolves.toBeNull();
  });

  it('evicts a rejected catalog and retries on the next call', async () => {
    let calls = 0;
    const h = setup(async (url) => {
      if (url !== '/internal-links?locale=de') return response(catalog);
      calls++;
      return calls === 1 ? response({ error: 'down' }, 500) : response(catalog);
    });
    await expect(h.api.map('de')).rejects.toThrow('link targets failed');
    await expect(h.api.map('de')).resolves.toEqual(catalog.links);
    expect(calls).toBe(2);
  });

  it('closes on Enter and cancels without applying', async () => {
    const h = setup();
    const entered = h.api.open({ current: '', locale: 'de' });
    await ready(h);
    h.input().value = '/my page';
    h.input().dispatchEvent(new EditorEvent('keydown', { key: 'Enter' }));
    h.dom.flushDialogEvents();
    await expect(entered).resolves.toBe('/my page');
    expect(h.dialog().open).toBe(false);

    const cancelled = h.api.open({ current: '/kontakt/', locale: 'de' });
    await ready(h);
    await h.finish('', 'cancel');
    await expect(cancelled).resolves.toBeNull();
  });

  it('wires exactly one Markdown shortcut binding', () => {
    const h = setup();
    const maps: Record<string, unknown>[] = [];
    const cm = { addKeyMap(map: Record<string, unknown>) { maps.push(map); } };
    h.api.wireMarkdown(cm, 'de', () => {});
    expect(maps).toHaveLength(1);
    expect(maps[0]!['Cmd-K']).toBeTypeOf('function');
    expect(maps[0]!['Ctrl-K']).toBeTypeOf('function');

    const fallback: { listeners: ((event: EditorEvent) => void)[] } = { listeners: [] };
    const fallbackCm = { getInputField: () => ({ addEventListener: (_type: string, listener: (event: EditorEvent) => void) => fallback.listeners.push(listener) }) };
    h.api.wireMarkdown(fallbackCm, 'de', () => {});
    expect(fallback.listeners).toHaveLength(1);
  });
});
