/**
 * Submission rules for the public comment form (comment-spam spec, contract 1).
 *
 * Two signals are decisive on their own: a filled honeypot and a valid form
 * token younger than four seconds. Everything else is a WEAK signal — a link,
 * HTML, BBCode, repeated text, a word from the owner's list — and is scored
 * together across the name and the comment: no weak signal reaches the
 * threshold alone, two or more do.
 *
 * @ai-warning Pure and synchronous: no network, no store, no logging. Reader
 * text goes in, a plain-text reason (or null) comes out. The reason is stored
 * and shown as TEXT only — never linkified, never rendered as HTML — and only
 * echoes the owner's own list words, never reader text. Rule spam never
 * enters the AI check.
 */

/** A form submitted younger than this is a script, not a reader. */
export const MIN_COMMENT_AGE_MS = 4000;
/** Weak-signal score at which a comment is treated as spam. */
export const COMMENT_SPAM_THRESHOLD = 4;
/** Longest stored reason, in UTF-16 units (the admin list shows it verbatim). */
export const RULE_REASON_MAX = 240;

const W_LINK_NAME = 3;
const W_LINK_BODY = 2;
const W_LINK_MANY = 3;
const W_MARKUP = 2;
const W_REPEAT = 2;
const W_ECHO = 2;
const W_WORD_FIRST = 2;
const W_WORD_MORE = 1;
const W_WORD_CAP = 5;
/** Three distinct links in one comment are worse than one. */
const MANY_LINKS = 3;

type Field = 'name' | 'comment';
interface Signal { weight: number; label: string }

/** Case, width, zero-width and format characters and ß folded away. */
const fold = (s: string): string => s.normalize('NFKC').replace(/\p{Cf}/gu, '').toLowerCase().replaceAll('ß', 'ss');

const TLDS = 'com|net|org|info|biz|xyz|top|shop|site|online|club|vip|link|click|store|ru|cn|tk|ml|ga|cf|gq|pw|cc|ws|bet|casino|loan|win|date|work|live|icu|buzz';
const URL_RE = new RegExp(
  String.raw`(?:\b(?:https?|hxxps?|ftp):\/\/|\bwww\.)[^\s<>"')\]]+` +
    String.raw`|\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:${TLDS})\b(?:\/[^\s<>"')\]]*)?`,
  'gu',
);
const HTML_TAGS = 'a|abbr|b|base|blockquote|body|br|button|center|code|div|em|embed|font|form|h[1-6]|head|hr|html|i|iframe|img|input|li|link|map|marquee|meta|object|ol|p|pre|script|source|span|strong|style|svg|table|td|th|tr|u|ul|video|audio';
const HTML_RE = new RegExp(String.raw`<\/?(?:${HTML_TAGS})(?:\s[^<>]*)?\/?>|<!--|\bhref\s*=`, 'iu');
const BBCODE_RE = /\[\/?(?:url|link|img|b|i|u|s|quote|code|list|\*|color|size|font|center|email|youtube|spoiler|table|tr|td)(?:[= ][^\]]*)?\]/iu;
const WORD_RE = /[\p{L}\p{N}]+/gu;
const WORD_CHAR = /^[\p{L}\p{N}]$/u;

function distinctLinks(folded: string): number {
  const found = new Set<string>();
  for (const m of folded.matchAll(URL_RE)) found.add(m[0].replace(/[.,;:!?]+$/u, ''));
  return found.size;
}

/** A comment-sized check for obviously duplicated text: runs, lines and repeated phrases. */
function isRepeated(folded: string): boolean {
  if (/(.)\1{14,}/su.test(folded)) return true;
  const lines = new Map<string, number>();
  for (const raw of folded.split('\n')) {
    const line = raw.replace(/\s+/gu, ' ').trim();
    if (line.length < 3) continue;
    const n = (lines.get(line) ?? 0) + 1;
    if (n >= 3) return true;
    lines.set(line, n);
  }
  const words = folded.match(WORD_RE) ?? [];
  if (words.length < 6) return false;
  for (let k = 1; k <= 3; k++) {
    const counts = new Map<string, number>();
    let best = 0;
    for (let i = 0; i + k <= words.length; i++) {
      const gram = words.slice(i, i + k).join(' ');
      const n = (counts.get(gram) ?? 0) + 1;
      counts.set(gram, n);
      if (n > best) best = n;
    }
    // One word five times, a phrase four times — and together at least half the text.
    if (best >= (k === 1 ? 5 : 4) && best * k * 2 >= words.length) return true;
  }
  return false;
}

const isWordChar = (s: string): boolean => WORD_CHAR.test(s);
const lastChar = (s: string): string => Array.from(s.slice(-2)).at(-1) ?? '';

/** Whole-word / whole-phrase containment; edges that are not letters or digits need no boundary. */
function containsWord(hay: string, needle: string): boolean {
  const first = String.fromCodePoint(needle.codePointAt(0)!);
  const last = lastChar(needle);
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + 1)) {
    const end = i + needle.length;
    if (isWordChar(first) && i > 0 && isWordChar(lastChar(hay.slice(0, i)))) continue;
    if (isWordChar(last) && end < hay.length && isWordChar(String.fromCodePoint(hay.codePointAt(end)!))) continue;
    return true;
  }
  return false;
}

interface Needle { folded: string; word: string }

function prepareNeedles(words: readonly string[]): Needle[] {
  const seen = new Set<string>();
  const out: Needle[] = [];
  for (const word of words) {
    const folded = fold(word).replace(/\s+/gu, ' ').trim();
    if (folded === '' || seen.has(folded)) continue;
    seen.add(folded);
    out.push({ folded, word });
  }
  return out;
}

function fieldSignals(field: Field, raw: string, needles: readonly Needle[]): Signal[] {
  const folded = fold(raw);
  const out: Signal[] = [];
  const links = distinctLinks(folded);
  if (links > 0) {
    const many = field === 'comment' && links >= MANY_LINKS;
    out.push({
      weight: field === 'name' ? W_LINK_NAME : many ? W_LINK_MANY : W_LINK_BODY,
      label: many ? `${links} links in ${field}` : `link in ${field}`,
    });
  }
  if (HTML_RE.test(raw)) out.push({ weight: W_MARKUP, label: `HTML in ${field}` });
  if (BBCODE_RE.test(raw)) out.push({ weight: W_MARKUP, label: `BBCode in ${field}` });
  if (isRepeated(folded)) out.push({ weight: W_REPEAT, label: `repeated text in ${field}` });
  const hay = folded.replace(/\s+/gu, ' ');
  const hits = needles.filter((n) => containsWord(hay, n.folded)).map((n) => n.word);
  if (hits.length > 0) {
    out.push({
      weight: Math.min(W_WORD_FIRST + (hits.length - 1) * W_WORD_MORE, W_WORD_CAP),
      label: `listed ${hits.length === 1 ? 'word' : 'words'} in ${field}: ${hits.slice(0, 5).join(', ')}`,
    });
  }
  return out;
}

export interface CommentRuleInput {
  name: string;
  body: string;
  /** The owner's literal words and phrases, matched case-insensitively as whole words. */
  spamWords: readonly string[];
}

export interface CommentScore {
  score: number;
  /** Plain-text labels of every signal that contributed, in the order found. */
  signals: readonly string[];
}

/** Weak-signal score across the name and the comment together. */
export function scoreComment({ name, body, spamWords }: CommentRuleInput): CommentScore {
  const needles = prepareNeedles(spamWords);
  const signals = [...fieldSignals('name', name, needles), ...fieldSignals('comment', body, needles)];
  // The same string in the name and the comment is one signal across both fields.
  const foldedName = fold(name).replace(/\s+/gu, ' ').trim();
  const foldedBody = fold(body).replace(/\s+/gu, ' ').trim();
  if (Array.from(foldedName).length >= 6 && (foldedBody === foldedName || foldedBody.split(foldedName).length > 2)) {
    signals.push({ weight: W_ECHO, label: 'name repeated in comment' });
  }
  return { score: signals.reduce((sum, s) => sum + s.weight, 0), signals: signals.map((s) => s.label) };
}

export interface CommentDecisionInput extends CommentRuleInput {
  /** The honeypot field held anything but whitespace. */
  honeypotFilled: boolean;
  /** Age of the redeemed form token; null when no token was redeemed. */
  tokenAgeMs: number | null;
}

/**
 * The reason a new comment goes straight to Spam, or null when it stays
 * Pending. Decisive signals come first, then the combined weak-signal score.
 */
export function commentRuleReason(input: CommentDecisionInput): string | null {
  if (input.honeypotFilled) return 'Honeypot field filled';
  if (input.tokenAgeMs !== null && input.tokenAgeMs < MIN_COMMENT_AGE_MS) {
    return `Submitted less than ${MIN_COMMENT_AGE_MS / 1000} seconds after the form loaded`;
  }
  const { score, signals } = scoreComment(input);
  if (score < COMMENT_SPAM_THRESHOLD) return null;
  const reason = `Rule score ${score} (spam from ${COMMENT_SPAM_THRESHOLD}): ${signals.join('; ')}`;
  return Array.from(reason).slice(0, RULE_REASON_MAX).join('');
}
