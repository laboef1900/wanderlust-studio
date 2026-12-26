import { isIP } from 'node:net';
import { isRemoteKind, type AiProvider } from './ai-providers.js';
import { assertFetchableUrl } from './safe-fetch.js';
import { isInstructionText } from './translation-prompt.js';

/**
 * Settings rules for the reader Comment check (docs/superpowers/specs/2026-12-26-comment-spam.md).
 * Unlike every other AI task this one is called by the server, unattended, so
 * its provider is always an explicit registry entry on a public HTTPS address:
 * there is no "follow the default" and no local provider.
 */

/** UTF-16 units, the unit of the Settings counter. */
export const COMMENT_CHECK_PROMPT_MAX_LENGTH = 4000;
export const COMMENT_CHECK_MODEL_MAX_LENGTH = 100;
export const COMMENT_CHECK_TIMEOUT_MIN_MS = 1000;
export const COMMENT_CHECK_TIMEOUT_MAX_MS = 120000;
export const COMMENT_CHECK_DEFAULT_TIMEOUT_MS = 30000;
export const COMMENT_CHECK_DAILY_LIMIT_MIN = 1;
export const COMMENT_CHECK_DAILY_LIMIT_MAX = 1000;
export const COMMENT_CHECK_DEFAULT_DAILY_LIMIT = 100;
export const COMMENT_SPAM_WORDS_MAX = 500;
export const COMMENT_SPAM_WORD_MAX_LENGTH = 80;

/**
 * Owner guidance that leads the check's instructions. The code-owned data
 * delimiting, the verdict contract and the rule that instructions beat
 * comment text are always appended after it, so editing this cannot weaken them.
 */
export const DEFAULT_COMMENT_CHECK_PROMPT = [
  'You help the owner of a personal travel blog decide whether a reader comment is spam.',
  'Spam is unsolicited advertising, link or contact-detail promotion, gambling, cryptocurrency, loan, pharmacy or adult offers, scams, SEO or backlink requests, and automated or generic text with no connection to the story.',
  'Never treat a comment as spam because it criticizes the story, the author or the trip, disagrees, is negative or blunt, contains spelling or grammar mistakes, is very short (one word, a greeting, an emoji, "nice photos"), or is written in German, English or any other language.',
  'A genuine personal reaction is ok, even when it is harsh or poorly written.',
  'Mark a comment as spam only when promotion or fraud is clearly its purpose. When you are unsure, say unsure rather than spam.',
].join(' ');

/**
 * Literal words and phrases (matched case-insensitively) that make a comment more
 * suspicious, never decisive on their own. Gambling, crypto and pharmacy offers in German and English.
 */
export const DEFAULT_COMMENT_SPAM_WORDS: readonly string[] = [
  // gambling
  'casino', 'kasino', 'gambling', 'glücksspiel', 'online casino', 'online-casino', 'casino online', 'casino bonus', 'free spins',
  'freispiele', 'no deposit bonus', 'einzahlungsbonus', 'slot gacor', 'slots online', 'spielautomaten', 'sportwetten',
  'wettanbieter', 'wettbonus', 'sportsbook', 'online poker', 'poker online', 'roulette online',
  // crypto and investment schemes
  'bitcoin', 'crypto', 'cryptocurrency', 'krypto', 'kryptowährung', 'crypto trading', 'krypto-handel', 'airdrop', 'usdt',
  'binary options', 'binäre optionen', 'forex', 'wallet recovery', 'recover your lost', 'guaranteed returns',
  'garantierte rendite', 'passive income', 'passives einkommen',
  // pharmacy
  'pharmacy', 'online pharmacy', 'online apotheke', 'viagra', 'cialis', 'kamagra', 'levitra', 'tadalafil', 'sildenafil',
  'buy pills', 'pillen kaufen', 'potenzmittel', 'ohne rezept', 'weight loss pills', 'abnehmpillen', 'diet pills',
  'erectile', 'erektionsstörung',
  // other mass-mailing offers
  'payday loan', 'schnellkredit', 'kredit ohne schufa', 'earn money online', 'online geld verdienen',
  'work from home', 'von zuhause aus verdienen', 'buy followers', 'seo services', 'backlinks',
];

const PROVIDER_REASON = 'Comment check needs a remote provider on a public HTTPS address.';

/**
 * `null` when the registry entry may serve the Comment check: a remote kind
 * (never local LM Studio) over HTTPS to a public host. A literal IP is judged by
 * `assertFetchableUrl`; a name must look public here, and the transport judges
 * what it resolves to at connection time.
 */
export function commentCheckProviderError(provider: Pick<AiProvider, 'kind' | 'baseUrl'>): string | null {
  if (!isRemoteKind(provider.kind)) return PROVIDER_REASON;
  let url: URL;
  try {
    url = assertFetchableUrl(provider.baseUrl);
  } catch {
    return PROVIDER_REASON;
  }
  if (url.protocol !== 'https:') return PROVIDER_REASON;
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isIP(host)) return null;
  const internalName = !host.includes('.') || host === 'localhost' || /\.(?:localhost|local|internal|lan|home|corp)$/.test(host);
  return internalName ? PROVIDER_REASON : null;
}

/** A model id: trimmed, no control or format characters, at most 100 units. Empty means not chosen yet. */
export function commentCheckModelError(v: unknown): string | null {
  return typeof v === 'string' && v.length <= COMMENT_CHECK_MODEL_MAX_LENGTH && v === v.trim() && !/\p{C}/u.test(v)
    ? null : 'Comment check model must be a string of at most 100 characters without control characters.';
}

export function commentCheckPromptError(v: unknown): string | null {
  return isInstructionText(v, COMMENT_CHECK_PROMPT_MAX_LENGTH)
    ? null : 'Comment check instructions are required and must be visible plain text of at most 4000 characters.';
}

const WORD = /^[^\s\p{C}]+(?: [^\s\p{C}]+)*$/u;
const WORDS_REASON = `Spam words must be at most ${COMMENT_SPAM_WORDS_MAX} entries of 1–${COMMENT_SPAM_WORD_MAX_LENGTH} characters: words or phrases with single spaces and no control characters.`;

/** Fixed messages: a rejected list is never echoed. */
export function commentSpamWordsError(v: unknown): string | null {
  if (!Array.isArray(v) || v.length > COMMENT_SPAM_WORDS_MAX) return WORDS_REASON;
  const seen = new Set<string>();
  for (const word of v) {
    if (typeof word !== 'string' || word.length < 1 || word.length > COMMENT_SPAM_WORD_MAX_LENGTH || !WORD.test(word)) return WORDS_REASON;
    const key = word.toLowerCase();
    if (seen.has(key)) return 'Spam words must be unique, ignoring case.';
    seen.add(key);
  }
  return null;
}
