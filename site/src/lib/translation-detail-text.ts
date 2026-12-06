// The model gets only prose between literal source ranges, never a placeholder to reproduce.
// Ambiguous identifiers, unsupported numeric notation and unknown units fail closed.
const number = String.raw`[+−-]?\d+(?:[.,'’′\u202f\u00a0 ]\d{3}(?!\d))*(?:[.,]\d+)?`;
const unit = String.raw`(?:km\/h|m\/s|mph|km²|m²|km|cm|mm|mi|ft|in|m|kg|mg|g|ml|l|°\s*[NSEWO]|°[CF]?|%|€|EUR|USD|CHF|h|min|s|Stunden?|Std\.?|hours?|Minuten?|minutes?|Sekunden?|seconds?|Tagen?|Tag|days?|Nächten?|Nacht|nights?|Wochen?|weeks?|Kilometern?|miles?|Metern?|met(?:er|re)s?|[NSEWO])`;
const amount = `${number}(?:\\s*[-–—]\\s*${number})?`;
const scale = String.raw`(?:thousand|tausend|million(?:en|s)?|billion(?:s)?|milliarden?)`;
const unitJoin = String.raw`(?:\s*[-‑–]\s*|\s*)`;
const quantity = `${amount}(?:${unitJoin}(?:${unit}|${scale})(?![\\p{L}\\p{N}]))?`;
const clock = String.raw`\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:[ap]\.?m\.?)(?!\p{L})|Z|[+-]\d{2}:\d{2})?`;
const dateTime = String.raw`(?:\d{4}-\d{2}-\d{2}|\d{1,2}([./-])\d{1,2}\1\d{2,4})(?:[T ]${clock})?|${clock}`;
// A whole non-space path/URL/filename token, including its extension and query. Keep
// punctuation attached to the identifier on the source side rather than guessing its end.
const token = String.raw`[^\s"()\[\]{}<>]`;
const identifier = `${token}*(?:[/\\\\]|\\.(?=\\p{L}))${token}*`;
// A double-quoted path may contain spaces. Refuse ambiguous punctuation next
// to an unquoted identifier rather than disclosing a partial basename.
const quotedIdentifier = String.raw`"[^"\r\n]*(?:[/\\]|\.\p{L})[^"\r\n]*"`;
const literal = new RegExp(`(?:${quotedIdentifier}|${dateTime}|(?<reference>${identifier})|(?:(?<!\\p{L})[NSEWO]\\s+)?${quantity}|\\(\\s*${unit}\\s*\\))`, 'giu');
const bareAmount = new RegExp(`^${amount}$`, 'u');
const unitOnly = new RegExp(`^\\s*${unit}\\s*$`, 'iu');
const proseOnly = /^[\p{L}\p{M}\p{Zs}.,;:!?()“”„«»‘’'"&–—-]*$/u;
const containsIdentifier = /[\p{L}\p{M}]\.[\p{L}\p{M}]|\p{L}:\S/u;
// Single quotes between letters are apostrophes (d’Ivoire), not paired delimiters.
const phrase = /(?:[^()“”„«»"‘’']|(?<=\p{L})['’](?=\p{L}))+/gu;
const wholePhrase = new RegExp(`^(?:${phrase.source})$`, 'u');

export interface DetailLeaf { start: number; end: number }
/** null means unsafe, [] means literal-only. Return UTF-16 offsets into the exact field. */
export function detailLeaves(value: string, standaloneUnit: boolean): DetailLeaf[] | null {
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(value)) return null;
  if (standaloneUnit && unitOnly.test(value)) return [];
  const leaves: DetailLeaf[] = [];
  const prose = (start: number, end: number) => {
    const part = value.slice(start, end);
    if (!proseOnly.test(part) || containsIdentifier.test(part)) return false;
    // Paired punctuation belongs to the source, even when it surrounds prose
    // beside a protected literal. Neither half is a translation slot.
    for (const run of part.matchAll(phrase)) {
      const words = /[\p{L}\p{M}](?:.*[\p{L}\p{M}])?/u.exec(run[0]);
      if (words) {
        const from = start + run.index + words.index;
        leaves.push({ start: from, end: from + words[0].length });
      }
    }
    return true;
  };
  let unquotedPath = false;
  let at = 0;
  for (const match of value.matchAll(literal)) {
    const start = match.index, end = start + match[0].length;
    if (!prose(at, start) || (start && /[\p{L}\p{M}\d_]/u.test(value[start - 1]!)) ||
        (end < value.length && /[\p{L}\p{M}\d_]/u.test(value[end]!))) return null;
    // A bare quantity followed by a word could be an unsupported unit, not prose.
    const rest = value.slice(end);
    if (bareAmount.test(match[0]) && /^(?:\s*[-‑–—]\s*|\s+)\p{L}/u.test(rest)) return null;
    // A space in a local path is not necessarily a token boundary. Do not send
    // intervening words as prose; a quoted path has an unambiguous endpoint.
    const ref = match.groups?.reference;
    if (ref && !/^https?:\/\//iu.test(ref)) {
      if (unquotedPath) return null;
      if (/[/\\]/u.test(ref)) {
        if (/^\s+\S/u.test(rest) && !/\.[\p{L}\d]+[.,;:!?]?$/u.test(ref)) return null;
        unquotedPath = true;
      }
    } else if (ref || match[0].startsWith('"')) unquotedPath = false;
    if (match[0].startsWith('.') && start && /[)\]]/u.test(value[start - 1]!)) return null;
    if (/[/\\.]/u.test(match[0]) && /^(?:\(|\[)/u.test(value.slice(end))) return null;
    at = end;
  }
  return prose(at, value.length) ? leaves : null;
}

export function validDetailReplacement(value: string): boolean {
  return value === value.trim() && /\p{L}/u.test(value) && proseOnly.test(value) && wholePhrase.test(value) &&
    !containsIdentifier.test(value) && value.search(literal) === -1;
}
