// Rules the Settings page applies to the Comment check and the spam word list
// before anything is sent. The server is the authority: these mirror
// uploader/src/comment-check-settings.ts (comment-check-settings.test.ts holds
// the two equal) so a refusal is explained next to the field, not after a request.
window.SettingsCommentCheck = (function () {
  'use strict';

  const PROMPT_MAX_LENGTH = 4000;
  const WORDS_MAX = 500;
  const WORD_MAX_LENGTH = 80;
  const TIMEOUT_MIN_MS = 1000;
  const TIMEOUT_MAX_MS = 120000;
  const TIMEOUT_DEFAULT_MS = 30000;
  const LIMIT_MIN = 1;
  const LIMIT_MAX = 1000;
  const LIMIT_DEFAULT = 100;

  /**
   * Visible plain text within the cap, the same rule as the server's
   * `isInstructionText`. Names why a value fails: 'type' | 'tooLong' | 'blank' |
   * 'hidden' (a control or lone surrogate in otherwise visible text); null when fine.
   */
  function promptProblem(value) {
    if (typeof value !== 'string') return 'type';
    if (value.length > PROMPT_MAX_LENGTH) return 'tooLong';
    if (!/[^\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/u.test(value)) return 'blank';
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value) || /\p{Cs}/u.test(value)) return 'hidden';
    return null;
  }

  /**
   * Whether a registry entry can be offered for Comment check: a hosted kind on an
   * HTTPS DNS name that looks public. Deliberately stricter than the server, which
   * also accepts a public IP literal and judges every address at connection time:
   * an entry this refuses is simply not offered.
   */
  function providerUsable(provider) {
    if (!provider || provider.kind === 'lm-studio') return false;
    let url;
    try { url = new URL(provider.baseUrl); } catch { return false; }
    if (url.protocol !== 'https:' || url.username || url.password) return false;
    const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (host.includes(':') || /^[\d.]+$/.test(host)) return false;
    return host.includes('.') && host !== 'localhost' && !/\.(?:localhost|local|internal|lan|home|corp)$/.test(host);
  }

  /**
   * One entry per line: trimmed, inner whitespace collapsed to single spaces, blank
   * lines dropped, repeats (ignoring case) dropped. `problem` is the first rule a
   * line breaks, with its 1-based line, or the entry count when there are too many.
   */
  function parseWords(text) {
    const words = [];
    const seen = new Set();
    const lines = String(text).split(/\r\n|\r|\n/);
    for (let index = 0; index < lines.length; index++) {
      const word = lines[index].trim().replace(/\s+/g, ' ');
      if (!word) continue;
      if (/\p{C}/u.test(word)) return { words, problem: { kind: 'hidden', line: index + 1 } };
      if (word.length > WORD_MAX_LENGTH) return { words, problem: { kind: 'tooLong', line: index + 1 } };
      const key = word.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      words.push(word);
    }
    return { words, problem: words.length > WORDS_MAX ? { kind: 'tooMany', count: words.length } : null };
  }

  function formatWords(words) {
    return Array.isArray(words) ? words.join('\n') : '';
  }

  return {
    PROMPT_MAX_LENGTH, WORDS_MAX, WORD_MAX_LENGTH, TIMEOUT_MIN_MS, TIMEOUT_MAX_MS, TIMEOUT_DEFAULT_MS,
    LIMIT_MIN, LIMIT_MAX, LIMIT_DEFAULT, promptProblem, providerUsable, parseWords, formatWords,
  };
})();
