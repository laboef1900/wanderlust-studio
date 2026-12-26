/**
 * Reader-comments island (SPEC-UI-001; docs/superpowers/specs/2026-09-14-comments-design.md,
 * docs/superpowers/specs/2026-12-26-comment-spam.md).
 *
 * @ai-warning Comment fields are reader-authored. They reach the DOM ONLY via
 * `textContent` / text nodes — never any HTML-parsing sink (the invariant test
 * in comments.test.ts scans this file for them). Line breaks become paragraphs
 * by splitting text (decision 4). The endpoint is the relative `/comments`
 * path (same origin, no third party, no absolute host baked into static HTML).
 *
 * Wire contract (issue #206 / #208 / comment-spam spec):
 * `GET /comments?tk=` → `{ enabled, token, checks, comments }` — `token` is the
 * signed one-use form token (null for a closed thread), `checks` whether the
 * automatic Comment check is on right now.
 * `POST /comments` JSON `{ translationKey, postedLocale, authorName, body, website, token }`
 * → 201 accepted (never optimistic-appended; the same answer for every accepted
 * comment), 409 closed, 429 rate limited, 403 unavailable (Origin check),
 * 400 invalid, 428 `{ token }` token missing/expired/used — never resent
 * automatically: the typed text stays, the fresh token is kept and the reader
 * is asked to send again; that explicit second send waits until the token is
 * four seconds old, because the server treats a younger form as automated.
 */
import { countLabel } from '../i18n/count';

/**
 * The server refuses (as Spam) a form token younger than four seconds. The
 * island waits until 4.5 s after it RECEIVED a token — the margin covers
 * latency, since the server stamped it earlier.
 */
export const FORM_SETTLE_MS = 4500;

export interface CommentLabels {
  heading: string;
  empty: string;
  closed: string;
  unavailable: string;
  nameLabel: string;
  bodyLabel: string;
  submit: string;
  submitting: string;
  submitted: string;
  invalid: string;
  rateLimited: string;
  /** A 428: the form token lapsed. The text is kept and the reader is asked to send again. */
  retry: string;
  authorBadge: string;
  privacy: string;
  /** Contains `{n}`. */
  count: string;
  countOne: string;
}

export interface PublicComment {
  authorName: string;
  body: string;
  createdAt: string;
  isAuthor: boolean;
  postedLocale: string;
}

export interface CommentsPayload {
  enabled: boolean;
  /** Signed one-use form token; null when the thread is closed. */
  token: string | null;
  /** The automatic Comment check is on right now. */
  checks: boolean;
  comments: PublicComment[];
}

/** Validates an untrusted JSON payload into the shape the painter accepts. */
export function parsePayload(raw: unknown): CommentsPayload | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.comments)) return null;
  const comments: PublicComment[] = [];
  for (const c of obj.comments) {
    if (typeof c !== 'object' || c === null) continue;
    const r = c as Record<string, unknown>;
    const authorName = typeof r.authorName === 'string' ? r.authorName : r.name;
    if (typeof authorName !== 'string' || typeof r.body !== 'string') continue;
    comments.push({
      authorName,
      body: r.body,
      createdAt: typeof r.createdAt === 'string' ? r.createdAt : '',
      isAuthor: r.isAuthor === true,
      postedLocale: typeof r.postedLocale === 'string' ? r.postedLocale : '',
    });
  }
  return {
    enabled: obj.enabled === true,
    token: typeof obj.token === 'string' && obj.token !== '' ? obj.token : null,
    checks: obj.checks === true,
    comments,
  };
}

function formatDate(iso: string, locale: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString(locale === 'en' ? 'en-GB' : 'de-DE', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}

/** Paints comments (oldest first, as served) into `list` using text nodes only. */
export function paintComments(
  list: HTMLElement,
  comments: readonly PublicComment[],
  labels: CommentLabels,
  locale: string,
): void {
  const doc = list.ownerDocument;
  list.replaceChildren();
  if (comments.length === 0) {
    const p = doc.createElement('p');
    p.className = 'comments__empty';
    p.textContent = labels.empty;
    list.append(p);
    return;
  }
  const count = doc.createElement('p');
  count.className = 'comments__count';
  count.textContent = countLabel(comments.length, labels.countOne, labels.count)
    .replace('{n}', String(comments.length));
  list.append(count);

  const ol = doc.createElement('ol');
  ol.className = 'comments__list';
  for (const c of comments) {
    const li = doc.createElement('li');
    li.className = 'comments__item';
    if (c.isAuthor) li.classList.add('comments__item--author');
    const meta = doc.createElement('p');
    meta.className = 'comments__meta';
    const who = doc.createElement('span');
    who.className = 'comments__name';
    who.textContent = c.authorName;
    meta.append(who);
    if (c.isAuthor) {
      // Text label, not colour alone (WCAG 1.4.1).
      const badge = doc.createElement('span');
      badge.className = 'comments__badge';
      badge.textContent = labels.authorBadge;
      meta.append(doc.createTextNode(' '), badge);
    }
    const date = formatDate(c.createdAt, locale);
    if (date) {
      const time = doc.createElement('time');
      time.dateTime = c.createdAt;
      time.textContent = date;
      meta.append(doc.createTextNode(' · '), time);
    }
    li.append(meta);
    const bodyEl = doc.createElement('div');
    bodyEl.className = 'comments__body';
    // Shared thread: a comment posted under the other locale stays visible,
    // only its language is marked for assistive tech.
    if (c.postedLocale) bodyEl.setAttribute('lang', c.postedLocale);
    for (const para of c.body.split(/\r?\n\s*\r?\n|\r?\n/)) {
      if (!para.trim()) continue;
      const p = doc.createElement('p');
      p.textContent = para;
      bodyEl.append(p);
    }
    li.append(bodyEl);
    ol.append(li);
  }
  list.append(ol);
}

export interface CommentsOptions {
  translationKey: string;
  locale: string;
  labels: CommentLabels;
  fetchImpl?: typeof fetch;
  /** Clock and delay seams: the four-second rule is tested without waiting. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** A form token and the moment this page received it. */
interface FormToken {
  value: string;
  at: number;
}

function setStatus(status: HTMLElement | null, text: string): void {
  if (status) status.textContent = text;
}

function paintNotice(list: HTMLElement, className: string, text: string): void {
  list.replaceChildren();
  const p = list.ownerDocument.createElement('p');
  p.className = className;
  p.textContent = text;
  list.append(p);
}

/** Maps a POST response status to the reader-facing string (item 11). */
export function submitOutcome(status: number, labels: CommentLabels): string {
  switch (status) {
    case 201:
      return labels.submitted;
    case 409:
      return labels.closed;
    case 429:
      return labels.rateLimited;
    case 428:
      return labels.retry;
    case 400:
      return labels.invalid;
    case 403:
    default:
      return labels.unavailable;
  }
}

/** Loads and paints comments; wires the form. Resolves when the first paint is done. */
export async function initComments(root: HTMLElement, opts: CommentsOptions): Promise<void> {
  const list = root.querySelector<HTMLElement>('[data-comments-list]');
  const form = root.querySelector<HTMLFormElement>('[data-comments-form]');
  const status = root.querySelector<HTMLElement>('[data-comments-status]');
  const closed = root.querySelector<HTMLElement>('[data-comments-closed]');
  const checkActive = root.querySelector<HTMLElement>('[data-comments-check-active]');
  if (!list) return;
  const doFetch = opts.fetchImpl ?? fetch;
  const now = opts.now ?? Date.now;
  // Promise.withResolvers is too new for every reader's browser; the plain constructor is not.
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const qs = new URLSearchParams({ tk: opts.translationKey });

  async function load(): Promise<CommentsPayload | null> {
    try {
      const res = await doFetch(`/comments?${qs.toString()}`, { headers: { accept: 'application/json' } });
      return res.ok ? parsePayload(await res.json()) : null;
    } catch {
      return null;
    }
  }

  const payload = await load();
  if (!payload) {
    // The article above is static and unaffected; only the island degrades.
    paintNotice(list, 'comments__unavailable', opts.labels.unavailable);
    if (form) form.hidden = true;
    return;
  }

  // The always-visible notice already says what a check means; this line adds
  // that it is on right now, and follows every later answer from the server.
  const showChecks = (on: boolean) => { if (checkActive) checkActive.hidden = !on; };
  showChecks(payload.checks);

  paintComments(list, payload.comments, opts.labels, opts.locale);
  if (!form) return;
  form.hidden = !payload.enabled;
  if (!payload.enabled) {
    if (closed) {
      closed.textContent = opts.labels.closed;
      closed.hidden = false;
    }
    return;
  }

  let token: FormToken | null = payload.token ? { value: payload.token, at: now() } : null;
  let loading: Promise<FormToken | null> | null = null;

  /** A new token from the server; one request at a time, however many callers wait. */
  function reload(): Promise<FormToken | null> {
    loading ??= load()
      .then((fresh) => {
        if (fresh) showChecks(fresh.checks);
        token = fresh?.token ? { value: fresh.token, at: now() } : null;
        return token;
      })
      .finally(() => { loading = null; });
    return loading;
  }

  async function freshTokenOf(res: Response): Promise<FormToken | null> {
    try {
      const body: unknown = await res.json();
      const value = typeof body === 'object' && body !== null && 'token' in body ? body.token : undefined;
      return typeof value === 'string' && value !== '' ? { value, at: now() } : null;
    } catch {
      return null;
    }
  }

  /**
   * One send per explicit submit. A token that is missing or that the server
   * refused (expired, used) is never retried automatically: the text stays in
   * the form, a fresh token is kept and the answer is 428 — "send again". That
   * second, explicit send waits until its token is old enough. A token is never
   * replaced just for its age: the server alone decides when one has expired.
   * Resolves with the status to report, or null when no token can be had.
   */
  async function send(fields: Record<string, string>): Promise<number | null> {
    if (loading) await loading;
    if (!token) return (await reload()) ? 428 : null;
    const current = token;
    const wait = current.at + FORM_SETTLE_MS - now();
    if (wait > 0) await sleep(wait);
    const res = await doFetch('/comments', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ ...fields, token: current.value }),
    });
    if (res.status === 201) {
      token = null;
    } else if (res.status === 428) {
      token = await freshTokenOf(res);
      if (!token && !(await reload())) return null;
    }
    // Any other answer came ahead of the token check, so the token stays good.
    return res.status;
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const button = form.querySelector<HTMLButtonElement>('button[type="submit"]');
    const data = new FormData(form);
    const fields = {
      translationKey: opts.translationKey,
      postedLocale: opts.locale,
      authorName: String(data.get('authorName') ?? ''),
      body: String(data.get('body') ?? ''),
      website: String(data.get('website') ?? ''),
    };
    if (button) button.disabled = true;
    setStatus(status, opts.labels.submitting);
    send(fields)
      .then((code) => {
        setStatus(status, code === null ? opts.labels.unavailable : submitOutcome(code, opts.labels));
        if (code === 201) {
          form.reset();
          void reload();
        }
        if (code === 409) {
          form.hidden = true;
          if (closed) {
            closed.textContent = opts.labels.closed;
            closed.hidden = false;
          }
        }
      })
      .catch(() => {
        setStatus(status, opts.labels.unavailable);
      })
      .finally(() => {
        // #139: re-enable on every outcome.
        if (button) button.disabled = false;
      });
  });
}
