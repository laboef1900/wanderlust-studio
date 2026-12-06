// The model gets only prose between literal source ranges, never a placeholder to reproduce.
// Ambiguous identifiers, unsupported numeric notation and unknown units fail closed.
const number = String.raw`[+−-]?\d+(?:[.,'’′\u202f\u00a0 ]\d{3}(?!\d))*(?:[.,]\d+)?`;
const unit = String.raw`(?:km\/h|m\/s|mph|km²|m²|km|cm|mm|mi|ft|in|m|kg|mg|g|ml|l|°\s*[NSEWO]|°[CF]?|%|€|EUR|USD|CHF|h|min|s|Stunden?|Std\.?|hours?|Minuten?|minutes?|Sekunden?|seconds?|Tagen?|Tag|days?|Nächten?|Nacht|nights?|Wochen?|weeks?|Kilometern?|miles?|Metern?|met(?:er|re)s?|[NSEWO])`;
const quantity = `${number}(?:\\s*[-–—]\\s*${number})?(?:\\s*${unit}(?![\\p{L}\\p{N}]))?`;
const dateTime = String.raw`(?:\d{4}-\d{2}-\d{2}|\d{1,2}([./-])\d{1,2}\1\d{2,4})(?:[T ]\d{1,2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})?)?|\d{1,2}:\d{2}(?::\d{2})?`;
// A whole non-space path/URL/filename token, including its extension and query. Keep
// punctuation attached to the identifier on the source side rather than guessing its end.
const name = String.raw`[\p{L}\p{M}\d_~.:%@+'’\-]`;
const identifier = `(?:${name}*[/\\\\]|${name}*\\.(?=[\\p{L}]))[^\\s()\\[\\]{}<>]*`;
// A double-quoted path may contain spaces. Refuse ambiguous punctuation next
// to an unquoted identifier rather than disclosing a partial basename.
const quotedIdentifier = String.raw`"[^"\r\n]*(?:[/\\]|\.\p{L})[^"\r\n]*"`;
const literal = new RegExp(`(?:${quotedIdentifier}|${dateTime}|${identifier}|(?:(?<!\\p{L})[NSEWO]\\s+)?${quantity}|\\(\\s*${unit}\\s*\\))`, 'giu');
const bareNumber = new RegExp(`^${number}$`, 'u');
const unitOnly = new RegExp(`^\\s*${unit}\\s*$`, 'iu');
const proseOnly = /^[\p{L}\p{M}\p{Zs}.,;:!?()“”„«»‘’'"&–—-]*$/u;
const containsIdentifier = /[\p{L}\p{M}]\.[\p{L}\p{M}]|\p{L}:\S/u;

export interface DetailLeaf { start: number; end: number }
/** null means unsafe, [] means literal-only. Return UTF-16 offsets into the exact field. */
export function detailLeaves(value: string, standaloneUnit: boolean): DetailLeaf[] | null {
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(value)) return null;
  if (standaloneUnit && unitOnly.test(value)) return [];
  const leaves: DetailLeaf[] = [];
  const prose = (start: number, end: number) => {
    const part = value.slice(start, end);
    if (!proseOnly.test(part) || containsIdentifier.test(part)) return false;
    const first = part.search(/\p{L}/u);
    if (first !== -1) {
      const last = part.match(/[\p{L}\p{M}][^\p{L}\p{M}]*$/u)!;
      leaves.push({ start: start + first, end: start + last.index! + (last[0].codePointAt(0)! > 0xffff ? 2 : 1) });
    }
    return true;
  };
  let at = 0;
  for (const match of value.matchAll(literal)) {
    const start = match.index, end = start + match[0].length;
    if (!prose(at, start) || (start && /[\p{L}\p{M}\d_]/u.test(value[start - 1]!)) ||
        (end < value.length && /[\p{L}\p{M}\d_]/u.test(value[end]!))) return null;
    // A bare quantity followed by a word could be an unsupported unit, not prose.
    if (bareNumber.test(match[0]) && /^\s+\p{L}/u.test(value.slice(end))) return null;
    if (match[0].startsWith('.') && start && /[)\]]/u.test(value[start - 1]!)) return null;
    if (/[/\\.]/u.test(match[0]) && /^(?:\(|\[)/u.test(value.slice(end))) return null;
    at = end;
  }
  return prose(at, value.length) ? leaves : null;
}

export function validDetailReplacement(value: string): boolean {
  return value === value.trim() && /\p{L}/u.test(value) && proseOnly.test(value) && !containsIdentifier.test(value) && value.search(literal) === -1;
}
