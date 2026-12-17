import { randomUUID, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setImmediate as nextTurn } from 'node:timers/promises';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { editorDocument } from './editor-dom-harness.js';

interface Attempt { saveId: string; expectedOwnerId: string; resource: string; generation: number; sentPayload: Record<string, unknown> }
interface Recovery {
  initialize(owner: string): boolean; observeOwner(owner: string | null): void; ownerEpoch(): number; resumeOwner(owner: string, epoch: number): boolean;
  save(payload: object, generation: number): Promise<boolean>; probe(): Promise<boolean>;
  exportState(): { attempts: Attempt[]; createKey: string }; restore(state: unknown): boolean; unresolved(): boolean;
  settled(): boolean; pageDecisionReady(): boolean;
}
interface Guard { initialize(owner: string): boolean; markDirty(): void; markClean(generation?: number): void;
  snapshot(): number; isDirty(): boolean; stashNow(): boolean; tryRestore(): { recovery: unknown; key: string; raw: string } | null;
  adopt(stash: unknown): boolean; freshContext(): void; redirectToLogin(): void }
function storage() {
  const map = new Map<string, string>();
  return { map, get length() { return map.size; }, key: (i: number) => [...map.keys()][i] ?? null,
    getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => { map.set(key, value); }, removeItem: (key: string) => { map.delete(key); } };
}
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const languageUpdatedAt = '2026-10-01T00:05:00.000Z';
type Payload = { de: Record<string, string>; en: Record<string, string> };
type Describe = (version: Payload) => { label: string; value: string }[];
function fixture(options: { owner?: string; kind?: 'posts' | 'pages'; resource?: string; storage?: ReturnType<typeof storage>; describe?: Describe } = {}) {
  const owner = options.owner ?? randomUUID(); const kind = options.kind ?? 'posts';
  let resource = options.resource ?? ''; let base: string | null = resource ? '2026-10-01T00:00:00.000Z' : null;
  let payload: Payload = { de: { title: 'Local' }, en: { title: 'English' } };
  const local = options.storage ?? storage(); const dom = editorDocument('<main></main>');
  const calls: { url: string; init?: RequestInit }[] = [];
  let handle: (url: string, init?: RequestInit) => Promise<Response> = async () => response({}, 404);
  const context: Record<string, unknown> = { document: dom.document, crypto: webcrypto, structuredClone, AbortController,
    setTimeout: () => 0, clearTimeout() {}, localStorage: local, sessionStorage: storage(),
    location: { pathname: '/admin/editor.html', search: '', href: '' }, addEventListener: dom.document.addEventListener,
    fetch: (url: string, init?: RequestInit) => { calls.push({ url, init }); return handle(url, init); } };
  context.window = context; vm.createContext(context);
  vm.runInContext(readFileSync('public/admin-ui.js', 'utf8'), context);
  vm.runInContext(readFileSync('public/draft-guard.js', 'utf8'), context);
  vm.runInContext(readFileSync('public/write-recovery.js', 'utf8'), context);
  let recovery: Recovery;
  const guard = (context.DraftGuard as { createDraftGuard(options: object): Guard }).createDraftGuard({
    resource: kind === 'pages' ? 'page:about' : resource ? `post:${resource}` : 'post:new',
    collect: () => payload, recovery: () => recovery?.exportState(),
  });
  const adoptions: unknown[] = [];
  recovery = (context.WriteRecovery as { create(options: object): Recovery }).create({ kind, guard,
    copy: new Proxy({}, { get: (_target, key) => String(key) }), resourceId: () => resource, base: () => base,
    editableLocales: () => ['de', 'en'],
    collect: () => payload, restoreBase: (value: string | null) => { base = value; }, error() {},
    adopt: async (saved: { translationKey?: string; updatedAt: string }) => { adoptions.push(saved); resource = saved.translationKey ?? resource; base = saved.updatedAt; },
    useStored: async () => {},
    ...(options.describe ? { describe: options.describe } : {}),
  });
  recovery.initialize(owner);
  return { owner, recovery, guard, local, calls, adoptions, dom, context,
    handle: (fn: typeof handle) => { handle = fn; }, edit: (title: string) => { payload = { ...payload, de: { title } }; guard.markDirty(); },
    setPayload: (value: Payload) => { payload = value; guard.markDirty(); },
    save: (version = languageUpdatedAt) => recovery.save(kind === 'pages' ? { ...payload, languageUpdatedAt: version } : payload, guard.snapshot()),
    setBase: (value: string | null) => { base = value; } };
}

describe('write outcome reconciliation', () => {
  it('recognizes a lost create response without replay and keeps edits typed after sending dirty', async () => {
    const f = fixture(); f.edit('Sent');
    let sent: Record<string, unknown> = {};
    f.handle(async (_url, init) => {
      if (init?.method === 'POST') { sent = JSON.parse(String(init.body)); f.edit('Newer'); throw new Error('response dropped'); }
      return response({ ...sent, ownerUserId: f.owner, lastSaveId: sent.saveId, updatedAt: '2026-10-02T00:00:00.000Z' });
    });
    expect(await f.save()).toBe(true);
    expect(f.calls.map(c => c.init?.method ?? 'GET')).toEqual(['POST', 'GET']);
    expect(f.guard.isDirty()).toBe(true);
    expect(f.local.map.size).toBeGreaterThan(0);
    expect(JSON.stringify([...f.local.map.values()])).toContain('Newer');
  });
  it('does not clean edits typed before a normal acknowledgement arrives', async () => {
    const f = fixture(); f.edit('Sent');
    f.handle(async (_url, init) => {
      const sent = JSON.parse(String(init?.body));
      f.edit('Newer before acknowledgement');
      return response({ ...sent, ownerUserId: f.owner, updatedAt: '2026-10-02T00:00:00.000Z' });
    });
    expect(await f.save()).toBe(true);
    expect(f.calls).toHaveLength(1);
    expect(f.guard.isDirty()).toBe(true);
    expect(JSON.stringify([...f.local.map.values()])).toContain('Newer before acknowledgement');
  });
  it('permits only manual Check again after unavailable reconciliation, not another write', async () => {
    const f = fixture(); f.edit('Local');
    f.handle(async (_url, init) => {
      if (init?.method === 'POST') throw new Error('Lost response');
      return response({ error: 'unavailable' }, 503);
    });
    expect(await f.save()).toBe(false); expect(f.calls).toHaveLength(2);
    f.edit('Newer local'); expect(await f.save()).toBe(false);
    expect(f.calls).toHaveLength(2);
    f.handle(async (_url, init) => init?.method === 'POST'
      ? response({ ...JSON.parse(String(init.body)), ownerUserId: f.owner, updatedAt: '2026-10-02T00:00:00.000Z' })
      : response({}, 404));
    expect(await f.recovery.probe()).toBe(false);
    expect(await f.save()).toBe(true);
    expect(f.calls.map(call => call.init?.method ?? 'GET')).toEqual(['POST', 'GET', 'GET', 'POST']);
  });
  // A probe without any unresolved attempt (e.g. right after restoring a draft) has
  // nothing that "may still be running"; only a real pending attempt says so.
  it.each([
    { pending: false, stored: 'same', expected: '' },
    { pending: false, stored: 'missing', expected: '' },
    { pending: true, stored: 'same', expected: 'writeNotVisible' },
    { pending: true, stored: 'missing', expected: 'writeNotVisible' },
  ] as const)('reports a pending attempt only when one exists (pending: $pending, stored: $stored)', async ({ pending, stored, expected }) => {
    const f = fixture({ resource: 'tk1' }); f.edit('Local');
    const read = () => stored === 'missing' ? response({}, 404)
      : response({ translationKey: 'tk1', de: {}, en: {}, ownerUserId: f.owner, lastSaveId: null, updatedAt: '2026-10-01T00:00:00.000Z' });
    f.handle(async (_url, init) => { if (init?.method === 'PUT') throw new Error('Lost response'); return read(); });
    if (pending) expect(await f.save()).toBe(false);
    else expect(await f.recovery.probe()).toBe(false);
    const box = f.dom.document.querySelector('.write-recovery')!;
    expect(box.querySelector('p')!.textContent).toBe(expected);
    expect(box.hidden).toBe(!pending);
    expect(f.recovery.unresolved()).toBe(false);
  });
  it('reports an unconfirmed version while a probe is unavailable or a comparison is open', async () => {
    const f = fixture({ resource: 'tk1' }); f.edit('Local');
    f.handle(async (_url, init) => { if (init?.method === 'PUT') throw new Error('Lost response'); return response({}, 503); });
    expect(await f.save()).toBe(false);
    expect(f.recovery.unresolved()).toBe(true);
    f.handle(async () => response({ translationKey: 'tk1', de: {}, en: {}, ownerUserId: f.owner, lastSaveId: null, updatedAt: '2026-10-05T00:00:00.000Z' }));
    expect(await f.recovery.probe()).toBe(false);
    expect(f.recovery.unresolved()).toBe(true);
  });
  it('retains an earlier attempt after a 404 and recognizes its late commit during a later 409 probe', async () => {
    const f = fixture(); f.edit('First');
    let original: Record<string, unknown> = {}; let writes = 0; let reads = 0;
    f.handle(async (_url, init) => {
      if (init?.method === 'POST') {
        writes++; if (writes === 1) { original = JSON.parse(String(init.body)); throw new Error('disconnected'); }
        return response({ code: 'already_exists' }, 409);
      }
      if (++reads === 1) return response({}, 404);
      return response({ ...original, ownerUserId: f.owner, lastSaveId: original.saveId, updatedAt: '2026-10-02T00:00:00.000Z' });
    });
    expect(await f.save()).toBe(false);
    const key = f.recovery.exportState().createKey;
    f.edit('Second'); expect(await f.save()).toBe(false);
    expect(writes).toBe(2); expect(reads).toBe(2);
    expect(f.guard.isDirty()).toBe(true);
    const sent = f.calls.filter(c => c.init?.method === 'POST').map(c => JSON.parse(String(c.init?.body)));
    expect(sent.map(p => p.translationKey)).toEqual([key, key]);
    expect(sent[0].saveId).not.toBe(sent[1].saveId);
    const retained = JSON.parse([...f.local.map.values()][0]!);
    expect(retained.payload.de.title).toBe('Second');
    expect(retained.recovery.attempts.map((attempt: Attempt) => attempt.saveId)).toEqual([sent[1].saveId]);
    const panel = f.dom.document.querySelector('.write-recovery')!;
    expect(panel.hidden).toBe(false);
    expect(panel.querySelector('p')!.textContent).toBe('writeAttemptsOne');
  });
  it.each(['normal', 'probe'] as const)('never adopts an acknowledgement belonging to another account (%s)', async mode => {
    const f = fixture(); f.edit('A private draft'); const other = randomUUID();
    f.handle(async (_url, init) => {
      const attempt = f.recovery.exportState().attempts[0]!;
      if (init?.method === 'POST' && mode === 'probe') throw new Error('dropped');
      return response({ ...attempt.sentPayload, translationKey: attempt.resource, ownerUserId: other,
        saveId: attempt.saveId, lastSaveId: attempt.saveId, updatedAt: '2026-10-02T00:00:00.000Z' });
    });
    expect(await f.save()).toBe(false); expect(f.adoptions).toEqual([]); expect(f.guard.isDirty()).toBe(true);
    expect(await f.save()).toBe(false); expect(f.calls.filter(c => c.init?.method === 'POST')).toHaveLength(1);
    expect(f.recovery.resumeOwner(other, f.recovery.ownerEpoch())).toBe(false);
    expect(f.recovery.resumeOwner(f.owner, f.recovery.ownerEpoch())).toBe(true);
    expect([...f.local.map.keys()].every(key => key.includes(f.owner))).toBe(true);
  });
  it('does not adopt a late A response after detecting B, even when the response itself names A', async () => {
    const f = fixture(); f.edit('A');
    f.handle(async () => {
      const attempt = f.recovery.exportState().attempts[0]!;
      f.recovery.observeOwner(randomUUID());
      return response({ ...attempt.sentPayload, ownerUserId: f.owner, saveId: attempt.saveId, updatedAt: '2026-10-02T00:00:00.000Z' });
    });
    expect(await f.save()).toBe(false); expect(f.adoptions).toEqual([]); expect(f.guard.isDirty()).toBe(true);
    expect(f.calls).toHaveLength(1);
    expect(f.recovery.exportState().attempts[0]).toMatchObject({
      acknowledgement: { ownerUserId: f.owner, saved: { updatedAt: '2026-10-02T00:00:00.000Z' } },
    });
    expect([...f.local.map.values()].some(raw => raw.includes('acknowledgement'))).toBe(true);
  });
  it('keeps both local text and foreign stored content visible without assigning its token', async () => {
    const f = fixture({ resource: randomUUID() }); f.edit('Local unsaved');
    f.handle(async (_url, init) => init?.method === 'PUT' ? response({ code: 'conflict' }, 409)
      : response({ translationKey: f.recovery.exportState().attempts[0]!.resource, ownerUserId: f.owner, lastSaveId: null,
        updatedAt: '2026-10-03T00:00:00.000Z', de: { title: 'Another writer' }, en: {} }));
    expect(await f.save()).toBe(false); expect(f.guard.isDirty()).toBe(true); expect(f.adoptions).toEqual([]);
    const comparison = f.dom.document.querySelector('details')!;
    expect(comparison.hidden).toBe(false);
    expect(comparison.textContent).toContain('Local unsaved'); expect(comparison.textContent).toContain('Another writer');
    // Without a `describe` reading there is no field table: the choices and
    // the technical JSON (both versions) are what the author gets.
    expect(comparison.querySelector('table')).toBeNull();
    expect(comparison.querySelectorAll('button').map(button => button.textContent)).toEqual(['writeUseStored', 'writeRebase', 'writeKeepEditing']);
    expect(comparison.querySelector('details')!.querySelectorAll('pre')).toHaveLength(2);
    expect(await f.save()).toBe(false); expect(f.calls).toHaveLength(2);
  });
  it('compares the stored version field by field, in words, with the choices first and the JSON last', async () => {
    const localBody = ['Erster Absatz bleibt gleich.', 'Wir fuhren nach Brașov und blieben zwei Nächte. ' + 'x'.repeat(220), 'Schluss.'].join('\n');
    const storedBody = ['Erster Absatz bleibt gleich.', 'Wir fuhren nach Kronstadt und blieben zwei Nächte. ' + 'x'.repeat(220), 'Schluss.'].join('\n');
    const describe: Describe = (version) => [
      { label: 'Title (DE)', value: version.de?.title ?? '' },
      { label: 'Body (DE)', value: version.de?.body ?? '' },
      { label: 'Title (EN)', value: version.en?.title ?? '' },
    ];
    const f = fixture({ resource: randomUUID(), describe });
    f.setPayload({ de: { title: 'Local', body: localBody }, en: { title: 'English' } });
    f.handle(async (_url, init) => init?.method === 'PUT' ? response({ code: 'conflict' }, 409)
      : response({ translationKey: f.recovery.exportState().attempts[0]!.resource, ownerUserId: f.owner, lastSaveId: null,
        updatedAt: '2026-10-03T00:00:00.000Z', de: { title: 'Another writer', body: storedBody }, en: { title: 'English' } }));
    expect(await f.save()).toBe(false);
    const section = f.dom.document.querySelector('.write-recovery')!;
    const comparison = section.querySelector('details')!;
    expect(comparison.hidden).toBe(false);
    // Order inside the disclosure: summary, the three choices, the table, then Technical details.
    const parts = comparison.children.map(child => child.tagName + (child.classList.contains('actions') ? '.actions' : ''));
    expect(parts.indexOf('DIV.actions')).toBeLessThan(parts.indexOf('TABLE'));
    expect(parts.indexOf('TABLE')).toBeLessThan(parts.lastIndexOf('DETAILS'));
    expect(comparison.querySelector('.actions')!.querySelectorAll('button').map(button => button.textContent))
      .toEqual(['writeUseStored', 'writeRebase', 'writeKeepEditing']);
    // The unresolved save attempt is said in words above the table.
    expect(comparison.querySelector('p')!.textContent).toBe('writeAttemptsOne');
    // Only the fields that differ, as Yours / Stored; the equal EN title is not listed.
    const table = comparison.querySelector('table')!;
    expect(table.hidden).toBe(false);
    expect(table.querySelector('thead')!.querySelectorAll('th').map(cell => cell.textContent)).toEqual(['writeCompareField', 'writeCompareMine', 'writeCompareStored']);
    const rows = table.querySelector('tbody')!.querySelectorAll('tr').map(row => row.children.map(cell => cell.textContent));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual(['Title (DE)', 'Local', 'Another writer']);
    // A long body shows its first differing line on each side, never the whole text.
    expect(rows[1]![0]).toBe('Body (DE)');
    expect(rows[1]![1]).toContain('Brașov'); expect(rows[1]![1]).not.toContain('Kronstadt');
    expect(rows[1]![2]).toContain('Kronstadt'); expect(rows[1]![2]).not.toContain('Brașov');
    expect(rows[1]![1]).toContain('(' + localBody.length + ' characters)');
    expect(rows[1]![2]).toContain('(' + storedBody.length + ' characters)');
    expect(rows[1]![1]).not.toContain('Schluss.'); expect(rows[1]![1]).not.toContain('Erster Absatz');
    // The raw JSON of both versions stays available under Technical details.
    const technical = comparison.querySelector('details')!;
    expect(technical.querySelector('summary')!.textContent).toBe('writeTechnical');
    expect(technical.querySelectorAll('pre').map(pre => pre.textContent).join('\n')).toContain(JSON.stringify(storedBody));
    // A later edit re-reads the fields: once the titles agree, that row disappears.
    f.setPayload({ de: { title: 'Another writer', body: localBody }, en: { title: 'English' } });
    f.dom.document.querySelector('main')!.fire('input');
    expect(table.querySelector('tbody')!.querySelectorAll('tr').map(row => row.children[0]!.textContent)).toEqual(['Body (DE)']);
  });
  it('compares an older narrow receipt even after accepting a subsequent bilingual Save', async () => {
    const f = fixture({ kind: 'pages', resource: 'contact' });
    const base = '2026-10-01T00:00:00.000Z';
    const page = { key: 'contact', ownerUserId: f.owner, de: { title: 'Local' }, en: { title: 'English' } };
    const earlier = {
      resource: page.key, expectedOwnerId: f.owner, generation: 0, saveId: randomUUID(), baseUpdatedAt: base,
      sentPayload: { de: page.de, updatedAt: base, languageUpdatedAt: '2026-10-01T00:01:00.000Z' },
    };
    expect(f.recovery.restore({ ...f.recovery.exportState(), attempts: [earlier] })).toBe(true);
    f.handle(async () => response({ ...page, updatedAt: base, lastSaveId: null }));
    await f.recovery.probe();
    f.edit('Bilingual');
    f.handle(async (_url, init) => response({ saveId: JSON.parse(String(init?.body)).saveId, ownerUserId: f.owner,
      saved: { ...page, de: { title: 'Bilingual' }, updatedAt: '2026-10-01T00:06:00.000Z' } }));
    expect(await f.save()).toBe(true);
    expect(f.guard.isDirty()).toBe(false);
    f.edit('Keep this edit');
    f.handle(async () => response({ ...page, lastSaveId: earlier.saveId, updatedAt: '2026-10-01T00:04:00.000Z' }));
    expect(await f.recovery.probe()).toBe(false);
    expect(f.adoptions).toHaveLength(1);
    expect(f.recovery.exportState()).toMatchObject({ attempts: [earlier], baseUpdatedAt: '2026-10-01T00:06:00.000Z' });
    expect(f.dom.document.querySelector('.write-recovery')!.querySelector('details')!.hidden).toBe(false);
    expect(f.guard.isDirty()).toBe(true);
    expect(await f.save()).toBe(false);
    expect(f.calls.map(c => c.init?.method ?? 'GET')).toEqual(['GET', 'PUT', 'GET']);
  });

  describe.each(['direct', 'probe'])('legacy page coverage on %s receipt', mode => {
    const sent = {
      de: { title: 'Kontakt', slug: 'kontakt', bodyMarkdown: 'Hallo', images: {} },
      en: { title: 'Contact', slug: 'contact', bodyMarkdown: 'Hello', images: { photo: { width: 30, height: 40, alt: 'Harbour' } } },
    };
    const stored = {
      de: { ...sent.de, publishedAt: languageUpdatedAt },
      en: { images: { photo: { alt: 'Harbour', height: 40, width: 30 } }, bodyMarkdown: 'Hello', slug: 'contact', title: 'Contact', publishedAt: null },
    };
    function receipt(en: object) {
      const f = fixture({ kind: 'pages', resource: 'contact' });
      f.edit('Kontakt');
      f.handle(async (_url, init) => {
        if (mode === 'probe' && init?.method) throw new Error('lost response');
        const saveId = f.recovery.exportState().attempts[0]!.saveId;
        const saved = { key: 'contact', updatedAt: '2026-10-02T00:00:00.000Z', de: stored.de, en };
        // A version in the response cannot upgrade an older request.
        return response(init?.method
          ? { ownerUserId: f.owner, languageUpdatedAt, saveId, saved }
          : { ...saved, ownerUserId: f.owner, languageUpdatedAt, lastSaveId: saveId });
      });
      return f;
    }
    it('accepts identical editable rows regardless of JSON order and publication dates', async () => {
      const f = receipt(stored.en);
      expect(await f.recovery.save(sent, f.guard.snapshot())).toBe(true);
      expect(f.adoptions).toHaveLength(1);
      expect(f.guard.isDirty()).toBe(false);
      expect(f.local.map.size).toBe(0);
    });
    it.each([
      { field: 'images', change: { images: { photo: { ...sent.en.images.photo, alt: 'Beach' } } }, token: undefined },
      { field: 'title', change: { title: 'Previous heading' }, token: null },
      { field: 'slug', change: { slug: 'old' }, token: 123 },
      { field: 'body', change: { bodyMarkdown: 'Old body' }, token: '2026-10-01T00:05:00Z' },
      { field: 'invalid date', change: { bodyMarkdown: 'Old body' }, token: '2026-02-30T00:05:00.000Z' },
      { field: 'extended year', change: { bodyMarkdown: 'Old body' }, token: '-000001-10-01T00:05:00.000Z' },
    ])('keeps the attempted content and offers comparison on $field mismatch', async ({ change, token }) => {
      const f = receipt({ ...stored.en, ...change });
      const payload = token === undefined ? sent : { ...sent, languageUpdatedAt: token };
      expect(await f.recovery.save(payload, f.guard.snapshot())).toBe(false);
      expect(f.adoptions).toEqual([]);
      expect(f.guard.isDirty()).toBe(true);
      expect(f.guard.tryRestore()?.recovery).toMatchObject({ attempts: [{ sentPayload: payload }] });
      expect(f.dom.document.querySelector('.write-recovery')!.querySelector('details')!.hidden).toBe(false);
      expect(await f.save()).toBe(false);
      expect(f.calls.map(c => c.init?.method ?? 'GET')).toEqual(mode === 'direct' ? ['PUT'] : ['PUT', 'GET']);
    });
  });
  it.each(['pages', 'posts'] as const)('retains earlier %s evidence after an acknowledged later save and recheck', async kind => {
    const f = fixture({ kind, resource: 'example' });
    const next = '2026-10-02T00:00:00.000Z';
    const same = '2026-10-01T00:00:00.000Z';
    const page = { key: 'example', translationKey: 'example', ownerUserId: f.owner, de: {}, en: {} };
    let writes = 0;
    f.handle(async (_url, init) => {
      if (init?.method !== 'PUT') return response({ ...page, updatedAt: writes === 1 ? same : next, lastSaveId: null });
      if (++writes === 1) return response({}, 500);
      return response({ ...page, saveId: JSON.parse(String(init.body)).saveId, updatedAt: next });
    });
    f.edit('First');
    expect(await f.save()).toBe(false);
    const retained = f.recovery.exportState().attempts;
    expect(retained).toHaveLength(1);
    if (kind === 'pages') expect(f.recovery.pageDecisionReady()).toBe(false);
    f.edit('Second');
    expect(await f.save()).toBe(true);
    await f.recovery.probe();
    expect(f.recovery.exportState().attempts).toEqual(retained);
    expect(f.recovery.settled()).toBe(false);
    if (kind === 'pages') expect(f.recovery.pageDecisionReady()).toBe(true);
    expect(f.calls.map(call => call.init?.method ?? 'GET')).toEqual(['PUT', 'GET', 'PUT', 'GET']);
  });
  it('retains the last durable page evidence if storage fills during a superseding save', async () => {
    const f = fixture({ kind: 'pages', resource: 'contact' });
    const page = { key: 'contact', ownerUserId: f.owner, de: {}, en: {} };
    let writes = 0;
    f.handle(async (_url, init) => {
      if (init?.method !== 'PUT') return response({ ...page, updatedAt: '2026-10-01T00:00:00.000Z', lastSaveId: null });
      if (++writes === 1) return response({}, 500);
      f.local.setItem = () => { throw new Error('quota'); };
      return response({ ...page, saveId: JSON.parse(String(init.body)).saveId, updatedAt: '2026-10-02T00:00:00.000Z' });
    });
    f.edit('First'); await f.save();
    const first = f.recovery.exportState().attempts[0]!;
    f.edit('Second');
    expect(await f.save()).toBe(true);
    expect(f.guard.tryRestore()?.recovery).toMatchObject({ attempts: expect.arrayContaining([first]) });
    expect(f.recovery.pageDecisionReady()).toBe(true);
  });
  it('sends explicit null for initial generic-page preparation and never borrows a loaded base on restore', async () => {
    const f = fixture({ kind: 'pages', resource: 'about' }); f.setBase(null); f.edit('First page');
    f.handle(async () => response({}, 400)); await f.save();
    expect(JSON.parse(String(f.calls[0]!.init?.body)).updatedAt).toBeNull();
    const state = f.recovery.exportState();
    expect(f.recovery.restore({ ...state, expectedOwnerId: f.owner, kind: 'pages', resource: 'about', baseUpdatedAt: 'invalid' })).toBe(false);
  });
});

describe('scoped draft recovery', () => {
  it('leaves a Story paused after a stuck sign-in check and resumes only on explicit retry', async () => {
    const f = fixture({ resource: 'tk1' });
    f.edit('Keep this draft');
    f.recovery.observeOwner(null);
    const original = [...f.local.map];
    const resume = f.dom.document.querySelectorAll('button').find(button => button.textContent === 'writeResume')!;
    let expire!: () => void;
    f.context.setTimeout = (callback: () => void) => { expire = callback; return 1; };
    f.handle(async (_url, init) => new Promise<never>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    }));
    resume.click(); await nextTurn();
    expect(resume.disabled).toBe(true);
    expire(); await nextTurn();
    expect(resume.disabled).toBe(false);
    expect(f.recovery.unresolved()).toBe(true);
    expect([...f.local.map]).toEqual(original);
    expect(f.calls.map(c => c.url)).toEqual(['/auth/me']);
    f.handle(async url => url === '/auth/me' ? response({ userId: f.owner }) : response({
      translationKey: 'tk1', ownerUserId: f.owner, updatedAt: '2026-10-01T00:00:00.000Z', lastSaveId: null, de: {}, en: {},
    }));
    resume.click(); await nextTurn();
    expect(f.recovery.unresolved()).toBe(false);
    expect(f.guard.isDirty()).toBe(true);
    expect(f.calls.map(c => c.url)).toEqual(['/auth/me', '/auth/me', '/posts/tk1']);
  });

  it.each(['401', 'other owner'])('pauses a pristine page on focus (%s) without masking the offered draft', async reason => {
    const original = fixture({ kind: 'pages', resource: 'about' });
    original.edit('Recover this heading');
    original.guard.stashNow();
    const retained = [...original.local.map.entries()];
    const page = () => fixture({ kind: 'pages', resource: 'about', owner: original.owner, storage: original.local });
    const current = page();
    const offered = current.guard.tryRestore();
    current.handle(async () => reason === '401' ? response({}, 401) : response({ userId: randomUUID() }));
    current.dom.document.querySelector('main')!.fire('focus');
    const settled = Promise.withResolvers<void>();
    setImmediate(settled.resolve);
    await settled.promise;
    expect(current.recovery.unresolved()).toBe(true);
    expect(await current.save()).toBe(false);
    expect(current.calls.map(call => call.url)).toEqual(['/auth/me']);
    expect(current.recovery.resumeOwner(original.owner, current.recovery.ownerEpoch())).toBe(false);
    current.handle(async url => url === '/auth/me' ? response({ userId: original.owner }) : response({}, 404));
    current.dom.document.querySelectorAll('button').find(button => button.textContent === 'writeResume')!.click();
    await nextTurn();
    expect(current.recovery.unresolved()).toBe(true);
    expect([...current.local.map.entries()]).toEqual(retained);
    current.handle(async () => response({ key: 'about', ownerUserId: original.owner, lastSaveId: null,
      updatedAt: '2026-10-01T00:00:00.000Z', de: {}, en: {} }));
    await current.recovery.probe();
    expect(current.recovery.unresolved()).toBe(false);
    expect([...current.local.map.entries()]).toEqual(retained);
    expect(page().guard.tryRestore()).toEqual(offered);
  });
  it.each(['before', 'during', 'while checking'])('preserves edits made %s a receipt-checked page conflict', async phase => {
    const f = fixture({ kind: 'pages', resource: 'contact' });
    if (phase === 'before') f.edit('Private');
    f.handle(async (_url, init) => {
      if (init?.method) {
        if (phase === 'during') f.edit('Private');
        return response({ code: 'conflict' }, 409);
      }
      if (phase === 'while checking') f.edit('Private');
      return response({ key: 'contact', ownerUserId: f.owner, lastSaveId: null, updatedAt: languageUpdatedAt, de: {}, en: {} });
    });
    expect(await f.save()).toBe(false);
    const sent = JSON.parse(String(f.calls[0]!.init?.body));
    expect(f.calls.map(call => call.init?.method ?? 'GET')).toEqual(['PUT', 'GET']);
    expect(f.guard.isDirty()).toBe(true);
    expect(JSON.parse([...f.local.map.values()][0]!)).toMatchObject({
      payload: { de: { title: 'Private' } }, recovery: { attempts: [{ saveId: sent.saveId }] },
    });
    expect(f.adoptions).toEqual([]);
  });

  it.each(['replaced', 'owner pause', 'older read', 'missing page', 'extended year'])('requires exact pristine evidence and proven supersession: %s', async phase => {
    const f = fixture({ kind: 'pages', resource: 'contact' });
    const current = { key: 'contact', ownerUserId: f.owner, lastSaveId: null, updatedAt: languageUpdatedAt, de: {}, en: {} };
    let reads = 0;
    f.handle(async (url, init) => {
      if (url === '/auth/me') return response({ userId: f.owner });
      if (init?.method) return response({ code: 'conflict' }, 409);
      if (++reads === 1) {
        if (phase === 'owner pause') return response({}, 401);
        if (phase === 'older read') return response({ ...current, updatedAt: '2026-09-01T00:00:00.000Z' });
        if (phase === 'missing page') return response({ ...current, updatedAt: null });
        if (phase === 'extended year') return response({ ...current, updatedAt: '+010000-10-01T00:05:00.000Z' });
        return response({}, 503);
      }
      return response(current);
    });
    expect(await f.save()).toBe(false);
    const [key, raw] = [...f.local.map][0]!;
    expect(f.recovery.exportState().attempts).toMatchObject([{ saveId: JSON.parse(raw).recovery.attempts[0].saveId }]);
    expect(f.recovery.pageDecisionReady()).toBe(false);
    if (phase === 'replaced') f.local.map.set(key, raw + ' ');
    if (phase === 'owner pause') {
      f.dom.document.querySelectorAll('button').find(button => button.textContent === 'writeResume')!.click();
      await nextTurn();
    } else await f.recovery.probe();
    expect(reads).toBe(2);
    expect([...f.local.map]).toEqual(phase === 'replaced' ? [[key, raw + ' ']] : []);
    expect(f.adoptions).toEqual([]);
    expect(f.calls.filter(c => c.init?.method === 'PUT')).toHaveLength(1);
  });

  it.each(['replaced', 'quota', 'read error', 'delete error', 'protected'])('does not discard protected evidence on pristine refusal (%s)', async failure => {
    const f = fixture({ kind: 'pages', resource: 'contact' });
    if (failure === 'protected' || failure === 'quota') f.guard.stashNow();
    const protectedCopy = [...f.local.map];
    if (failure === 'quota') f.local.setItem = () => { throw new Error('quota'); };
    let retained = protectedCopy;
    f.handle(async () => {
      if (failure === 'replaced') {
        const [key, raw] = [...f.local.map][0]!;
        f.local.map.set(key, raw + ' ');
        retained = [...f.local.map];
        f.recovery.observeOwner(null);
      }
      if (failure === 'read error' || failure === 'delete error') {
        retained = [...f.local.map];
        if (failure === 'read error') f.local.getItem = () => { throw new Error('unavailable'); };
        else f.local.removeItem = () => { throw new Error('unavailable'); };
      }
      return response({ code: 'page_scope_changed' }, 409);
    });
    expect(await f.save()).toBe(false);
    expect(retained).toHaveLength(1);
    expect([...f.local.map]).toEqual(retained);
    expect(f.adoptions).toEqual([]);
    expect(f.guard.isDirty()).toBe(false);
  });
  it.each(['before', 'during', 'adopted'])('keeps real edits from %s a refused page save', async phase => {
    const original = fixture({ kind: 'pages', resource: 'contact' });
    const f = fixture({ kind: 'pages', resource: 'contact', owner: original.owner, storage: original.local });
    if (phase === 'adopted') {
      original.edit('Local'); original.guard.stashNow();
      expect(f.guard.adopt(f.guard.tryRestore())).toBe(true);
    }
    const before = [...f.local.map];
    if (phase === 'before') f.edit('Private');
    f.handle(async () => {
      if (phase === 'during') f.edit('Private');
      return response({ error: 'Rejected' }, 400);
    });
    expect(await f.save()).toBe(false);
    expect(f.guard.isDirty()).toBe(true);
    for (const [key, raw] of before) expect(f.local.map.get(key)).toBe(raw);
    expect(JSON.parse([...f.local.map.values()].at(-1)!)).toMatchObject({
      payload: { de: { title: phase === 'adopted' ? 'Local' : 'Private' } }, recovery: { attempts: [] },
    });
    expect(f.adoptions).toEqual([]);
  });
  it.each([401, 403])('keeps a story’s original create identity across an auth refusal (%i)', async status => {
    const f = fixture();
    f.edit('Private story');
    f.handle(async () => response({ code: 'owner_changed' }, status));
    expect(await f.save()).toBe(false);
    const sent = JSON.parse(String(f.calls[0]!.init?.body));
    expect(f.guard.tryRestore()).toMatchObject({
      ownerUserId: f.owner, payload: { de: { title: 'Private story' } },
      recovery: { createKey: sent.translationKey, attempts: [{ saveId: sent.saveId, resource: sent.translationKey }] },
    });
    expect(f.adoptions).toEqual([]);
  });
  describe.each([401, 403, 409])('page refusal %i after an uncertain write', status => {
    it.each(['same', 'new edit', 'new scope'])('keeps only the earlier attempt in memory and on disk (%s)', async mode => {
      const f = fixture({ kind: 'pages', resource: 'about' });
      let sends = 0;
      f.handle(async (url, init) => {
        if (url === '/auth/me') return response({ userId: f.owner });
        if (!init?.method) return response({ key: 'about', de: {}, en: {}, ownerUserId: f.owner, lastSaveId: null, updatedAt: '2026-10-01T00:00:00.000Z' });
        if (++sends === 1) throw new Error('lost');
        return response({ code: status === 403 ? 'owner_changed' : 'page_scope_changed' }, status);
      });
      expect(await f.save()).toBe(false);
      const pending = f.recovery.exportState().attempts;
      expect(pending).toHaveLength(1);
      if (mode === 'new edit') f.edit('Different');
      expect(await f.save(mode === 'new scope' ? '2026-10-02T00:00:00.000Z' : languageUpdatedAt)).toBe(false);
      const last = JSON.parse(String(f.calls.at(-1)!.init?.body));
      expect(last.saveId === pending[0]!.saveId).toBe(mode === 'same');
      expect(f.guard.isDirty()).toBe(mode === 'new edit');
      expect(f.recovery.exportState().attempts).toEqual(pending);
      const reopened = fixture({ kind: 'pages', resource: 'about', owner: f.owner, storage: f.local });
      const draft = reopened.guard.tryRestore()!;
      expect(draft).toMatchObject({
        ownerUserId: f.owner, payload: { de: { title: mode === 'new edit' ? 'Different' : 'Local' } },
        recovery: { expectedOwnerId: f.owner, attempts: pending },
      });
      expect(reopened.recovery.restore(draft.recovery)).toBe(true);
      expect(reopened.recovery.pageDecisionReady()).toBe(false);
      if (status !== 409) {
        expect(f.recovery.unresolved()).toBe(true);
        f.dom.document.querySelectorAll('button').find(button => button.textContent === 'writeResume')!.click();
        await nextTurn();
        expect(f.recovery.unresolved()).toBe(false);
      }
      expect(f.recovery.pageDecisionReady()).toBe(false);
      expect(f.adoptions).toEqual([]);
      expect(sends).toBe(2);
    });
  });
  it('preserves dirty pages, clean pages with pending attempts and pristine stories on owner loss', async () => {
    const dirty = fixture({ kind: 'pages', resource: 'about' });
    dirty.edit('Unsaved heading');
    dirty.recovery.observeOwner(null);
    expect(dirty.guard.tryRestore()).toMatchObject({ payload: { de: { title: 'Unsaved heading' } } });
    const pending = fixture({ kind: 'pages', resource: 'about' });
    pending.handle(async () => {
      pending.local.map.clear(); // Only the pause can back up this in-flight attempt now.
      pending.recovery.observeOwner(null);
      return response({}, 503);
    });
    expect(await pending.save()).toBe(false);
    expect(pending.guard.isDirty()).toBe(false);
    expect(pending.guard.tryRestore()).toMatchObject({ recovery: { attempts: [{ resource: 'about' }] } });
    const story = fixture();
    story.recovery.observeOwner(null);
    expect(story.guard.tryRestore()).toMatchObject({ payload: { de: { title: 'Local' } } });
  });
  it('keeps legacy bytes private and preserves them across logout or session expiry', () => {
    const local = storage(); local.setItem('swl:draft:new', '{"private":"legacy"}');
    const f = fixture({ storage: local }); f.edit('A'); f.guard.stashNow();
    const stranger = fixture({ storage: local });
    expect(stranger.guard.tryRestore()).toBeNull();
    f.guard.redirectToLogin(); expect(local.getItem('swl:draft:new')).toBe('{"private":"legacy"}');
    expect(local.map.size).toBeGreaterThan(1);
  });
  it('two same-owner contexts cannot clean each other’s newer or unadopted record', () => {
    const local = storage(); const owner = randomUUID();
    const a = fixture({ storage: local, owner }); a.edit('A'); a.guard.stashNow();
    const source = a.guard.tryRestore()!;
    const b = fixture({ storage: local, owner }); expect(b.guard.adopt(source)).toBe(true);
    a.edit('A newer'); a.guard.stashNow(); b.guard.markClean();
    expect([...local.map.values()].some(raw => raw.includes('A newer'))).toBe(true);
    const c = fixture({ storage: local, owner }); c.edit('C'); c.guard.markClean();
    expect([...local.map.values()].some(raw => raw.includes('A newer'))).toBe(true);
  });
  it.each(['writeUseStored', 'writeRebase'])('refuses %s with a storage warning when the current local copy cannot be preserved', async (action) => {
    const local = storage(); const resource = randomUUID();
    const f = fixture({ storage: local, resource });
    f.edit('Earlier'); f.guard.stashNow();
    f.handle(async () => response({ translationKey: resource, ownerUserId: f.owner, lastSaveId: null,
      updatedAt: '2026-10-03T00:00:00.000Z', de: { title: 'Server' }, en: { title: 'Server EN' } }));
    await f.recovery.probe();
    const retained = [...local.map.entries()];
    f.edit('Latest unsaved');
    local.setItem = () => { throw new Error('Quota exceeded'); };
    f.dom.document.querySelectorAll('button').find(button => button.textContent === action)!.click();
    await Promise.resolve();
    expect(f.guard.isDirty()).toBe(true);
    expect([...local.map.entries()]).toEqual(retained);
    expect(f.dom.document.querySelector('.write-recovery')!.querySelector('p')!.textContent).toBe('writeStorageUnavailable');
    expect(f.dom.document.querySelector('pre')!.textContent).toContain('Latest unsaved');
    expect(f.dom.document.querySelector('details')!.hidden).toBe(false);
    expect(f.calls).toHaveLength(1); // The comparison GET; replacement never sends or re-reads.
  });
  it('restores a new-post create identity and unresolved snapshots without performing a request', async () => {
    const local = storage(); const owner = randomUUID(); const a = fixture({ storage: local, owner });
    a.edit('Saved locally'); a.handle(async () => { throw new Error('offline'); }); await a.save(); a.guard.stashNow();
    const b = fixture({ storage: local, owner }); const stash = b.guard.tryRestore()!;
    expect(b.guard.adopt(stash)).toBe(true); expect(b.recovery.restore(stash.recovery)).toBe(true);
    expect(b.recovery.exportState()).toEqual(a.recovery.exportState()); expect(b.calls).toEqual([]);
  });
});
