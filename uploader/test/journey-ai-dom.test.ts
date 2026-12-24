import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { editorDocument, EditorEvent } from './editor-dom-harness.js';
import { ui } from '../../site/src/i18n/ui.js';
import { DEFAULT_DRAFTING_PROMPT } from '../src/drafting-prompt.js';
import { DEFAULT_TRANSLATION_PROMPT } from '../src/translation-prompt.js';

const copy = Object.fromEntries(Object.entries(ui).map(([locale, values]) => [
  locale,
  Object.fromEntries(Object.entries(values).filter(([key]) => key.startsWith('editor.chrome.')).map(([key, value]) => [key.slice(14), value])),
]));
const buildCopy = Object.fromEntries(Object.entries(ui).map(([locale, values]) => [
  locale,
  Object.fromEntries(Object.entries(values).filter(([key]) => key.startsWith('admin.build.')).map(([key, value]) => [key.slice('admin.build.'.length), value])),
]));

const stamp = '2026-10-29T00:00:00.000Z';
const journeyId = 'abcdef12-2222-4333-8444-555555555555';
const owner = '11111111-1111-4111-8111-111111111111';

async function settle() { for (let i = 0; i < 80; i++) await Promise.resolve(); }

interface AiConfigMock {
  providerId: string; providerName: string; providerKind: string;
  baseUrl: string; model: string; timeoutMs: number; prompt: string; apiKey: string | null;
}

const DRAFTING_CONFIG: AiConfigMock = {
  providerId: 'openrouter', providerName: 'OpenRouter', providerKind: 'openrouter',
  baseUrl: 'https://draft.example/v1', model: 'writer-70b', timeoutMs: 120000,
  prompt: DEFAULT_DRAFTING_PROMPT, apiKey: 'secret-draft-key',
};
const TRANSLATION_CONFIG: AiConfigMock = {
  providerId: 'openai', providerName: 'OpenAI', providerKind: 'openai',
  baseUrl: 'https://translate.example/v1', model: 'translator-4', timeoutMs: 90000,
  prompt: DEFAULT_TRANSLATION_PROMPT, apiKey: 'secret-translate-key',
};

const STORY_PAIRS: Record<string, object> = {
  a: {
    translationKey: 'a', status: 'published',
    shared: { date: '2026-06-01', countryCode: 'NO', region: 'europe', coordinates: { lat: 60.39, lng: 5.32 }, stops: [{ name: 'Bergen', lat: 60.39, lng: 5.32 }] },
    de: { locale: 'de', slug: 'bergen', title: 'Start in Bergen', excerpt: 'Holzhäuser am Hafen.', country: 'Norwegen', bodyMarkdown: 'Regen über Bryggen ![foto](https://images.test/bryggen).' },
    en: { locale: 'en', slug: 'bergen', title: 'Starting in Bergen', excerpt: 'Wooden houses by the harbor.', country: 'Norway', bodyMarkdown: 'Rain over Bryggen ![photo](https://images.test/bryggen).' },
  },
  b: {
    translationKey: 'b', status: 'draft',
    shared: { date: '2026-06-04', countryCode: 'NO', region: 'europe', coordinates: { lat: 62.47, lng: 6.15 }, stops: [{ name: 'Geiranger', lat: 62.1, lng: 7.2 }, { name: 'Ålesund', lat: 62.47, lng: 6.15 }] },
    de: { locale: 'de', slug: 'fjorde', title: 'Über die Fjorde', excerpt: 'Fähren und steile Pässe.', country: 'Norwegen', bodyMarkdown: 'Serpentinen bis zum Meer.' },
    en: { locale: 'en', slug: 'fjords', title: 'Across the Fjords', excerpt: 'Ferries and steep passes.', country: 'Norway', bodyMarkdown: 'Switchbacks down to the sea.' },
  },
};

function responseJson(body: unknown, status = 200) {
  const text = JSON.stringify(body);
  return {
    status, ok: status >= 200 && status < 300,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => structuredClone(body),
    text: async () => text,
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    }),
  };
}

async function mount(options: {
  fresh?: boolean; single?: boolean; primary?: 'de' | 'en'; lang?: 'de' | 'en';
  admin?: boolean; omittedEn?: boolean; members?: string[];
  de?: { title?: string; slug?: string; intro?: string; heroImage?: object | null };
  en?: { title?: string; slug?: string; intro?: string; heroImage?: object | null };
  draftConfig?: () => AiConfigMock;
  translateConfig?: () => AiConfigMock;
  storyError?: boolean;
  llmHandler?: (url: string, init: RequestInit) => Promise<ReturnType<typeof responseJson>>;
} = {}) {
  const dom = editorDocument(readFileSync('public/journey-editor.html', 'utf8'));
  const el = (id: string) => { const node = dom.document.getElementById(id); if (!node) throw new Error('Missing #' + id); return node; };
  const primary = options.primary ?? 'de';
  const row = {
    id: journeyId, status: 'draft', updatedAt: stamp, hasUnpublishedChanges: false,
    members: options.members ?? ['a', 'b'],
    de: {
      title: options.de?.title ?? 'Fjordtour', slug: options.de?.slug ?? 'fjordtour',
      intro: options.de?.intro ?? 'Von Bergen bis ans Meer.',
      heroImage: options.de && 'heroImage' in options.de ? options.de.heroImage : { src: 'https://images.test/hero', width: 1200, height: 800, alt: 'Blick auf den Fjord', focus: { x: 30, y: 40 } },
      omitted: false, publishedAt: null,
    },
    en: {
      title: options.en?.title ?? '', slug: options.en?.slug ?? '',
      intro: options.en?.intro ?? '',
      heroImage: options.en && 'heroImage' in options.en ? options.en.heroImage : null,
      omitted: !!options.single || !!options.omittedEn, publishedAt: null,
    },
  };
  const calls: { url: string; init: RequestInit }[] = [];
  const storage = new Map<string, string>();
  const session = new Map<string, string>();
  const events = new EventTarget();
  const redirectToLogin = vi.fn();

  const fetcher = async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    if (url === '/language') return responseJson({ primary, locales: options.single ? [primary] : ['de', 'en'], updatedAt: stamp, lockedAt: null });
    if (url === '/posts') {
      return responseJson([
        { translationKey: 'a', title: '<img src=x onerror=alert(1)>', status: 'published' },
        { translationKey: 'b', title: 'Across the Fjords', status: 'draft' },
      ]);
    }
    if (url.startsWith('/posts/')) {
      if (options.storyError) throw new TypeError('network down');
      const key = decodeURIComponent(url.slice('/posts/'.length));
      const found = STORY_PAIRS[key];
      return found ? responseJson(found) : responseJson({ error: 'not found' }, 404);
    }
    if (url === '/journey-admin/' + journeyId) return responseJson(row);
    if (url === '/ai-config?purpose=drafting') return responseJson(options.draftConfig ? options.draftConfig() : DRAFTING_CONFIG);
    if (url === '/ai-config?purpose=translation') return responseJson(options.translateConfig ? options.translateConfig() : TRANSLATION_CONFIG);
    if (url.endsWith('/chat/completions')) {
      if (options.llmHandler) return options.llmHandler(url, init);
      const body = JSON.parse(String(init.body)) as { model: string };
      if (body.model === DRAFTING_CONFIG.model) {
        return responseJson({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ title: 'Westnorwegen in zwei Etappen', intro: 'Von den Holzhäusern in Bergen geht es über die Fjorde nach Ålesund.' }) } }] });
      }
      return responseJson({
        choices: [{
          finish_reason: 'stop',
          message: {
            content: JSON.stringify({
              translations: [
                { id: 'title', text: 'Fjord Tour' },
                { id: 'intro', text: 'From Bergen to the sea.' },
                { id: 'heroAlt', text: 'View over the fjord' },
              ],
            }),
          },
        }],
      });
    }
    return responseJson({ error: 'unexpected ' + url }, 404);
  };

  const context: Record<string, unknown> = {
    document: Object.assign(dom.document, { documentElement: { lang: options.lang ?? 'en' } }),
    EditorCopy: copy, BuildCopy: buildCopy, URLSearchParams, URL, Headers, TextDecoder, TextEncoder,
    AbortController, structuredClone, crypto: { randomUUID },
    location: { search: options.fresh ? '' : '?id=' + journeyId, pathname: '/admin/journey-editor.html', href: '', origin: 'https://journal.test' },
    history: { replaceState: vi.fn() }, setTimeout, clearTimeout,
    addEventListener: events.addEventListener.bind(events),
    localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k), key: (i: number) => [...storage.keys()][i], get length() { return storage.size; } },
    sessionStorage: { getItem: (k: string) => session.get(k) ?? null, setItem: (k: string, v: string) => session.set(k, v), removeItem: (k: string) => session.delete(k) },
    Auth: { ensureAuthed: async () => ({ isAdmin: options.admin !== false, userId: owner }), renderHeader() {}, setPageTitle() {} },
    AdminConfirm: { ask: async () => true },
    MediaPicker: { open() {} },
    fetch: fetcher,
  };
  context.window = context;
  vm.createContext(context);
  for (const file of ['admin-ui.js', 'language.js', 'tabs.js', 'draft-guard.js', 'build-reporting.js', 'llm.js', 'journeys-ui.js', 'journey-ai.js', 'journey-editor.js']) {
    vm.runInContext(readFileSync('public/' + file, 'utf8'), context);
  }
  await settle();
  const edit = (id: string, value: string) => {
    el(id).value = value;
    el(id).dispatchEvent(new EditorEvent('input', { bubbles: true }));
  };
  return { dom, el, calls, storage, edit, redirectToLogin };
}

describe('journey AI title & intro generation', () => {
  it('generates title and intro in travel order using the drafting model and applies without saving', async () => {
    const h = await mount({ fresh: true });
    expect(h.el('journeyGenerate').hidden).toBe(false);
    expect(h.el('journeyTranslate').hidden).toBe(false);

    // Add stories in explicit travel order: b first, then a.
    h.el('journeyStory').value = 'b';
    h.el('journeyAdd').click();
    h.el('journeyStory').value = 'a';
    h.el('journeyAdd').click();

    h.el('journeyGenerate').click();
    await settle();

    expect(h.el('journeyDraftDialog').open).toBe(true);
    expect(h.el('journeyDraftDestination').textContent).toContain('OpenRouter');
    expect(h.el('journeyDraftDestination').textContent).toContain('writer-70b');
    // Story titles are rendered as textContent, never HTML, in travel order.
    expect(h.el('journeyDraftStories').querySelector('img')).toBeNull();
    expect(h.el('journeyDraftStories').querySelectorAll('li').map((li) => li.textContent)).toEqual([
      'Across the Fjords', '<img src=x onerror=alert(1)>',
    ]);
    expect(h.el('journeyDraftGenerate').disabled).toBe(false);

    h.el('journeyDraftGenerate').click();
    await settle();

    const chatCall = h.calls.find((call) => call.url.endsWith('/chat/completions'))!;
    expect(chatCall.url).toBe('https://draft.example/v1/chat/completions');
    expect(new Headers(chatCall.init.headers).get('authorization')).toBe('Bearer secret-draft-key');
    const chatBody = JSON.parse(String(chatCall.init.body)) as { model: string; messages: { content: string }[] };
    expect(chatBody.model).toBe('writer-70b');
    const userPayload = JSON.parse(chatBody.messages[1]!.content) as { locale: string; stories: { order: number; title: string; stops?: string[] }[] };
    expect(userPayload.locale).toBe('de');
    expect(userPayload.stories.map((s) => [s.order, s.title, s.stops])).toEqual([
      [1, 'Über die Fjorde', ['Geiranger', 'Ålesund']],
      [2, 'Start in Bergen', ['Bergen']],
    ]);
    // No coordinates, image URLs, or API key leaked.
    expect(chatBody.messages[1]!.content).not.toContain('60.39');
    expect(chatBody.messages[1]!.content).not.toContain('images.test');
    expect(h.dom.document.body?.textContent ?? '').not.toContain('secret-draft-key');

    // Fresh empty locale: Apply is immediately enabled without replace checkbox.
    expect(h.el('journeyDraftResult').hidden).toBe(false);
    expect(h.el('journeyDraftReplaceRow').hidden).toBe(true);
    expect(h.el('journeyDraftApply').disabled).toBe(false);

    h.el('journeyDraftApply').click();
    await settle();

    expect(h.el('journeyDraftDialog').open).toBe(false);
    expect(h.el('journey-de-title').value).toBe('Westnorwegen in zwei Etappen');
    expect(h.el('journey-de-slug').value).toBe('westnorwegen-in-zwei-etappen');
    expect(h.el('journey-de-intro').value).toBe('Von den Holzhäusern in Bergen geht es über die Fjorde nach Ålesund.');
    // Never saved or published automatically.
    expect(h.calls.filter((call) => call.url.startsWith('/journey-admin') && call.init.method)).toEqual([]);
  });

  it('refuses generation when no stories are in travel order', async () => {
    const h = await mount({ fresh: true });
    h.el('journeyGenerate').click();
    await settle();
    expect(h.el('journeyDraftStatus').textContent).toBe(ui.en['editor.chrome.journeyDraftNeedsStories']);
    expect(h.el('journeyDraftGenerate').hidden).toBe(true);
    expect(h.calls.some((call) => call.url.includes('/ai-config'))).toBe(false);
  });

  it('requires explicit replace confirmation when the active locale already has title or intro', async () => {
    const h = await mount();
    h.el('journeyGenerate').click();
    await settle();
    h.el('journeyDraftGenerate').click();
    await settle();

    expect(h.el('journeyDraftReplaceRow').hidden).toBe(false);
    expect(h.el('journeyDraftApply').disabled).toBe(true);
    h.el('journeyDraftReplace').checked = true;
    h.el('journeyDraftReplace').fire('change');
    expect(h.el('journeyDraftApply').disabled).toBe(false);
    h.el('journeyDraftApply').click();
    await settle();
    expect(h.el('journey-de-title').value).toBe('Westnorwegen in zwei Etappen');
  });

  it('stops before sending if drafting config changed between open and Generate', async () => {
    let model = 'writer-70b';
    const h = await mount({
      draftConfig: () => ({ ...DRAFTING_CONFIG, model }),
    });
    h.el('journeyGenerate').click();
    await settle();
    expect(h.el('journeyDraftDestination').textContent).toContain('writer-70b');
    model = 'writer-other';
    h.el('journeyDraftGenerate').click();
    await settle();
    expect(h.calls.some((call) => call.url.endsWith('/chat/completions'))).toBe(false);
    expect(h.el('journeyDraftDestination').textContent).toContain('writer-other');
    expect(h.el('journeyDraftStatus').textContent).toBe(ui.en['editor.chrome.journeyDraftConfigChanged']);
  });
});

describe('journey AI translation', () => {
  it('hides Translate in single-language mode and keeps Generate available', async () => {
    const h = await mount({ single: true });
    expect(h.el('journeyTranslate').hidden).toBe(true);
    expect(h.el('journeyGenerate').hidden).toBe(false);
  });

  it('translates DE to EN using the translation model, copies hero locally, applies and supports one-click undo', async () => {
    const h = await mount({ omittedEn: true });
    h.el('journeyTranslate').click();
    await settle();

    expect(h.el('journeyTranslationDialog').open).toBe(true);
    expect(h.el('journeyTranslationDestination').textContent).toContain('OpenAI');
    expect(h.el('journeyTranslationDestination').textContent).toContain('translator-4');
    expect(h.el('journeyTranslationDraftNote').hidden).toBe(false);
    expect(h.el('journeyTranslationRun').disabled).toBe(false);

    h.el('journeyTranslationRun').click();
    await settle();

    const chatCall = h.calls.find((call) => call.url.endsWith('/chat/completions'))!;
    expect(chatCall.url).toBe('https://translate.example/v1/chat/completions');
    expect(new Headers(chatCall.init.headers).get('authorization')).toBe('Bearer secret-translate-key');
    const sent = JSON.parse(JSON.parse(String(chatCall.init.body)).messages[1].content) as {
      sourceLocale: string; targetLocale: string; slots: { id: string; text: string }[];
    };
    expect(sent).toEqual({
      sourceLocale: 'de', targetLocale: 'en',
      slots: [
        { id: 'title', text: 'Fjordtour' },
        { id: 'intro', text: 'Von Bergen bis ans Meer.' },
        { id: 'heroAlt', text: 'Blick auf den Fjord' },
      ],
    });
    expect(JSON.stringify(sent)).not.toContain('images.test');

    expect(h.el('journeyTranslationResult').hidden).toBe(false);
    expect(h.el('journeyTranslationTitle').value).toBe('Fjord Tour');
    expect(h.el('journeyTranslationIntro').value).toBe('From Bergen to the sea.');
    expect(h.el('journeyTranslationHeroSection').hidden).toBe(false);
    expect(h.el('journeyTranslationHero').textContent).toContain('View over the fjord');
    // EN was empty -> Apply enabled immediately without replace confirmation.
    expect(h.el('journeyTranslationReplaceRow').hidden).toBe(true);
    expect(h.el('journeyTranslationApply').disabled).toBe(false);

    h.el('journeyTranslationApply').click();
    await settle();

    expect(h.el('journeyTranslationDialog').open).toBe(false);
    expect(h.el('journey-en-title').value).toBe('Fjord Tour');
    expect(h.el('journey-en-slug').value).toBe('fjord-tour');
    expect(h.el('journey-en-intro').value).toBe('From Bergen to the sea.');
    expect(h.el('journey-en-alt').value).toBe('View over the fjord');
    expect(h.el('journeyTranslationUndo').hidden).toBe(false);

    // One-click Undo restores EN to its empty pre-translation state.
    h.el('journeyTranslationUndo').click();
    await settle();
    expect(h.el('journey-en-title').value).toBe('');
    expect(h.el('journey-en-slug').value).toBe('');
    expect(h.el('journey-en-intro').value).toBe('');
    expect(h.el('journey-en-alt').value).toBe('');
    expect(h.el('journeyTranslationUndo').hidden).toBe(true);
  });

  it('requires replace confirmation when target locale already has content and refuses empty source', async () => {
    const h = await mount({
      en: { title: 'Existing EN', slug: 'existing-en', intro: 'Old intro', heroImage: null },
    });
    h.el('journeyTranslate').click();
    await settle();
    h.el('journeyTranslationRun').click();
    await settle();

    expect(h.el('journeyTranslationReplaceRow').hidden).toBe(false);
    expect(h.el('journeyTranslationApply').disabled).toBe(true);
    h.el('journeyTranslationReplace').checked = true;
    h.el('journeyTranslationReplace').fire('change');
    expect(h.el('journeyTranslationApply').disabled).toBe(false);
    h.el('journeyTranslationApply').click();
    await settle();
    expect(h.el('journey-en-title').value).toBe('Fjord Tour');

    // Empty source locale refuses before calling AI config or provider.
    const empty = await mount({ fresh: true });
    empty.el('journeyTranslate').click();
    await settle();
    expect(empty.el('journeyTranslationStatus').textContent).toContain('German');
    expect(empty.el('journeyTranslationRun').disabled).toBe(true);
    expect(empty.calls.some((call) => call.url.includes('/ai-config'))).toBe(false);
  });

  it('translates EN to DE after switching tabs, clears undo on subsequent edit and detects config drift', async () => {
    let model = 'translator-4';
    const h = await mount({
      lang: 'de',
      de: { title: '', slug: '', intro: '', heroImage: null },
      en: { title: 'Coastal Path', slug: 'coastal-path', intro: 'Cliffs and sea breeze.', heroImage: null },
      translateConfig: () => ({ ...TRANSLATION_CONFIG, model }),
      llmHandler: async () => responseJson({
        choices: [{
          finish_reason: 'stop',
          message: {
            content: JSON.stringify({
              translations: [
                { id: 'title', text: 'Küstenpfad' },
                { id: 'intro', text: 'Klippen und Meeresbrise.' },
              ],
            }),
          },
        }],
      }),
    });
    h.el('journey-tab-en').click();
    h.el('journeyTranslate').click();
    await settle();
    expect(h.el('journeyTranslationHeading').textContent).toBe('Englisch nach Deutsch übersetzen');
    // Config drift stops before sending and updates destination.
    model = 'translator-next';
    h.el('journeyTranslationRun').click();
    await settle();
    expect(h.calls.some((call) => call.url.endsWith('/chat/completions'))).toBe(false);
    expect(h.el('journeyTranslationDestination').textContent).toContain('translator-next');
    expect(h.el('journeyTranslationStatus').textContent).toBe(ui.de['editor.chrome.translationConfigChanged']);

    // Second click confirms the updated config and translates EN -> DE.
    h.el('journeyTranslationRun').click();
    await settle();
    expect(h.el('journeyTranslationTitle').value).toBe('Küstenpfad');
    expect(h.el('journeyTranslationHeroSection').hidden).toBe(true);
    h.el('journeyTranslationApply').click();
    await settle();
    expect(h.el('journey-de-title').value).toBe('Küstenpfad');
    expect(h.el('journey-de-slug').value).toBe('kustenpfad');
    expect(h.el('journey-de-intro').value).toBe('Klippen und Meeresbrise.');
    expect(h.el('journeyTranslationUndo').hidden).toBe(false);

    // Editing the target locale invalidates the one-click Undo.
    h.edit('journey-de-title', 'Küstenpfad bearbeitet');
    expect(h.el('journeyTranslationUndo').hidden).toBe(true);
  });

  it('discards a stale draft result, allows regenerating cleanly, reports missing key and story load failures', async () => {
    const h = await mount();
    h.el('journeyGenerate').click();
    await settle();
    h.el('journeyDraftGenerate').click();
    await settle();
    expect(h.el('journeyDraftResult').hidden).toBe(false);
    expect(h.calls.filter((call) => call.url.endsWith('/chat/completions'))).toHaveLength(1);
    // Editing the underlying form marks the open dialog stale and discards the result.
    h.edit('journey-de-title', 'Manual edit');
    expect(h.el('journeyDraftResult').hidden).toBe(true);
    expect(h.el('journeyDraftStatus').textContent).toBe(ui.en['editor.chrome.journeyDraftStale']);
    // Clicking Generate again recovers cleanly instead of looping on the old snapshot.
    h.el('journeyDraftGenerate').click();
    await settle();
    expect(h.calls.filter((call) => call.url.endsWith('/chat/completions'))).toHaveLength(2);
    expect(h.el('journeyDraftResult').hidden).toBe(false);

    // Missing API key shows journey-specific config guidance without contacting the provider.
    const missingKey = await mount({
      draftConfig: () => ({ ...DRAFTING_CONFIG, apiKey: null }),
    });
    missingKey.el('journeyGenerate').click();
    await settle();
    expect(missingKey.el('journeyDraftStatus').textContent).toBe(ui.en['editor.chrome.journeyDraftMissingKey']);
    expect(missingKey.el('journeyDraftStatus').textContent).not.toMatch(/events/i);
    expect(missingKey.el('journeyDraftSettingsRow').hidden).toBe(false);
    expect(missingKey.calls.some((call) => call.url.endsWith('/chat/completions'))).toBe(false);

    // Network failure loading member stories blames story loading, not the AI provider.
    const brokenStories = await mount({ storyError: true });
    brokenStories.el('journeyGenerate').click();
    await settle();
    expect(brokenStories.el('journeyDraftStatus').textContent).toBe(ui.en['editor.chrome.journeyDraftStoriesFailed']);
    expect(brokenStories.calls.some((call) => call.url.endsWith('/chat/completions'))).toBe(false);
  });

  it('keeps keyboard focus inside the translation dialog when Run disables itself after source is cleared', async () => {
    const h = await mount({ de: { title: 'Alpen', slug: 'alpen', intro: '', heroImage: null } });
    h.el('journeyTranslate').click();
    await settle();
    h.edit('journey-de-title', '');
    h.el('journeyTranslationRun').focus();
    h.el('journeyTranslationRun').click();
    await settle();
    expect(h.el('journeyTranslationRun').disabled).toBe(true);
    expect(h.dom.document.activeElement).toBe(h.el('journeyTranslationClose'));
  });
});
