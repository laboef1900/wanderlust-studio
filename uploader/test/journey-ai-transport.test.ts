import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_DRAFTING_PROMPT, DRAFTING_PROMPT_MAX_LENGTH } from '../src/drafting-prompt.js';

interface JourneyStoryInput {
  order: number;
  title: string;
  date?: string;
  country?: string;
  region?: string;
  stops?: string[];
  excerpt?: string;
  summary?: string;
}
interface JourneyDraftRequest {
  baseUrl: unknown;
  model: unknown;
  apiKey?: unknown;
  timeoutMs?: unknown;
  locale: unknown;
  prompt: unknown;
  stories: unknown;
  signal?: AbortSignal;
  onRequest?: () => void;
}
interface JourneyDraftResult { title: string; intro: string }
interface LlmClient {
  JOURNEY_DRAFT_LIMITS: Record<string, number>;
  parseJourneyDraft(content: unknown): JourneyDraftResult;
  draftJourney(input: JourneyDraftRequest): Promise<JourneyDraftResult>;
}
interface JourneyAiHelpers {
  summarizeMarkdown(markdown: unknown, maxLength: number): string;
  buildStoryPayload(pairs: unknown[], locale: 'de' | 'en', fallbackTitles?: Map<string, string>): JourneyStoryInput[];
  extractTranslationSlots(source: unknown): { error: string | null; slots: { id: string; text: string }[] };
  parseTranslatedFields(output: unknown, source: unknown, expectedSlots: { id: string; text: string }[]): {
    title: string; intro: string; heroImage?: { src: string; width: number; height: number; alt: string; format?: string; focus?: { x: number; y: number } };
  };
}

const llmSource = readFileSync(new URL('../public/llm.js', import.meta.url), 'utf8');
const journeyAiSource = readFileSync(new URL('../public/journey-ai.js', import.meta.url), 'utf8');

function loadClients(fetcher: typeof fetch = vi.fn<typeof fetch>()): { LLM: LlmClient; JourneyAI: JourneyAiHelpers } {
  const window: { LLM?: LlmClient; JourneyAI?: JourneyAiHelpers; AdminFormat?: { region(slug: string): string } } = {
    AdminFormat: { region: (slug: string) => (slug === 'europe' ? 'Europe' : slug) },
  };
  new Function('window', 'fetch', llmSource)(window, fetcher);
  new Function('window', journeyAiSource)(window);
  return { LLM: window.LLM!, JourneyAI: window.JourneyAI! };
}

const KEY = 'fixture-journey-draft-key';
const STORIES: JourneyStoryInput[] = [
  { order: 1, title: 'Arrival in Porto', date: '2026-05-01', country: 'Portugal', region: 'Europe', stops: ['Porto', 'Vila Nova de Gaia'], excerpt: 'Steep tiled alleys above the Douro.' },
  { order: 2, title: 'Along the Douro Valley', date: '2026-05-03', country: 'Portugal', region: 'Europe', stops: ['Peso da Régua', 'Pinhão'], summary: 'Terraced vineyards and river bends.' },
];
const REQUEST: JourneyDraftRequest = {
  baseUrl: 'https://draft.example/v1', model: 'drafter-model', apiKey: KEY, timeoutMs: 2000,
  locale: 'en', prompt: DEFAULT_DRAFTING_PROMPT, stories: STORIES,
};
const OUTPUT: JourneyDraftResult = {
  title: 'From Porto into the Douro Valley',
  intro: 'Starting among Porto’s tiled alleys above the river, this journey follows the Douro inland.\n\nAlong the way, terraced vineyards and quiet river towns connect two days in northern Portugal.',
};
const reply = (content: string = JSON.stringify(OUTPUT), finish: unknown = 'stop') =>
  Response.json({ choices: [{ finish_reason: finish, message: { content } }] });

describe('LLM.draftJourney transport', () => {
  it.each([['de', 'German'], ['en', 'English']] as const)('sends ordered stories, owner drafting prompt and strict JSON contract (%s)', async (locale, language) => {
    const fetcher = vi.fn<typeof fetch>(async () => reply());
    const { LLM } = loadClients(fetcher);
    expect(await LLM.draftJourney({ ...REQUEST, locale })).toEqual(OUTPUT);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(String(url)).toBe('https://draft.example/v1/chat/completions');
    expect(init).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store' });
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + KEY);
    const body = JSON.parse(String(init?.body)) as { model: string; messages: { role: string; content: string }[]; response_format?: unknown; max_tokens?: number };
    expect(body.model).toBe('drafter-model');
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect(body.max_tokens).toBe(4096);
    expect(body.messages[0]!.content).toContain(DEFAULT_DRAFTING_PROMPT);
    expect(body.messages[0]!.content).toContain('in ' + language);
    expect(body.messages[0]!.content).toContain('{"title":"…","intro":"…"}');
    expect(JSON.parse(body.messages[1]!.content)).toEqual({ locale, stories: STORIES });
    expect(String(init?.body)).not.toContain(KEY);
  });

  it('omits response_format for Anthropic and omits Authorization for local providers', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => reply());
    const { LLM } = loadClients(fetcher);
    await LLM.draftJourney({ ...REQUEST, baseUrl: 'https://api.anthropic.com/v1' });
    await LLM.draftJourney({ ...REQUEST, baseUrl: 'http://localhost:1234/v1', apiKey: null });
    const [anthropicBody, localBody] = fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(anthropicBody).not.toHaveProperty('response_format');
    expect(new Headers(fetcher.mock.calls[0]![1]?.headers).get('anthropic-dangerous-direct-browser-access')).toBe('true');
    expect(localBody.response_format).toEqual({ type: 'json_object' });
    expect(new Headers(fetcher.mock.calls[1]![1]?.headers).get('authorization')).toBeNull();
  });

  it('does not retry on HTTP 400 unsupported response_format or HTTP 500', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ error: { param: 'response_format', code: 'unsupported_parameter' } }), { status: 400 }));
    const { LLM } = loadClients(fetcher);
    await expect(LLM.draftJourney(REQUEST)).rejects.toThrow('Journey draft HTTP 400');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('rejects truncated or non-stop completions', async () => {
    const { LLM } = loadClients(vi.fn<typeof fetch>(async () => reply(JSON.stringify(OUTPUT), 'length')));
    await expect(LLM.draftJourney(REQUEST)).rejects.toThrow('Journey draft response was truncated');
    const incomplete = loadClients(vi.fn<typeof fetch>(async () => reply(JSON.stringify(OUTPUT), 'content_filter'))).LLM;
    await expect(incomplete.draftJourney(REQUEST)).rejects.toThrow('Journey draft response was incomplete');
  });

  it.each<[string, Partial<JourneyDraftRequest>]>([
    ['empty stories', { stories: [] }],
    ['51 stories', { stories: Array.from({ length: 51 }, (_, i) => ({ order: i + 1, title: 'S' + i })) }],
    ['out-of-order story numbers', { stories: [{ order: 2, title: 'First' }, { order: 1, title: 'Second' }] }],
    ['coordinates in story object', { stories: [{ order: 1, title: 'A', lat: 41.1, lng: -8.6 } as unknown as JourneyStoryInput] }],
    ['heroImage URL in story object', { stories: [{ order: 1, title: 'A', heroImage: 'https://img.test/a' } as unknown as JourneyStoryInput] }],
    ['over-long story title', { stories: [{ order: 1, title: 'x'.repeat(201) }] }],
    ['invalid calendar date', { stories: [{ order: 1, title: 'A', date: '2026-02-30' }] }],
    ['31 stops', { stories: [{ order: 1, title: 'A', stops: Array.from({ length: 31 }, (_, i) => 'Stop ' + i) }] }],
    ['unknown locale', { locale: 'fr' }],
    ['blank model', { model: '  ' }],
    ['over-long prompt', { prompt: 'x'.repeat(DRAFTING_PROMPT_MAX_LENGTH + 1) }],
    ['non-string apiKey', { apiKey: 42 }],
    ['total input above 40000 chars', {
      stories: Array.from({ length: 50 }, (_, i) => ({
        order: i + 1, title: 'Story ' + i, excerpt: 'a'.repeat(900), summary: 'b'.repeat(900),
      })),
    }],
  ])('refuses invalid input before any fetch: %s', async (_name, patch) => {
    const fetcher = vi.fn<typeof fetch>();
    const { LLM } = loadClients(fetcher);
    await expect(LLM.draftJourney({ ...REQUEST, ...patch })).rejects.toThrow('Invalid journey draft request');
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('LLM.parseJourneyDraft', () => {
  const { LLM } = loadClients();

  it('accepts valid JSON and balanced <think> prefix', () => {
    expect(LLM.parseJourneyDraft(JSON.stringify(OUTPUT))).toEqual(OUTPUT);
    expect(LLM.parseJourneyDraft('<think>Planning the route...</think>\n' + JSON.stringify(OUTPUT))).toEqual(OUTPUT);
    expect(LLM.parseJourneyDraft(JSON.stringify({ title: '  Line\nOne  ', intro: 'Para 1\r\n\r\nPara 2' })))
      .toEqual({ title: 'Line One', intro: 'Para 1\n\nPara 2' });
  });

  it.each<[string, unknown]>([
    ['non-string', null],
    ['unclosed think', '<think>draft ' + JSON.stringify(OUTPUT)],
    ['stray closing think', '</think>' + JSON.stringify(OUTPUT)],
    ['markdown code fence', '```json\n' + JSON.stringify(OUTPUT) + '\n```'],
    ['prose around JSON', 'Here it is: ' + JSON.stringify(OUTPUT)],
    ['extra key', JSON.stringify({ ...OUTPUT, slug: 'porto' })],
    ['missing intro', JSON.stringify({ title: 'Only title' })],
    ['blank title', JSON.stringify({ title: '   ', intro: 'Valid intro' })],
    ['blank intro', JSON.stringify({ title: 'Valid title', intro: '  \n\t ' })],
    ['title > 200', JSON.stringify({ title: 'a'.repeat(201), intro: 'Valid intro' })],
    ['intro > 2000', JSON.stringify({ title: 'Valid', intro: 'a'.repeat(2001) })],
    ['HTML in intro', JSON.stringify({ title: 'Valid', intro: 'Look at <script>alert(1)</script>.' })],
    ['URL in intro', JSON.stringify({ title: 'Valid', intro: 'See https://example.com for more.' })],
    ['markdown link in intro', JSON.stringify({ title: 'Valid', intro: 'Read [here](https://example.com).' })],
    ['code fence in intro', JSON.stringify({ title: 'Valid', intro: '```js\nalert(1)\n```' })],
    ['bidi invisible char in intro', JSON.stringify({ title: 'Valid', intro: 'Safe \u202E text' })],
    ['control char in intro', JSON.stringify({ title: 'Valid', intro: 'Safe\u0007text' })],
    ['front matter in intro', JSON.stringify({ title: 'Valid', intro: '---\ntitle: injected\n---\nText' })],
  ])('rejects invalid model output: %s', (_name, raw) => {
    expect(() => LLM.parseJourneyDraft(raw)).toThrow('Invalid journey draft response');
  });
});

describe('JourneyAI helpers', () => {
  const { JourneyAI } = loadClients();

  it('strips galleries, images, link URLs, raw URLs and HTML from markdown summaries', () => {
    const md = [
      '## Morning start',
      '',
      'Walked from [the harbor](https://images.test/secret) to the ridge.',
      '![Photo](https://images.test/photo-1.jpg)',
      '```gallery',
      'https://images.test/photo-2.jpg | Caption',
      '```',
      'Check https://private.example/map and <b>bold</b> notes.',
    ].join('\n');
    const summary = JourneyAI.summarizeMarkdown(md, 400);
    expect(summary).toBe('Morning start Walked from the harbor to the ridge. Check and bold notes.');
    expect(summary).not.toContain('https://');
    expect(summary).not.toContain('images.test');
    expect(summary).not.toContain('<b>');

    // CommonMark fence handling: longer closing fence closes cleanly, and inline code spans never open a fence.
    const fenceCases = [
      '```gallery',
      'https://images.test/hidden.jpg | Hidden',
      '````',
      'After longer closing fence.',
      '```inline``` still visible.',
      'Final paragraph stays.',
    ].join('\n');
    expect(JourneyAI.summarizeMarkdown(fenceCases, 400)).toBe('After longer closing fence. inline still visible. Final paragraph stays.');

    // Pathological repeated delimiters stay strictly linear (no polynomial ReDoS).
    const start = performance.now();
    for (const bad of ['!['.repeat(50000), '['.repeat(50000), '<'.repeat(50000)]) {
      expect(typeof JourneyAI.summarizeMarkdown(bad, 400)).toBe('string');
    }
    expect(performance.now() - start).toBeLessThan(200);
  });

  it('builds ordered story payload without coordinates or image URLs and bounds 50 stories safely', () => {
    const pairs = [
      {
        translationKey: 'k1',
        shared: {
          date: '2026-05-01', region: 'europe',
          coordinates: { lat: 41.15, lng: -8.61 },
          stops: [{ name: 'Porto', lat: 41.15, lng: -8.61 }, { name: 'Braga', lat: 41.55, lng: -8.42 }],
        },
        de: { title: 'Start in Porto', excerpt: 'Gassen am Fluss.', country: 'Portugal', bodyMarkdown: 'Langer Text ![img](https://img.test/1.jpg).' },
        en: { title: '', excerpt: '', country: '', bodyMarkdown: '' },
      },
    ];
    const payload = JourneyAI.buildStoryPayload(pairs, 'en', new Map([['k1', 'Fallback']]));
    expect(payload).toEqual([{
      order: 1, title: 'Start in Porto', date: '2026-05-01', country: 'Portugal', region: 'Europe',
      stops: ['Porto', 'Braga'], excerpt: 'Gassen am Fluss.', summary: 'Langer Text .',
    }]);
    expect(JSON.stringify(payload)).not.toContain('41.15');
    expect(JSON.stringify(payload)).not.toContain('img.test');

    // 50 very dense stories stay within the 40000-unit transport budget.
    const dense = Array.from({ length: 50 }, (_, i) => ({
      translationKey: 'k' + i,
      shared: { date: '2026-05-01', region: 'europe', stops: Array.from({ length: 10 }, (_, j) => ({ name: 'Stop ' + j, lat: 1, lng: 2 })) },
      de: { title: 'Title ' + i, excerpt: 'e '.repeat(450), country: 'Portugal', bodyMarkdown: 'word '.repeat(500) },
      en: { title: 'Title ' + i, excerpt: 'e '.repeat(450), country: 'Portugal', bodyMarkdown: 'word '.repeat(500) },
    }));
    const bounded = JourneyAI.buildStoryPayload(dense, 'en');
    expect(bounded).toHaveLength(50);
    expect(JSON.stringify({ locale: 'en', stories: bounded }).length).toBeLessThanOrEqual(40000);
  });

  it('extracts translation slots and validates translated fields without truncating over-limit replies', () => {
    const source = {
      title: 'Alpenrunde', intro: 'Von Tal zu Pass.',
      heroImage: { src: 'https://images.test/hero', width: 1200, height: 800, alt: 'Bergsee', focus: { x: 40, y: 60 } },
    };
    const extracted = JourneyAI.extractTranslationSlots(source);
    expect(extracted.error).toBeNull();
    expect(extracted.slots).toEqual([
      { id: 'title', text: 'Alpenrunde' },
      { id: 'intro', text: 'Von Tal zu Pass.' },
      { id: 'heroAlt', text: 'Bergsee' },
    ]);
    const parsed = JourneyAI.parseTranslatedFields({
      translations: [
        { id: 'title', text: 'Alpine Loop' },
        { id: 'intro', text: 'From valley to pass.' },
        { id: 'heroAlt', text: 'Mountain lake' },
      ],
    }, source, extracted.slots);
    expect(parsed).toEqual({
      title: 'Alpine Loop', intro: 'From valley to pass.',
      heroImage: { src: 'https://images.test/hero', width: 1200, height: 800, alt: 'Mountain lake', focus: { x: 40, y: 60 } },
    });

    // Rejects control characters on input.
    expect(JourneyAI.extractTranslationSlots({ title: 'Bad\u0000Title', intro: '', heroImage: null }).error).toBe('invalid_source');
    // Rejects over-limit translated title rather than silently cutting it.
    expect(() => JourneyAI.parseTranslatedFields({
      translations: [{ id: 'title', text: 'x'.repeat(201) }],
    }, { title: 'Ok', intro: '', heroImage: null }, [{ id: 'title', text: 'Ok' }])).toThrow('Invalid article translation response');
    // Rejects bidi-spoofing / zero-width / blank-invisible output in title, intro, and heroAlt.
    for (const bad of ['\u200B', '\u2800', 'Safe \u202E hidden']) {
      expect(() => JourneyAI.parseTranslatedFields({
        translations: [{ id: 'title', text: bad }],
      }, { title: 'Ok', intro: '', heroImage: null }, [{ id: 'title', text: 'Ok' }])).toThrow('Invalid article translation response');
      expect(() => JourneyAI.parseTranslatedFields({
        translations: [{ id: 'intro', text: bad }],
      }, { title: '', intro: 'Ok', heroImage: null }, [{ id: 'intro', text: 'Ok' }])).toThrow('Invalid article translation response');
      expect(() => JourneyAI.parseTranslatedFields({
        translations: [{ id: 'heroAlt', text: bad }],
      }, { title: '', intro: '', heroImage: { src: 'https://images.test/hero', width: 10, height: 10, alt: 'Ok' } },
      [{ id: 'heroAlt', text: 'Ok' }])).toThrow('Invalid article translation response');
    }
    // Leaves heroImage undefined when source has no hero image.
    const noHero = JourneyAI.parseTranslatedFields({
      translations: [{ id: 'title', text: 'Alpine Loop' }],
    }, { title: 'Alpenrunde', intro: '', heroImage: null }, [{ id: 'title', text: 'Alpenrunde' }]);
    expect(noHero).toEqual({ title: 'Alpine Loop', intro: '' });
    expect('heroImage' in noHero).toBe(false);
  });
});
