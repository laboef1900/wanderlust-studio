import { Lexer, walkTokens, type Token, type Tokens } from 'marked';

/** Where the first unresolved Privacy placeholder is. Never carries the text itself. */
export interface PrivacyPlaceholderLocation { field: 'title' | 'body'; line: number }

// `[UPPER_SNAKE_CASE]`. At least two characters, so `[X]` task boxes are not placeholders.
const BRACKET = /\[[A-Z][A-Z0-9_]+\]/;
// Visual-editor output escapes Markdown punctuation: `\[NAME\]`, `{{site\_name}}`.
const ESCAPED = /\\([!-/:-@[-`{-~])/g;

/** Index of the `]` that closes the `[` at `open`, or -1. */
function closing(raw: string, open: number): number {
  let depth = 0;
  for (let i = open; i < raw.length; i++) {
    if (raw[i] === '\\') { i++; continue; }
    if (raw[i] === '[') depth++;
    else if (raw[i] === ']' && --depth === 0) return i;
  }
  return -1;
}

/** Mask opening brackets of parsed link and reference labels only, preserving
 * nested text, destinations and newlines so placeholders there still count. */
function withoutLinkSyntax(source: string): string {
  const blank = new Set<number>();
  const seen = new Set<string>();
  const visit = (token: Token): void => {
    if (token.type !== 'link' && token.type !== 'image' && token.type !== 'def') return;
    const link = token as Tokens.Link | Tokens.Image | Tokens.Def;
    if (seen.has(`${link.type}:${link.raw}`)) return;
    seen.add(`${link.type}:${link.raw}`);
    const open = link.raw.indexOf('[');
    if (open < 0 || (link.type !== 'def' && open > 1)) return;
    const close = closing(link.raw, open);
    if (close < 0) return;
    const reference = link.type !== 'def' && link.raw[close + 1] === '[';
    for (let at = source.indexOf(link.raw); at >= 0; at = source.indexOf(link.raw, at + 1)) {
      blank.add(at + open);
      if (reference) blank.add(at + close + 1);
    }
  };
  walkTokens(Lexer.lex(source), visit);
  if (!blank.size) return source;
  // Offsets are UTF-16 indices, so split by code unit rather than code point.
  const units = source.split('');
  for (const at of blank) units[at] = ' ';
  return units.join('');
}

function firstLine(value: string): number | null {
  const normalized = value.replace(/\r\n?/g, '\n');
  const plain = normalized.replace(ESCAPED, '$1');
  const start = plain.indexOf('{{');
  const marker = start >= 0 && plain.includes('}}', start + 2) ? start : -1;
  // Most completed pages contain neither kind of placeholder. Only parse
  // Markdown when a bracket candidate could actually be a link.
  const bracket = BRACKET.test(plain) ? withoutLinkSyntax(normalized).replace(ESCAPED, '$1').search(BRACKET) : -1;
  const first = marker < 0 ? bracket : bracket < 0 ? marker : Math.min(marker, bracket);
  if (first < 0) return null;
  let line = 1;
  for (let i = 0; i < first; i++) if (plain[i] === '\n') line++;
  return line;
}

/** Finds the first template marker or uppercase bracket placeholder left in a Privacy
 * heading or body. Markdown links, images and reference definitions are not placeholders,
 * whatever their labels. The result is a location only, so callers cannot leak the text. */
export function findPrivacyPlaceholder(title: string, bodyMarkdown: string): PrivacyPlaceholderLocation | null {
  const heading = firstLine(title);
  if (heading !== null) return { field: 'title', line: heading };
  const body = firstLine(bodyMarkdown);
  return body === null ? null : { field: 'body', line: body };
}
