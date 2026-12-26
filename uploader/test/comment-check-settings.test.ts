import type { FastifyInstance } from 'fastify';
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TEST_TRUST } from './trusted-proxy-fixture.js';
import { idleBuildState } from './build-fixture.js';
import { ui } from '../../site/src/i18n/ui.js';
import { defaultProviders, slotFor, type AiProvider } from '../src/ai-providers.js';
import {
  COMMENT_CHECK_PROMPT_MAX_LENGTH, DEFAULT_COMMENT_CHECK_PROMPT, DEFAULT_COMMENT_SPAM_WORDS,
  commentCheckProviderError, commentSpamWordsError,
} from '../src/comment-check-settings.js';
import type { CommentVerdict } from '../src/comment-ai.js';
import type { CommentChecks } from '../src/comment-checks.js';
import type { BackupState, DbBackup } from '../src/backup.js';
import type { SiteBuilder } from '../src/build.js';
import { BacklogFullError, type EncodeQueue } from '../src/encode-queue.js';
import { createImportRunner, memoryImportJobStore } from '../src/import-jobs.js';
import { memoryMediaStore } from '../src/media-store.js';
import { memoryPageStore } from '../src/pages.js';
import { memoryPostStore } from '../src/posts.js';
import { memorySecretsStore, type SecretsStore } from '../src/secrets.js';
import { buildServer, type ServerConfig } from '../src/server.js';
import { memorySessionStore } from '../src/sessions.js';
import {
  createSettingsStore, defaultSettings, validate, SettingsError, type Settings, type SettingsStore,
} from '../src/settings.js';
import { isInstructionText } from '../src/translation-prompt.js';
import { memoryUserStore } from '../src/users.js';

/**
 * The Comment check is the one AI task the SERVER calls unattended, with reader text
 * (docs/superpowers/specs/2026-12-26-comment-spam.md). These pin its settings: an explicit
 * public-HTTPS provider (never the default, never local), bounded values, the provider
 * guards, an admin-only Test on the SAVED configuration, and no key reaching any browser path.
 */

const HOSTED: AiProvider = { id: 'hosted', name: 'Hosted', kind: 'custom', baseUrl: 'https://llm.example.com/v1' };
const withHosted = (patch: Partial<Settings> = {}): Settings => ({
  ...defaultSettings(), aiProviders: [...defaultProviders(), HOSTED], ...patch,
});

describe('Comment check defaults', () => {
  it('is off with no provider, a 100 call daily ceiling and a timeout inside the allowed range', () => {
    const d = defaultSettings();
    expect(d).toMatchObject({
      commentCheckEnabled: false, commentCheckProviderId: null, commentCheckModel: '', commentCheckDailyLimit: 100,
    });
    expect(d.commentCheckTimeoutMs).toBeGreaterThanOrEqual(1000);
    expect(d.commentCheckTimeoutMs).toBeLessThanOrEqual(120000);
    expect(d.commentCheckPrompt).toBe(DEFAULT_COMMENT_CHECK_PROMPT);
    expect(() => validate(d)).not.toThrow();
  });

  it('protects criticism, bad spelling, short comments and other languages in the default instructions', () => {
    expect(DEFAULT_COMMENT_CHECK_PROMPT).toMatch(/criticizes the story, the author or the trip/);
    expect(DEFAULT_COMMENT_CHECK_PROMPT).toMatch(/spelling or grammar mistakes/);
    expect(DEFAULT_COMMENT_CHECK_PROMPT).toMatch(/very short/);
    expect(DEFAULT_COMMENT_CHECK_PROMPT).toMatch(/German, English or any other language/);
    expect(DEFAULT_COMMENT_CHECK_PROMPT).toMatch(/unsure rather than spam/);
    expect(isInstructionText(DEFAULT_COMMENT_CHECK_PROMPT, COMMENT_CHECK_PROMPT_MAX_LENGTH)).toBe(true);
  });

  it('ships plain gambling, crypto and pharmacy terms in German and English that satisfy the list rule', () => {
    const words = defaultSettings().commentSpamWords;
    expect(words).toEqual([...DEFAULT_COMMENT_SPAM_WORDS]);
    for (const word of [
      'casino', 'gambling', 'pharmacy', 'bitcoin', 'crypto', 'viagra', 'free spins',
      'glücksspiel', 'kryptowährung', 'potenzmittel', 'sportwetten', 'online apotheke',
    ]) expect(words, word).toContain(word);
    expect(commentSpamWordsError(words)).toBeNull();
  });

  it('hands every caller its own list', () => {
    const a = defaultSettings();
    a.commentSpamWords.push('mutated');
    expect(defaultSettings().commentSpamWords).not.toContain('mutated');
    expect(DEFAULT_COMMENT_SPAM_WORDS).not.toContain('mutated');
  });
});

describe('Comment check validation', () => {
  it.each([
    ['commentCheckEnabled', 'true'], ['commentCheckEnabled', 1],
    ['commentCheckProviderId', ''], ['commentCheckProviderId', 'Not An Id'], ['commentCheckProviderId', 7],
    ['commentCheckModel', 7], ['commentCheckModel', ' padded '], ['commentCheckModel', 'two\nlines'], ['commentCheckModel', 'x'.repeat(101)],
    ['commentCheckTimeoutMs', 999], ['commentCheckTimeoutMs', 120001], ['commentCheckTimeoutMs', 1500.5], ['commentCheckTimeoutMs', '5000'],
    ['commentCheckDailyLimit', 0], ['commentCheckDailyLimit', 1001], ['commentCheckDailyLimit', 2.5], ['commentCheckDailyLimit', '100'],
    ['commentCheckPrompt', ''], ['commentCheckPrompt', '  \n '], ['commentCheckPrompt', 'a\u0000b'], ['commentCheckPrompt', '\u200b'],
    ['commentCheckPrompt', 'x'.repeat(4001)], ['commentCheckPrompt', null],
  ] as const)('rejects %s = %j', (field, value) => {
    expect(() => validate(withHosted({ [field]: value } as Partial<Settings>))).toThrow(SettingsError);
  });

  it.each([
    { commentCheckModel: '' }, { commentCheckModel: 'gpt-4o-mini' }, { commentCheckModel: 'x'.repeat(100) },
    { commentCheckTimeoutMs: 1000 }, { commentCheckTimeoutMs: 120000 },
    { commentCheckDailyLimit: 1 }, { commentCheckDailyLimit: 1000 },
    { commentCheckPrompt: 'x'.repeat(4000) }, { commentCheckPrompt: 'Mehrzeilig.\nMit Tab\tund Umlauten: äöü.' },
  ])('accepts the boundary %j', (patch) => {
    expect(() => validate(withHosted(patch))).not.toThrow();
  });

  it('applies the same list rule to the spam words on save', () => {
    const bad: unknown[] = [
      'casino', [''], [' padded'], ['trailing '], ['two  spaces'], ['tab\there'], ['line\nbreak'], ['zero\u200bwidth'],
      [7], [null], ['Casino', 'casino'], ['x'.repeat(81)],
      Array.from({ length: 501 }, (_, i) => 'word' + i),
    ];
    for (const value of bad) {
      expect(() => validate(withHosted({ commentSpamWords: value as string[] })), JSON.stringify(value).slice(0, 40)).toThrow(SettingsError);
    }
    for (const value of [[], ['x'.repeat(80)], Array.from({ length: 500 }, (_, i) => 'word' + i), ['free spins', 'Glücksspiel', 'ケーシー']]) {
      expect(() => validate(withHosted({ commentSpamWords: value }))).not.toThrow();
    }
  });
});

describe('Comment check provider assignment', () => {
  it.each([
    ['a custom hosted HTTPS provider', { kind: 'custom', baseUrl: 'https://llm.example.com/v1' }, true],
    ['a preset hosted provider', { kind: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1' }, true],
    ['a provider on a port', { kind: 'custom', baseUrl: 'https://llm.example.com:8443/v1' }, true],
    ['a public IP literal (judged by assertFetchableUrl)', { kind: 'custom', baseUrl: 'https://203.0.113.9/v1' }, true],
    ['local LM Studio', { kind: 'lm-studio', baseUrl: 'https://llm.example.com/v1' }, false],
    ['plain HTTP', { kind: 'custom', baseUrl: 'http://llm.example.com/v1' }, false],
    ['localhost', { kind: 'custom', baseUrl: 'https://localhost/v1' }, false],
    ['a localhost subdomain', { kind: 'custom', baseUrl: 'https://llm.localhost/v1' }, false],
    ['a single-label host', { kind: 'custom', baseUrl: 'https://intranet/v1' }, false],
    ['a .local name', { kind: 'custom', baseUrl: 'https://llm.local/v1' }, false],
    ['a .internal name', { kind: 'custom', baseUrl: 'https://llm.internal/v1' }, false],
    ['a private IPv4 literal', { kind: 'custom', baseUrl: 'https://10.0.0.5/v1' }, false],
    ['a loopback IPv4 literal', { kind: 'custom', baseUrl: 'https://127.0.0.1/v1' }, false],
    ['a link-local metadata address', { kind: 'custom', baseUrl: 'https://169.254.169.254/v1' }, false],
    ['an IPv6 loopback literal', { kind: 'custom', baseUrl: 'https://[::1]/v1' }, false],
    ['embedded credentials', { kind: 'custom', baseUrl: 'https://user:pw@llm.example.com/v1' }, false],
    ['an unparseable URL', { kind: 'custom', baseUrl: 'not a url' }, false],
  ] as const)('%s → %s', (_name, provider, usable) => {
    expect(commentCheckProviderError(provider) === null).toBe(usable);
    const s = withHosted({ aiProviders: [...defaultProviders(), { id: 'hosted', name: 'Hosted', ...provider }], commentCheckProviderId: 'hosted' });
    if (usable) expect(() => validate(s)).not.toThrow();
    else expect(() => validate(s)).toThrow(SettingsError);
  });

  it('names no provider by default: an empty assignment is not the default provider', () => {
    const s = withHosted({ aiDefaultProviderId: 'hosted' });
    expect(s.commentCheckProviderId).toBeNull();
    expect(() => validate(s)).not.toThrow();
    expect(() => validate({ ...s, commentCheckEnabled: true, commentCheckModel: 'm' })).toThrow(/Choose a provider/);
  });

  it('refuses an id outside the registry, and enabling without a provider or a model', () => {
    expect(() => validate(withHosted({ commentCheckProviderId: 'ghost' }))).toThrow(/one of the configured providers/);
    expect(() => validate(withHosted({ commentCheckEnabled: true, commentCheckModel: 'm' }))).toThrow(/Choose a provider/);
    expect(() => validate(withHosted({ commentCheckEnabled: true, commentCheckProviderId: 'hosted' }))).toThrow(/Choose a model/);
    expect(() => validate(withHosted({ commentCheckEnabled: true, commentCheckProviderId: 'hosted', commentCheckModel: 'm' }))).not.toThrow();
  });

  it('refuses a registry change that would leave the assigned provider unusable', () => {
    const s = withHosted({ commentCheckProviderId: 'hosted' });
    expect(() => validate({ ...s, aiProviders: [...defaultProviders(), { ...HOSTED, baseUrl: 'http://llm.example.com/v1' }] })).toThrow(/public HTTPS address/);
    expect(() => validate({ ...s, aiProviders: defaultProviders() })).toThrow(/one of the configured providers/);
  });
});

describe('Comment check persistence', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'comment-check-settings-')); });

  it('persists every field and loads it back unchanged', async () => {
    const path = join(dir, 'settings.json');
    const store = createSettingsStore({ path, defaults: defaultSettings() });
    store.update({
      aiProviders: [...defaultProviders(), HOSTED], commentCheckProviderId: 'hosted', commentCheckEnabled: true,
      commentCheckModel: 'small-model', commentCheckTimeoutMs: 2500, commentCheckDailyLimit: 7,
      commentCheckPrompt: 'Only clear promotion is spam.', commentSpamWords: ['free spins', 'Glücksspiel'],
    });
    const onDisk = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    expect(onDisk).toMatchObject({
      commentCheckEnabled: true, commentCheckProviderId: 'hosted', commentCheckModel: 'small-model',
      commentCheckTimeoutMs: 2500, commentCheckDailyLimit: 7, commentCheckPrompt: 'Only clear promotion is spam.',
      commentSpamWords: ['free spins', 'Glücksspiel'],
    });
    expect(createSettingsStore({ path, defaults: defaultSettings() }).get()).toEqual(store.get());
  });

  it('never lets a caller mutate the cached spam words', () => {
    const store = createSettingsStore({ path: join(dir, 'settings.json'), defaults: defaultSettings() });
    store.get().commentSpamWords.push('mutated');
    expect(store.get().commentSpamWords).not.toContain('mutated');
    const saved = store.update({ commentSpamWords: ['one'] });
    saved.commentSpamWords.push('two');
    expect(store.get().commentSpamWords).toEqual(['one']);
  });

  it('rejects a bad Comment check update and leaves the saved state alone', () => {
    const store = createSettingsStore({ path: join(dir, 'settings.json'), defaults: defaultSettings() });
    const before = store.get();
    expect(() => store.update({ commentCheckDailyLimit: 0 })).toThrow(SettingsError);
    expect(() => store.update({ commentCheckProviderId: 'lm-studio' })).toThrow(/public HTTPS address/);
    expect(store.get()).toEqual(before);
  });

  async function loadFile(contents: Record<string, unknown>) {
    const path = join(dir, 'settings.json');
    await writeFile(path, JSON.stringify(contents));
    const log = vi.fn();
    return { store: createSettingsStore({ path, defaults: defaultSettings(), log }), log };
  }

  it('does not follow the default provider when the file names none, even if the default is a hosted provider', async () => {
    const { store } = await loadFile({ aiProviders: [...defaultProviders(), HOSTED], aiDefaultProviderId: 'hosted' });
    expect(store.get()).toMatchObject({ aiDefaultProviderId: 'hosted', commentCheckProviderId: null, commentCheckEnabled: false });
  });

  it('drops a local provider assignment and turns the check off, logging the field name only', async () => {
    const { store, log } = await loadFile({ commentCheckProviderId: 'lm-studio', commentCheckEnabled: true, commentCheckModel: 'secret-model' });
    expect(store.get()).toMatchObject({ commentCheckProviderId: null, commentCheckEnabled: false, commentCheckModel: 'secret-model' });
    const lines = log.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('"commentCheckProviderId"'))).toBe(true);
    expect(lines.some((l) => l.includes('"commentCheckEnabled"'))).toBe(true);
    expect(lines.join('\n')).not.toContain('secret-model');
  });

  it('drops an assignment to a provider that no longer exists, or that was edited to plain HTTP', async () => {
    const dangling = await loadFile({ commentCheckProviderId: 'p-deadbeef', commentCheckEnabled: true, commentCheckModel: 'm' });
    expect(dangling.store.get()).toMatchObject({ commentCheckProviderId: null, commentCheckEnabled: false });
    const insecure = await loadFile({
      aiProviders: [...defaultProviders(), { ...HOSTED, baseUrl: 'http://llm.example.com/v1' }],
      commentCheckProviderId: 'hosted', commentCheckEnabled: true, commentCheckModel: 'm',
    });
    expect(insecure.store.get()).toMatchObject({ commentCheckProviderId: null, commentCheckEnabled: false });
  });

  it('turns an enabled check off when the file has no model, and keeps a complete one on', async () => {
    const noModel = await loadFile({ aiProviders: [...defaultProviders(), HOSTED], commentCheckProviderId: 'hosted', commentCheckEnabled: true });
    expect(noModel.store.get()).toMatchObject({ commentCheckProviderId: 'hosted', commentCheckEnabled: false });
    const complete = await loadFile({
      aiProviders: [...defaultProviders(), HOSTED], commentCheckProviderId: 'hosted', commentCheckEnabled: true, commentCheckModel: 'm',
    });
    expect(complete.store.get()).toMatchObject({ commentCheckProviderId: 'hosted', commentCheckEnabled: true, commentCheckModel: 'm' });
  });

  it('applies the same repair to a pre-registry file', async () => {
    const { store } = await loadFile({
      lmBaseUrl: 'http://localhost:1234/v1', commentCheckProviderId: 'lm-studio', commentCheckEnabled: true, commentCheckModel: 'm',
    });
    expect(store.get()).toMatchObject({ commentCheckProviderId: null, commentCheckEnabled: false });
  });

  it('replaces only the invalid field with its default and logs its name', async () => {
    const { store, log } = await loadFile({
      commentSpamWords: ['ok', 'OK'], commentCheckDailyLimit: 9, commentCheckPrompt: 'Keep this guidance.',
    });
    expect(store.get()).toMatchObject({
      commentSpamWords: [...DEFAULT_COMMENT_SPAM_WORDS], commentCheckDailyLimit: 9, commentCheckPrompt: 'Keep this guidance.',
    });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('"commentSpamWords"'));
  });
});

describe('Settings page rules mirror the server', () => {
  interface Page {
    PROMPT_MAX_LENGTH: number; WORDS_MAX: number; WORD_MAX_LENGTH: number;
    promptProblem(value: unknown): string | null;
    providerUsable(provider: { kind: string; baseUrl: string }): boolean;
    parseWords(text: string): { words: string[]; problem: { kind: string; line?: number; count?: number } | null };
    formatWords(words: unknown): string;
  }
  const win: { SettingsCommentCheck?: Page } = {};
  new Function('window', readFileSync('public/settings-comment-check.js', 'utf8'))(win);
  const page = win.SettingsCommentCheck!;

  it('judges instructions exactly as the server does', () => {
    const corpus: unknown[] = [
      '', ' ', '\n\t', 'ok', 'Mehrzeilig.\nMit Tab\tund Umlauten: äöü.', '\u200b', '\u2800', '\u00ad', 'a\u0000', '\u0001a', '\u009fa',
      '\ud800', 'ok\ud800', 'x'.repeat(4000), 'x'.repeat(4001), 123, null, undefined, ['x'],
    ];
    expect(page.PROMPT_MAX_LENGTH).toBe(COMMENT_CHECK_PROMPT_MAX_LENGTH);
    for (const value of corpus) {
      expect(page.promptProblem(value) === null, JSON.stringify(value)?.slice(0, 30)).toBe(isInstructionText(value, COMMENT_CHECK_PROMPT_MAX_LENGTH));
    }
  });

  it('offers a provider only when the server would accept it (it may be stricter, never looser)', () => {
    const providers = [
      { kind: 'custom', baseUrl: 'https://llm.example.com/v1' }, { kind: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1' },
      { kind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1' }, { kind: 'lm-studio', baseUrl: 'http://localhost:1234/v1' },
      { kind: 'custom', baseUrl: 'http://llm.example.com/v1' }, { kind: 'custom', baseUrl: 'https://localhost/v1' },
      { kind: 'custom', baseUrl: 'https://llm.localhost/v1' }, { kind: 'custom', baseUrl: 'https://intranet/v1' },
      { kind: 'custom', baseUrl: 'https://llm.local/v1' }, { kind: 'custom', baseUrl: 'https://llm.internal/v1' },
      { kind: 'custom', baseUrl: 'https://10.0.0.5/v1' }, { kind: 'custom', baseUrl: 'https://[::1]/v1' },
      { kind: 'custom', baseUrl: 'https://203.0.113.9/v1' }, { kind: 'custom', baseUrl: 'https://user:pw@llm.example.com/v1' },
      { kind: 'custom', baseUrl: 'not a url' },
    ] as const;
    for (const provider of providers) {
      const usable = commentCheckProviderError(provider) === null;
      if (page.providerUsable(provider)) expect(usable, provider.baseUrl).toBe(true);
      // Every DNS-named provider is judged the same on both sides.
      if (!/^https?:\/\/(?:[\d.]+|\[.*\])[:/]/.test(provider.baseUrl) && provider.baseUrl.startsWith('http')) {
        expect(page.providerUsable(provider), provider.baseUrl).toBe(usable);
      }
    }
    expect(page.providerUsable({ kind: 'custom', baseUrl: 'https://203.0.113.9/v1' })).toBe(false);
  });

  it('normalises the list the way the server accepts it, and names the first broken line', () => {
    const parsed = page.parseWords('Casino\r\n  free   spins \n\n casino \nBitcoin\r\tGlücksspiel');
    expect(parsed).toEqual({ words: ['Casino', 'free spins', 'Bitcoin', 'Glücksspiel'], problem: null });
    expect(commentSpamWordsError(parsed.words)).toBeNull();
    expect(page.parseWords('ok\n' + 'x'.repeat(81)).problem).toEqual({ kind: 'tooLong', line: 2 });
    expect(page.parseWords('ok\nzero\u200bwidth').problem).toEqual({ kind: 'hidden', line: 2 });
    expect(page.parseWords(Array.from({ length: 501 }, (_, i) => 'w' + i).join('\n')).problem).toEqual({ kind: 'tooMany', count: 501 });
    expect(page.parseWords(Array.from({ length: 500 }, (_, i) => 'w' + i).join('\n')).problem).toBeNull();
    expect(page.parseWords('').words).toEqual([]);
    expect(page.formatWords(['a', 'b c'])).toBe('a\nb c');
    expect(page.formatWords(null)).toBe('');
    expect(page.parseWords(page.formatWords(DEFAULT_COMMENT_SPAM_WORDS)).words).toEqual([...DEFAULT_COMMENT_SPAM_WORDS]);
  });
});

describe('Settings page copy', () => {
  const html = readFileSync('public/settings.html', 'utf8');
  const keys = new Set([
    ...[...html.matchAll(/data-settings-copy="([^"]+)"/g)].map((m) => m[1]!),
    ...[...html.matchAll(/copy\.(settings(?:CommentCheck|SpamWords)\w*)/g)].map((m) => m[1]!),
    ...[...html.matchAll(/'(settings(?:CommentCheck|SpamWords)\w*)'/g)].map((m) => m[1]!),
  ]);

  it('defines every key the page uses in both languages', () => {
    expect([...keys].length).toBeGreaterThan(40);
    for (const key of keys) {
      for (const locale of ['de', 'en'] as const) {
        expect(ui[locale][`editor.chrome.${key}` as keyof typeof ui.de], `${locale} ${key}`).toBeTypeOf('string');
      }
    }
  });

  it('fills the same {placeholders} in German and English', () => {
    const names = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const key of Object.keys(ui.en).filter((k) => /^editor\.chrome\.settings(CommentCheck|SpamWords)/.test(k))) {
      expect(names(ui.de[key as keyof typeof ui.de]), key).toEqual(names(ui.en[key as keyof typeof ui.en]));
    }
  });

  it('discloses the server-side exception in the provider help and keeps the key out of storage', () => {
    expect(html).toMatch(/The one exception is Comment check/);
    expect(html).not.toMatch(/localStorage|sessionStorage|console\./);
  });
});

// ---- routes -----------------------------------------------------------------------

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'comment-check-routes-')); });

function fakeStore(init: Settings = { ...defaultSettings(), importDelayMs: 0, importRetries: 0 }): SettingsStore {
  let cur = { ...init };
  return { get: () => ({ ...cur, commentSpamWords: [...cur.commentSpamWords] }), update: (p) => { cur = validate({ ...cur, ...p }); return { ...cur }; } };
}

const idleBuilder: SiteBuilder = {
  ...idleBuildState,
  build: async () => ({ ok: true, attemptId: 'r1', release: 'r1' }),
  hasRelease: () => true,
  quiesce: async () => {},
};

function stubBackup(): DbBackup {
  const state: BackupState = {};
  return {
    dir: '/tmp/none', runNow: async () => ({ ...state }), running: () => false, sweepTempFiles: () => [], list: () => [],
    listImageArchives: () => [], listRouteArchives: () => [], quiesce: async () => {}, state: () => ({ ...state }),
  };
}

const queue: EncodeQueue = {
  withAdmission: (_key, operation) => operation(),
  availableCapacity: () => 0, onCapacity: () => () => {},
  enqueue: () => { throw new BacklogFullError(); },
  isActive: () => false, recover: async () => 0, drain: async () => {}, quiesce: async () => {}, idle: async () => {},
  stats: () => ({ pending: 0, running: 0 }),
};

type TestFn = CommentChecks['test'];
function checksWith(test: TestFn): CommentChecks {
  return { wake: () => {}, recheck: async () => true, test };
}

type Cookie = { sid: string };
interface Harness {
  app: FastifyInstance;
  settings: SettingsStore;
  secrets: SecretsStore;
  authed(isAdmin: boolean): Promise<Cookie>;
}

function build(extra: Partial<ServerConfig> = {}): Harness {
  const users = memoryUserStore();
  const sessions = memorySessionStore();
  const secrets = memorySecretsStore();
  const settings = extra.settings ?? fakeStore();
  const app = buildServer({
    trustProxy: TEST_TRUST,
    storageDir: dir, baseUrl: 'https://img.simonswanderlust.com',
    users, sessions, settings, secrets,
    posts: memoryPostStore(), pages: memoryPageStore(),
    media: memoryMediaStore({ baseUrl: 'https://img.simonswanderlust.com' }),
    encodeQueue: queue,
    importJobs: createImportRunner({ store: memoryImportJobStore(), log: () => {} }),
    imgHost: 'img.simonswanderlust.com', siteDir: join(dir, 'site'),
    builder: idleBuilder, backupDir: join(dir, 'backup'), dbBackup: stubBackup(), dbCheck: async () => {},
    ...extra,
  });
  const authed = async (isAdmin: boolean) => {
    const u = await users.create({ username: isAdmin ? 'admin' : 'writer', password: 'password123456', isAdmin });
    return { sid: await sessions.create(u.id, 60_000) };
  };
  return { app, settings, secrets, authed };
}

const json = { 'content-type': 'application/json' };

async function addProvider(b: Harness, cookies: Cookie, payload: Record<string, unknown>): Promise<string> {
  const res = await b.app.inject({ method: 'POST', url: '/ai-providers', cookies, headers: json, payload });
  expect(res.statusCode, res.body).toBe(201);
  return (res.json().aiProviders as { id: string; name: string }[]).find((p) => p.name === payload.name)!.id;
}

const HOSTED_PAYLOAD = { name: 'Hosted', kind: 'custom', baseUrl: 'https://llm.example.com/v1', apiKey: 'sk-check-secret' };
const post = (b: Harness, cookies: Cookie, payload: unknown) =>
  b.app.inject({ method: 'POST', url: '/settings', cookies, headers: json, payload: payload as object });

describe('GET/POST /settings for the Comment check', () => {
  it('serves the defaults to an admin, with the default instructions and word list for Reset', async () => {
    const b = build();
    const res = await b.app.inject({ url: '/settings', cookies: await b.authed(true) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      commentCheckEnabled: false, commentCheckProviderId: null, commentCheckModel: '', commentCheckDailyLimit: 100,
      commentCheckPrompt: DEFAULT_COMMENT_CHECK_PROMPT, commentCheckPromptDefault: DEFAULT_COMMENT_CHECK_PROMPT,
      commentSpamWords: [...DEFAULT_COMMENT_SPAM_WORDS], commentSpamWordsDefault: [...DEFAULT_COMMENT_SPAM_WORDS],
    });
  });

  it('saves every field together, answers with the saved values and persists them', async () => {
    const b = build();
    const cookies = await b.authed(true);
    const id = await addProvider(b, cookies, HOSTED_PAYLOAD);
    const res = await post(b, cookies, {
      commentCheckProviderId: id, commentCheckEnabled: true, commentCheckModel: 'small-model', commentCheckTimeoutMs: 20000,
      commentCheckPrompt: 'Only clear promotion is spam.', commentCheckDailyLimit: 25, commentSpamWords: ['free spins', 'Glücksspiel'],
    });
    expect(res.statusCode, res.body).toBe(200);
    const expected = {
      commentCheckProviderId: id, commentCheckEnabled: true, commentCheckModel: 'small-model', commentCheckTimeoutMs: 20000,
      commentCheckPrompt: 'Only clear promotion is spam.', commentCheckDailyLimit: 25, commentSpamWords: ['free spins', 'Glücksspiel'],
    };
    expect(res.json()).toMatchObject(expected);
    expect(b.settings.get()).toMatchObject(expected);
    expect((await b.app.inject({ url: '/settings', cookies })).json()).toMatchObject(expected);
  });

  it('saves the spam words alone from the Comments tab without touching the check', async () => {
    const b = build();
    const cookies = await b.authed(true);
    const before = b.settings.get();
    const res = await post(b, cookies, { commentsEnabled: true, commentSpamWords: ['casino', 'bitcoin'] });
    expect(res.statusCode).toBe(200);
    expect(b.settings.get()).toMatchObject({
      commentsEnabled: true, commentSpamWords: ['casino', 'bitcoin'],
      commentCheckEnabled: false, commentCheckPrompt: before.commentCheckPrompt, commentCheckDailyLimit: 100,
    });
  });

  it.each([
    ['a local provider', (_id: string) => ({ commentCheckProviderId: 'lm-studio' }), /public HTTPS address/],
    ['an unknown provider', (_id: string) => ({ commentCheckProviderId: 'p-deadbeef' }), /one of the configured providers/],
    ['enabling without a provider', (_id: string) => ({ commentCheckEnabled: true, commentCheckModel: 'm' }), /Choose a provider/],
    ['enabling without a model', (id: string) => ({ commentCheckEnabled: true, commentCheckProviderId: id }), /Choose a model/],
    ['a zero daily limit', (_id: string) => ({ commentCheckDailyLimit: 0 }), /daily limit/],
    ['a too-short timeout', (_id: string) => ({ commentCheckTimeoutMs: 500 }), /timeout/],
    ['blank instructions', (_id: string) => ({ commentCheckPrompt: '   ' }), /instructions are required/],
    ['a duplicate spam word', (_id: string) => ({ commentSpamWords: ['Casino', 'casino'] }), /unique/],
    ['spam words as one string', (_id: string) => ({ commentSpamWords: 'casino\nbitcoin' }), /Spam words/],
  ])('refuses %s and saves nothing else from that request', async (_name, payload, message) => {
    const b = build();
    const cookies = await b.authed(true);
    const id = await addProvider(b, cookies, HOSTED_PAYLOAD);
    const before = b.settings.get();
    const res = await post(b, cookies, { ...payload(id), backupSchedule: 'weekly' });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json().error).toMatch(message);
    expect(b.settings.get()).toEqual(before);
  });

  it('refuses to turn the check on while the assigned provider has no stored key, whatever its kind', async () => {
    const b = build();
    const cookies = await b.authed(true);
    const id = await addProvider(b, cookies, { name: 'Keyless', kind: 'custom', baseUrl: 'https://keyless.example.com/v1' });
    const enable = { commentCheckProviderId: id, commentCheckEnabled: true, commentCheckModel: 'm' };
    const refused = await post(b, cookies, enable);
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error).toMatch(/API key/);
    expect(b.settings.get()).toMatchObject({ commentCheckEnabled: false, commentCheckProviderId: null });
    // Assigning it while off is allowed; adding the key then makes turning it on possible.
    expect((await post(b, cookies, { ...enable, commentCheckEnabled: false })).statusCode).toBe(200);
    await b.secrets.set(slotFor(id), 'sk-added-later');
    expect((await post(b, cookies, enable)).statusCode).toBe(200);
    expect(b.settings.get().commentCheckEnabled).toBe(true);
  });

  it('is admin-only', async () => {
    const b = build();
    const author = await b.authed(false);
    expect((await b.app.inject({ url: '/settings' })).statusCode).toBe(401);
    expect((await b.app.inject({ url: '/settings', cookies: author })).statusCode).toBe(403);
    expect((await post(b, author, { commentCheckDailyLimit: 5 })).statusCode).toBe(403);
    expect(b.settings.get().commentCheckDailyLimit).toBe(100);
  });
});

describe('Comment check and /ai-config', () => {
  it('exposes neither its configuration nor its provider key to any browser AI path', async () => {
    const b = build();
    const admin = await b.authed(true);
    const id = await addProvider(b, admin, HOSTED_PAYLOAD);
    expect((await post(b, admin, {
      commentCheckProviderId: id, commentCheckEnabled: true, commentCheckModel: 'distinct-check-model',
      commentCheckPrompt: 'distinct check guidance',
    })).statusCode).toBe(200);
    for (const url of ['/ai-config', '/ai-config?purpose=caption', '/ai-config?purpose=translation', '/ai-config?purpose=drafting']) {
      const res = await b.app.inject({ url, cookies: admin });
      expect(res.statusCode, url).toBe(200);
      for (const leak of ['sk-check-secret', 'commentCheck', 'distinct-check-model', 'distinct check guidance', id]) {
        expect(res.body, `${url} must not contain ${leak}`).not.toContain(leak);
      }
    }
    const unknown = await b.app.inject({ url: '/ai-config?purpose=commentCheck', cookies: admin });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.body).not.toContain('sk-check-secret');
  });

  it('never returns a key from the Settings read or the Comment check save', async () => {
    const b = build();
    const admin = await b.authed(true);
    const id = await addProvider(b, admin, HOSTED_PAYLOAD);
    const saved = await post(b, admin, { commentCheckProviderId: id, commentCheckEnabled: true, commentCheckModel: 'm' });
    const read = await b.app.inject({ url: '/settings', cookies: admin });
    expect(saved.body).not.toContain('sk-check-secret');
    expect(read.body).not.toContain('sk-check-secret');
    expect(read.json().aiProviders.find((p: { id: string }) => p.id === id)).toMatchObject({ hasApiKey: true });
  });
});

describe('providers assigned to the Comment check', () => {
  async function assigned() {
    const b = build();
    const admin = await b.authed(true);
    const id = await addProvider(b, admin, HOSTED_PAYLOAD);
    expect((await post(b, admin, { commentCheckProviderId: id, commentCheckEnabled: true, commentCheckModel: 'm' })).statusCode).toBe(200);
    const put = (payload: unknown) => b.app.inject({ method: 'PUT', url: `/ai-providers/${id}`, cookies: admin, headers: json, payload: payload as object });
    return { b, admin, id, put };
  }

  it('cannot be deleted while assigned, naming the use case', async () => {
    const { b, admin, id } = await assigned();
    const res = await b.app.inject({ method: 'DELETE', url: `/ai-providers/${id}`, cookies: admin });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'provider_in_use', useCases: ['commentCheck'] });
    expect(b.settings.get().aiProviders.map((p) => p.id)).toContain(id);
    expect(await b.secrets.has(slotFor(id))).toBe(true);
  });

  it('keeps its destination and its key: a new URL or a key removal is refused', async () => {
    const { b, id, put } = await assigned();
    for (const payload of [{ baseUrl: 'https://elsewhere.example.com/v1' }, { apiKey: null }, { apiKey: '' }, { baseUrl: 'http://llm.example.com/v1' }]) {
      const res = await put(payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(409);
      expect(res.json()).toMatchObject({ code: 'provider_in_use', useCases: ['commentCheck'] });
    }
    expect(b.settings.get().aiProviders.find((p) => p.id === id)!.baseUrl).toBe('https://llm.example.com/v1');
    expect(await b.secrets.get(slotFor(id))).toBe('sk-check-secret');
  });

  it('still allows a rename and a key rotation for the same destination', async () => {
    const { b, id, put } = await assigned();
    const renamed = await put({ name: 'Renamed' });
    expect(renamed.statusCode).toBe(200);
    expect((await put({ apiKey: 'sk-rotated' })).statusCode).toBe(200);
    expect(await b.secrets.get(slotFor(id))).toBe('sk-rotated');
    expect(b.settings.get()).toMatchObject({ commentCheckProviderId: id, commentCheckEnabled: true });
    expect(b.settings.get().aiProviders.find((p) => p.id === id)!.name).toBe('Renamed');
  });

  it('is released by unassigning it: the URL can then change and the provider can be deleted', async () => {
    const { b, admin, id, put } = await assigned();
    expect((await post(b, admin, { commentCheckEnabled: false, commentCheckProviderId: null })).statusCode).toBe(200);
    expect((await put({ baseUrl: 'https://elsewhere.example.com/v1' })).statusCode).toBe(200);
    expect((await b.app.inject({ method: 'DELETE', url: `/ai-providers/${id}`, cookies: admin })).statusCode).toBe(200);
  });

  it('does not make the Comment check follow a new default provider', async () => {
    const { b, admin } = await assigned();
    const other = await addProvider(b, admin, { name: 'Other', kind: 'custom', baseUrl: 'https://other.example.com/v1', apiKey: 'sk-other' });
    expect((await post(b, admin, { aiDefaultProviderId: other })).statusCode).toBe(200);
    expect(b.settings.get().commentCheckProviderId).not.toBe(other);
  });
});

describe('POST /settings/comment-check/test', () => {
  const verdict: CommentVerdict = { verdict: 'unsure', confidence: 0.42, reason: 'Short generic praise.' };

  async function configured(test: TestFn, commentCheckEnabled = false) {
    const b = build({ commentChecks: checksWith(test) });
    const admin = await b.authed(true);
    const id = await addProvider(b, admin, HOSTED_PAYLOAD);
    expect((await post(b, admin, { commentCheckProviderId: id, commentCheckModel: 'm', commentCheckEnabled })).statusCode).toBe(200);
    const run = (payload?: unknown) => b.app.inject({
      method: 'POST', url: '/settings/comment-check/test', cookies: admin,
      ...(payload === undefined ? {} : { headers: json, payload: payload as object }),
    });
    return { b, admin, run };
  }

  it('runs the built-in sample through the saved configuration even while the check is off', async () => {
    const test = vi.fn<TestFn>(async () => verdict);
    const { b, run } = await configured(test);
    expect(b.settings.get().commentCheckEnabled).toBe(false);
    const res = await run();
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual(verdict);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(test).toHaveBeenCalledTimes(1);
    expect(test).toHaveBeenCalledWith();
    expect(res.body).not.toContain('sk-check-secret');
    expect(res.body).not.toContain('llm.example.com');
  });

  it('takes no input: a caller-supplied provider, URL, key or sample is refused before any call', async () => {
    const test = vi.fn<TestFn>(async () => verdict);
    const { run } = await configured(test);
    for (const payload of [{ providerId: 'lm-studio' }, { baseUrl: 'https://evil.example.com' }, { apiKey: 'k' }, { text: 'hello' }, [], 'x']) {
      const res = await run(payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect(test).not.toHaveBeenCalled();
  });

  it('asks for a saved provider and model first, and makes no call without them', async () => {
    const test = vi.fn<TestFn>(async () => verdict);
    const b = build({ commentChecks: checksWith(test) });
    const admin = await b.authed(true);
    const res = await b.app.inject({ method: 'POST', url: '/settings/comment-check/test', cookies: admin });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('comment_check_not_configured');
    const id = await addProvider(b, admin, HOSTED_PAYLOAD);
    await post(b, admin, { commentCheckProviderId: id });
    expect((await b.app.inject({ method: 'POST', url: '/settings/comment-check/test', cookies: admin })).statusCode).toBe(409);
    expect(test).not.toHaveBeenCalled();
  });

  it('is unavailable without a Comment check service, and admin-only', async () => {
    const test = vi.fn<TestFn>(async () => verdict);
    const bare = build();
    expect((await bare.app.inject({ method: 'POST', url: '/settings/comment-check/test', cookies: await bare.authed(true) })).statusCode).toBe(503);
    const { b, run } = await configured(test);
    const author = await b.authed(false);
    expect((await b.app.inject({ method: 'POST', url: '/settings/comment-check/test' })).statusCode).toBe(401);
    expect((await b.app.inject({ method: 'POST', url: '/settings/comment-check/test', cookies: author })).statusCode).toBe(403);
    expect(test).not.toHaveBeenCalled();
    expect((await run()).statusCode).toBe(200);
  });

  it('reports the exhausted budget and a failed call with fixed sentences, never provider detail', async () => {
    const limited = await configured(async () => 'limit');
    const limit = await limited.run();
    expect(limit.statusCode).toBe(429);
    expect(limit.json()).toMatchObject({ code: 'comment_check_limit' });
    const failed = await configured(async () => 'failed');
    expect((await failed.run()).statusCode).toBe(502);
    expect((await failed.run()).json()).toMatchObject({ code: 'comment_check_failed' });
    const thrown = await configured(async () => { throw new Error('provider said sk-check-secret at https://llm.example.com'); });
    const res = await thrown.run();
    expect(res.statusCode).toBe(502);
    expect(res.json().code).toBe('comment_check_failed');
    expect(res.body).not.toContain('sk-check-secret');
    expect(res.body).not.toContain('llm.example.com');
  });

  it('runs one test at a time and accepts the next after it finishes', async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<CommentVerdict>();
    const test = vi.fn<TestFn>();
    test.mockReturnValueOnce(gate).mockResolvedValue(verdict);
    const { run } = await configured(test);
    const first = run();
    await vi.waitFor(() => expect(test).toHaveBeenCalledTimes(1));
    const second = await run();
    expect(second.statusCode).toBe(429);
    expect(second.json().code).toBe('comment_check_busy');
    release(verdict);
    expect((await first).statusCode).toBe(200);
    expect((await run()).statusCode).toBe(200);
    expect(test).toHaveBeenCalledTimes(2);
  });

  it('frees the slot when the service throws', async () => {
    const test = vi.fn<TestFn>();
    test.mockRejectedValueOnce(new Error('boom')).mockResolvedValue(verdict);
    const { run } = await configured(test);
    expect((await run()).statusCode).toBe(502);
    expect((await run()).statusCode).toBe(200);
  });
});
