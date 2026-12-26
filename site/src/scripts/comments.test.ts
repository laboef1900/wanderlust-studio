// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { initComments, paintComments, parsePayload, submitOutcome, type CommentLabels } from './comments';
import { ui } from '../i18n/ui';

const labels: CommentLabels = {
  heading: 'Comments',
  empty: 'No comments yet.',
  closed: 'Comments are closed.',
  unavailable: 'Comments are unavailable right now.',
  nameLabel: 'Name',
  bodyLabel: 'Comment',
  submit: 'Send',
  submitting: 'Sending',
  submitted: 'Thanks, pending review',
  invalid: 'Invalid',
  rateLimited: 'Slow down',
  retry: 'Please send again',
  authorBadge: 'Author',
  privacy: 'Privacy',
  count: '{n} comments',
  countOne: '{n} comment',
};

const comment = (over: Partial<Parameters<typeof paintComments>[1][number]> = {}) => ({
  authorName: 'Ann',
  body: 'Hi',
  createdAt: '',
  isAuthor: false,
  postedLocale: 'en',
  ...over,
});

function mount(): HTMLElement {
  document.body.innerHTML = `
    <section data-comments-root>
      <div data-comments-list></div>
      <p data-comments-closed hidden></p>
      <form data-comments-form hidden>
        <input name="authorName" value="Ann" />
        <textarea name="body"></textarea>
        <input name="website" value="" />
        <div id="comments-notes">
          <p data-comments-check>Notice</p>
          <p data-comments-check-active hidden>Active</p>
        </div>
        <button type="submit">Send</button>
        <p data-comments-status></p>
      </form>
    </section>`;
  return document.querySelector('[data-comments-root]') as HTMLElement;
}

const jsonFetch = (payload: unknown, ok = true): typeof fetch =>
  (async () => ({ ok, status: ok ? 200 : 500, json: async () => payload }) as Response) as typeof fetch;

interface Recorded {
  url: string;
  init?: RequestInit;
}

/** GET answers `getPayload`; POST answers `postStatus` and records the request. */
function fetchPair(getPayload: unknown, postStatus: number | 'network', calls: Recorded[]): typeof fetch {
  return (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (init?.method === 'POST') {
      if (postStatus === 'network') throw new Error('offline');
      return { ok: postStatus < 300, status: postStatus, json: async () => ({}) } as Response;
    }
    return { ok: true, status: 200, json: async () => getPayload } as Response;
  }) as unknown as typeof fetch;
}

/** Every await in the island is a promise or a stubbed delay, so microtask turns settle it. */
async function flush(): Promise<void> {
  for (let i = 0; i < 100; i++) await Promise.resolve();
}

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('paintComments', () => {
  it.each([
    ['de', 0, 'Noch keine Kommentare.'],
    ['de', 1, '1 Kommentar'],
    ['de', 2, '2 Kommentare'],
    ['en', 0, 'No comments yet.'],
    ['en', 1, '1 comment'],
    ['en', 2, '2 comments'],
  ] as const)('renders %s grammar for %d comments', (locale, count, expected) => {
    const list = document.createElement('div');
    paintComments(list, Array.from({ length: count }, () => comment()), {
      ...labels,
      empty: ui[locale]['comments.empty'],
      count: ui[locale]['comments.count'],
      countOne: ui[locale]['comments.countOne'],
    }, locale);
    expect(list.querySelector(count === 0 ? '.comments__empty' : '.comments__count')?.textContent)
      .toBe(expected);
    expect(list.querySelectorAll('.comments__item')).toHaveLength(count);
    if (count === 0) expect(list.querySelector('.comments__count')).toBeNull();
  });

  it('keeps script and img onerror payloads as text', () => {
    const list = document.createElement('div');
    document.body.append(list);
    const name = '<img src=x onerror="window.__pwned=1">';
    const body = '<script>window.__pwned=1</script>';
    paintComments(list, [comment({ authorName: name, body, createdAt: '2026-09-01T10:00:00Z' })], labels, 'en');
    expect(list.querySelector('script')).toBeNull();
    expect(list.querySelector('img')).toBeNull();
    expect(list.querySelector('.comments__name')?.textContent).toBe(name);
    expect(list.textContent).toContain(body);
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
  });

  it('never turns addresses into links or markup, in a name or a comment', () => {
    const list = document.createElement('div');
    const body = 'See https://spam.example/a?b=1, www.spam.example and mail@spam.example [url=https://x.example]y[/url]';
    paintComments(list, [comment({ authorName: 'https://spam.example', body })], labels, 'en');
    expect(list.querySelector('a, img, script, iframe')).toBeNull();
    expect(list.querySelector('.comments__name')?.textContent).toBe('https://spam.example');
    expect(list.querySelector('.comments__body p')?.textContent).toBe(body);
  });

  it('splits line breaks into paragraphs by text', () => {
    const list = document.createElement('div');
    paintComments(list, [comment({ body: 'one\n\ntwo' })], labels, 'de');
    const paras = [...list.querySelectorAll('.comments__body > p')].map((p) => p.textContent);
    expect(paras).toEqual(['one', 'two']);
  });

  it('shows the empty message for no comments', () => {
    const list = document.createElement('div');
    paintComments(list, [], labels, 'en');
    expect(list.textContent).toBe('No comments yet.');
  });

  it('isAuthor adds the text badge; readers get none', () => {
    const list = document.createElement('div');
    paintComments(list, [comment(), comment({ authorName: 'Simon', isAuthor: true })], labels, 'en');
    const items = list.querySelectorAll('.comments__item');
    expect(items[0]?.querySelector('.comments__badge')).toBeNull();
    expect(items[1]?.querySelector('.comments__badge')?.textContent).toBe('Author');
    expect(items[1]?.classList.contains('comments__item--author')).toBe(true);
  });

  it('keeps other-locale comments visible and marks their lang', () => {
    const list = document.createElement('div');
    paintComments(list, [comment({ postedLocale: 'de' }), comment({ postedLocale: 'en' })], labels, 'en');
    const langs = [...list.querySelectorAll('.comments__body')].map((el) => el.getAttribute('lang'));
    expect(langs).toEqual(['de', 'en']);
  });

  it('renders the count with {n} substituted, in served (oldest-first) order', () => {
    const list = document.createElement('div');
    paintComments(list, [comment({ authorName: 'first' }), comment({ authorName: 'second' })], labels, 'en');
    expect(list.querySelector('.comments__count')?.textContent).toBe('2 comments');
    expect([...list.querySelectorAll('.comments__name')].map((n) => n.textContent)).toEqual(['first', 'second']);
  });
});

describe('initComments load', () => {
  it('fetches the relative /comments URL with tk', async () => {
    const root = mount();
    let url = '';
    const f = (async (u: string) => {
      url = u;
      return { ok: true, status: 200, json: async () => ({ enabled: true, comments: [] }) } as Response;
    }) as unknown as typeof fetch;
    await initComments(root, { translationKey: 'my key', locale: 'en', labels, fetchImpl: f });
    expect(url).toBe('/comments?tk=my+key');
  });

  it('enabled false hides form and keeps list', async () => {
    const root = mount();
    const payload = { enabled: false, comments: [comment()] };
    await initComments(root, { translationKey: 'tk', locale: 'en', labels, fetchImpl: jsonFetch(payload) });
    expect(root.querySelector<HTMLFormElement>('form')!.hidden).toBe(true);
    expect(root.querySelector('.comments__name')?.textContent).toBe('Ann');
    const closed = root.querySelector<HTMLElement>('[data-comments-closed]')!;
    expect(closed.hidden).toBe(false);
    expect(closed.textContent).toBe(labels.closed);
  });

  it('enabled true reveals the form and shows the empty message', async () => {
    const root = mount();
    await initComments(root, {
      translationKey: 'tk',
      locale: 'en',
      labels,
      fetchImpl: jsonFetch({ enabled: true, comments: [] }),
    });
    expect(root.querySelector<HTMLFormElement>('form')!.hidden).toBe(false);
    expect(root.querySelector<HTMLElement>('[data-comments-closed]')!.hidden).toBe(true);
    expect(root.querySelector('[data-comments-list]')?.textContent).toBe(labels.empty);
  });

  it('degrades to the unavailable message on fetch failure', async () => {
    for (const f of [
      jsonFetch({}, false),
      (async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch,
      jsonFetch('garbage'),
    ]) {
      const root = mount();
      await initComments(root, { translationKey: 'tk', locale: 'de', labels, fetchImpl: f });
      expect(root.querySelector('[data-comments-list]')?.textContent).toBe(labels.unavailable);
      expect(root.querySelector<HTMLFormElement>('form')!.hidden).toBe(true);
    }
  });

  it('parsePayload drops malformed entries and reads isAuthor/postedLocale, the form token and the checks flag', () => {
    expect(parsePayload(null)).toBeNull();
    const parsed = parsePayload({
      enabled: true,
      token: 'ct1.abc',
      checks: true,
      comments: [{ authorName: 1 }, { authorName: 'a', body: 'b', isAuthor: true, postedLocale: 'de' }],
    });
    expect(parsed?.comments).toEqual([{ authorName: 'a', body: 'b', createdAt: '', isAuthor: true, postedLocale: 'de' }]);
    expect(parsed).toMatchObject({ enabled: true, token: 'ct1.abc', checks: true });
    for (const token of [undefined, null, '', 7]) {
      expect(parsePayload({ enabled: true, token, comments: [] })).toMatchObject({ token: null, checks: false });
    }
  });
});

describe('initComments submit', () => {
  async function submit(postStatus: number | 'network') {
    const root = mount();
    const calls: Recorded[] = [];
    await initComments(root, {
      translationKey: 'tk',
      locale: 'de',
      labels,
      fetchImpl: fetchPair({ enabled: true, token: 'tok-1', checks: false, comments: [] }, postStatus, calls),
      now: () => 100_000,
      sleep: async () => {},
    });
    const form = root.querySelector<HTMLFormElement>('form')!;
    const button = form.querySelector<HTMLButtonElement>('button')!;
    form.querySelector<HTMLTextAreaElement>('textarea')!.value = 'Hello';
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(button.disabled).toBe(true);
    await flush();
    const status = root.querySelector('[data-comments-status]')!.textContent;
    return { root, form, button, calls, status };
  }

  it('posts the JSON body with the form token and no email', async () => {
    const { calls } = await submit(201);
    const post = calls.find((c) => c.init?.method === 'POST')!;
    expect(post.url).toBe('/comments');
    expect(JSON.parse(String(post.init?.body))).toEqual({
      translationKey: 'tk',
      postedLocale: 'de',
      authorName: 'Ann',
      body: 'Hello',
      website: '',
      token: 'tok-1',
    });
  });

  it('201 clears the form, shows submitted, does not optimistic-append', async () => {
    const { root, form, button, status } = await submit(201);
    expect(status).toBe(labels.submitted);
    expect(form.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe('');
    expect(root.querySelector('.comments__item')).toBeNull();
    expect(button.disabled).toBe(false);
  });

  it.each([
    [409, labels.closed],
    [429, labels.rateLimited],
    [403, labels.unavailable],
    [400, labels.invalid],
    [428, labels.retry],
    [500, labels.unavailable],
  ])('%d maps to its message and re-enables the button', async (code, expected) => {
    const { form, button, status } = await submit(code);
    expect(status).toBe(expected);
    expect(button.disabled).toBe(false);
    expect(form.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe('Hello');
  });

  it('409 also hides the form and shows closed', async () => {
    const { root, form } = await submit(409);
    expect(form.hidden).toBe(true);
    expect(root.querySelector<HTMLElement>('[data-comments-closed]')!.hidden).toBe(false);
  });

  it('network failure shows unavailable and re-enables the button', async () => {
    const { button, status } = await submit('network');
    expect(status).toBe(labels.unavailable);
    expect(button.disabled).toBe(false);
  });

  it('submitOutcome covers every mapped status', () => {
    expect(submitOutcome(201, labels)).toBe(labels.submitted);
    expect(submitOutcome(409, labels)).toBe(labels.closed);
    expect(submitOutcome(429, labels)).toBe(labels.rateLimited);
    expect(submitOutcome(403, labels)).toBe(labels.unavailable);
    expect(submitOutcome(400, labels)).toBe(labels.invalid);
    expect(submitOutcome(428, labels)).toBe(labels.retry);
  });
});

interface Reply {
  status: number;
  body?: unknown;
}

/** GETs answer `gets` in turn (the last one repeats); POSTs answer `posts` in turn. */
function scripted(gets: unknown[], posts: Reply[], calls: Recorded[]): typeof fetch {
  let g = 0;
  let p = 0;
  return (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (init?.method === 'POST') {
      const reply = posts[p++];
      if (!reply) throw new Error('unexpected POST');
      return { ok: reply.status < 300, status: reply.status, json: async () => reply.body ?? {} } as Response;
    }
    const payload = gets[Math.min(g++, gets.length - 1)];
    return { ok: true, status: 200, json: async () => payload } as Response;
  }) as unknown as typeof fetch;
}

const open = (token: string | null, checks = false) => ({ enabled: true, token, checks, comments: [] });

/** A mounted island on a controllable clock whose delays advance it instead of waiting. */
async function session(gets: unknown[], posts: Reply[]) {
  const root = mount();
  const calls: Recorded[] = [];
  const clock = { t: 0 };
  const slept: number[] = [];
  await initComments(root, {
    translationKey: 'tk',
    locale: 'en',
    labels,
    fetchImpl: scripted(gets, posts, calls),
    now: () => clock.t,
    sleep: async (ms) => { slept.push(ms); clock.t += ms; },
  });
  const form = root.querySelector<HTMLFormElement>('form')!;
  const textarea = form.querySelector<HTMLTextAreaElement>('textarea')!;
  return {
    root, form, textarea, clock, slept, calls,
    /** The reader types `text` and presses send. */
    async send(text = 'Hello') {
      textarea.value = text;
      form.dispatchEvent(new Event('submit', { cancelable: true }));
      await flush();
    },
    /** The reader presses send again, leaving whatever the form still holds. */
    async again() {
      form.dispatchEvent(new Event('submit', { cancelable: true }));
      await flush();
    },
    posted: () => calls.filter((c) => c.init?.method === 'POST').map((c) => JSON.parse(String(c.init!.body)) as Record<string, unknown>),
    getCount: () => calls.filter((c) => c.init?.method !== 'POST').length,
    status: () => root.querySelector('[data-comments-status]')!.textContent,
  };
}

describe('form token and the four-second floor', () => {
  it('waits until the token is 4.5 seconds old before the first send, and not at all once it is', async () => {
    const early = await session([open('tok-1')], [{ status: 201 }]);
    early.clock.t = 1000;
    await early.send();
    expect(early.slept).toEqual([3500]);
    expect(early.posted()).toEqual([expect.objectContaining({ token: 'tok-1', body: 'Hello' })]);
    const late = await session([open('tok-1')], [{ status: 201 }]);
    late.clock.t = 4500;
    await late.send();
    expect(late.slept).toEqual([]);
  });

  it('on a 428 keeps the text, sends nothing by itself and asks the reader to send again', async () => {
    const s = await session([open('tok-1')], [
      { status: 428, body: { error: 'token_required', token: 'tok-2' } },
      { status: 201 },
    ]);
    s.clock.t = 60_000;
    s.form.querySelector<HTMLInputElement>('[name="authorName"]')!.value = 'Léa';
    await s.send('Zeile eins\nZeile zwei');
    expect(s.posted()).toHaveLength(1);
    expect(s.status()).toBe(labels.retry);
    expect(s.textarea.value).toBe('Zeile eins\nZeile zwei');
    expect(s.form.querySelector<HTMLInputElement>('[name="authorName"]')!.value).toBe('Léa');
    expect(s.form.querySelector('button')!.disabled).toBe(false);
    expect(s.slept).toEqual([]);
    // The explicit second send uses the fresh token and, made a second later, waits for it to be old enough.
    s.clock.t = 61_000;
    await s.again();
    expect(s.posted()).toEqual([
      expect.objectContaining({ token: 'tok-1', authorName: 'Léa', body: 'Zeile eins\nZeile zwei' }),
      expect.objectContaining({ token: 'tok-2', authorName: 'Léa', body: 'Zeile eins\nZeile zwei' }),
    ]);
    expect(s.slept).toEqual([3500]);
    expect(s.status()).toBe(labels.submitted);
  });

  it('never posts a fresh token younger than four seconds, however fast the reader sends again', async () => {
    const s = await session([open('tok-1')], [{ status: 428, body: { token: 'tok-2' } }, { status: 201 }]);
    s.clock.t = 10_000;
    await s.send();
    await s.again();
    expect(s.slept).toEqual([4500]);
    expect(s.posted().map((p) => p.token)).toEqual(['tok-1', 'tok-2']);
  });

  it('a 428 without a token in its body refreshes with a GET, then waits for the explicit second send', async () => {
    const s = await session([open('tok-1'), open('tok-5')], [{ status: 428 }, { status: 201 }]);
    s.clock.t = 10_000;
    await s.send();
    expect(s.getCount()).toBe(2);
    expect(s.posted()).toHaveLength(1);
    expect(s.status()).toBe(labels.retry);
    await s.again();
    expect(s.posted().map((p) => p.token)).toEqual(['tok-1', 'tok-5']);
  });

  it('fetches a new token after an accepted comment and uses it without a 428', async () => {
    const s = await session([open('tok-1'), open('tok-9')], [{ status: 201 }, { status: 201 }]);
    s.clock.t = 10_000;
    await s.send('one');
    expect(s.getCount()).toBe(2);
    s.clock.t = 30_000;
    await s.send('two');
    expect(s.posted().map((p) => p.token)).toEqual(['tok-1', 'tok-9']);
    expect(s.slept).toEqual([]);
  });

  it('keeps the token across a refusal that comes before the token check', async () => {
    const s = await session([open('tok-1')], [{ status: 400 }, { status: 201 }]);
    s.clock.t = 10_000;
    await s.send('bad');
    expect(s.status()).toBe(labels.invalid);
    expect(s.getCount()).toBe(1);
    await s.send('fixed');
    expect(s.posted().map((p) => p.token)).toEqual(['tok-1', 'tok-1']);
  });

  it('a missing token is refreshed and the reader is asked to send again: nothing is posted', async () => {
    const s = await session([open(null), open('tok-7')], [{ status: 201 }]);
    await s.send();
    expect(s.posted()).toEqual([]);
    expect(s.getCount()).toBe(2);
    expect(s.status()).toBe(labels.retry);
    await s.again();
    expect(s.posted().map((p) => p.token)).toEqual(['tok-7']);
    expect(s.slept).toEqual([4500]);
  });

  it('no token and no way to get one: unavailable, no POST, text kept', async () => {
    const s = await session([open(null)], []);
    await s.send('Hello');
    expect(s.posted()).toEqual([]);
    expect(s.getCount()).toBe(2);
    expect(s.status()).toBe(labels.unavailable);
    expect(s.textarea.value).toBe('Hello');
  });

  it('does not replace a token for its age alone: a 24 hour old one is sent and the server decides', async () => {
    const s = await session([open('tok-1')], [{ status: 201 }]);
    s.clock.t = 24 * 60 * 60 * 1000;
    await s.send();
    expect(s.calls.map((c) => c.init?.method ?? 'GET')).toEqual(['GET', 'POST', 'GET']);
    expect(s.posted().map((p) => p.token)).toEqual(['tok-1']);
    expect(s.slept).toEqual([]);
  });

  it('shows the active-check line only while the server reports checks, and follows later answers', async () => {
    const line = (root: HTMLElement) => root.querySelector<HTMLElement>('[data-comments-check-active]')!;
    const off = await session([open('tok-1', false)], []);
    expect(line(off.root).hidden).toBe(true);
    const on = await session([open('tok-1', true), open('tok-2', false)], [{ status: 201 }]);
    expect(line(on.root).hidden).toBe(false);
    on.clock.t = 10_000;
    await on.send();
    expect(line(on.root).hidden).toBe(true);
    // The standing notice is never toggled: it is there before any data leaves the page.
    expect(on.root.querySelector<HTMLElement>('[data-comments-check]')!.hidden).toBe(false);
  });
});

describe('comments invariants', () => {
  it('never uses innerHTML, set:html or astro:content for comments; no email field', () => {
    // happy-dom rewrites import.meta.url, so resolve from the site root (vitest cwd).
    const script = readFileSync(resolve(process.cwd(), 'src/scripts/comments.ts'), 'utf8');
    const island = readFileSync(resolve(process.cwd(), 'src/components/CommentsIsland.astro'), 'utf8');
    for (const src of [script, island]) {
      expect(src).not.toMatch(/\.innerHTML\s*=|insertAdjacentHTML|outerHTML\s*=/);
      expect(src).not.toMatch(/set:html=/);
      expect(src).not.toMatch(/from\s+['"]astro:content['"]/);
      expect(src).not.toMatch(/PUBLIC_BASE_URL/);
    }
    expect(island).not.toMatch(/type="email"|name="email"/);
    expect(island).toMatch(/data-comments-url="\/comments"/);
    expect(island).toMatch(/<noscript>/);
    expect(island).toMatch(/for="comments-author-name"/);
    expect(island).toMatch(/aria-hidden="true"/);
    expect(island).not.toMatch(/class="hidden"/);
  });
});

describe('comment notices', () => {
  it('name the AI check and the 30-day removal of spam in both languages', () => {
    expect(ui.de['comments.privacy']).toContain('30 Tagen');
    expect(ui.en['comments.privacy']).toContain('30 days');
    expect(ui.de['comments.checkNotice']).toContain('KI-Dienst');
    expect(ui.en['comments.checkNotice']).toContain('AI service');
  });
});
