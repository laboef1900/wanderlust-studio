// The model gets only prose between literal source ranges, never a placeholder to reproduce.
// Ambiguous identifiers, unsupported numeric notation and unknown units fail closed.
const number = String.raw`[+−-]?\d+(?:[.,'’′\u202f\u00a0 ]\d{3}(?!\d))*(?:[.,]\d+)?`;
const direction = String.raw`(?:(?:north|south)(?:[- ]?(?:east|west))?|(?:nord|süd)(?:[- ]?(?:ost|west))?|east|west|ost|[NS][EWO]|[NSEWO])`;
const measure = String.raw`(?:km²|m²|km|cm|mm|mi|ft|in|m|kg|mg|g|ml|l|°[CF]?|%|€|EUR|USD|CHF|h|min|s|Stunden?|Std\.?|hours?|Minuten?|minutes?|Sekunden?|seconds?|Tagen?|Tag|days?|Nächten?|Nacht|nights?|Wochen?|weeks?|Kilometern?|miles?|Metern?|met(?:er|re)s?|mph)`;
const rate = `${measure}(?:\\s*(?:/|\\b(?:per|pro)\\b)\\s*${measure})?`;
const unit = `(?:°\\s*${direction}|${rate}|${direction})`;
const amount = `${number}(?:\\s*[-–—]\\s*${number})?`;
const scale = String.raw`(?:thousand|tausend|million(?:en|s)?|billion(?:s)?|milliarden?)`;
const unitJoin = String.raw`(?:\s*[-‑–]\s*|\s*)`;
const boundary = String.raw`(?![\p{L}\p{N}])`;
const quantity = `${amount}(?:${unitJoin}${scale}${boundary})?(?:${unitJoin}${unit}${boundary})?`;
const offset = String.raw`[+−-]\d{1,2}(?::?\d{2})?`;
const zone = `(?:UTC|GMT)(?:\\s*${offset})?|[ECMP][DS]T|CEST|CET|MEZ|MESZ|BST|JST|Z|${offset}|[A-Za-z_]+(?:/[A-Za-z_+-]+)+`;
const clock = String.raw`\d{1,2}:\d{2}(?::\d{2})?(?:\s*[ap]\.?m\.?${boundary})?(?:\s*(?:\(\s*(?:${zone})\s*\)|(?:${zone})${boundary}))?`;
const date = String.raw`(?:\d{4}-\d{2}-\d{2}|\d{1,2}(?<separator>[./-])\d{1,2}\k<separator>\d{2,4})`;
// A whole non-space path/URL/filename token, including its extension and query. Keep
// punctuation attached to the identifier on the source side rather than guessing its end.
const token = String.raw`[^\s"'“”„‚‘’«»‹›()\[\]{}<>]`;
const identifier = `${token}*(?:[/\\\\]|\\.(?=\\p{L}))${token}*`;
const literal = new RegExp(`(?<instant>${date}(?:[T ]${clock})?|${clock})|(?<reference>${identifier})|(?<quantity>(?:(?<!\\p{L})${direction}\\s+)?${quantity})|\\(\\s*${unit}\\s*\\)`, 'giu');
const unsuffixed = new RegExp(`^${amount}(?:${unitJoin}${scale})?$`, 'iu');
const unitOnly = new RegExp(`^\\s*(?:${scale}(?:${unitJoin}${unit})?|${unit})\\s*$`, 'iu');
const proseOnly = /^[\p{L}\p{M}\p{Zs}.,;:!?()“”„«»‘’'"&–—-]*$/u;
const containsIdentifier = /[\p{L}\p{M}]\.[\p{L}\p{M}]|\p{L}:\S/u;
// Single quotes between letters are apostrophes (d’Ivoire), not paired delimiters.
const phrase = /(?:[^()“”„«»"‘’']|(?<=\p{L})['’](?=\p{L}))+/gu;
const wholePhrase = new RegExp(`^(?:${phrase.source})$`, 'u');

export interface DetailLeaf { start: number; end: number }
// An enclosing delimiter can establish the extent of a reference with spaces.
// Resolve the outer group before classifying any word inside it as prose.
const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}', '"': '"', "'": "'",
  '„': '“', '“': '”', '‚': '‘', '‘': '’', '«': '»', '»': '«', '‹': '›', '›': '‹' };
const referenceMarker = /[/\\]|\.\p{L}/u;
function delimitedReferences(value: string): DetailLeaf[] | null {
  const ranges: DetailLeaf[] = [];
  if (!referenceMarker.test(value)) return ranges;
  const markers = /(?<![\p{L}\p{N}])['’]|['’](?![\p{L}\p{N}])|[()[\]{}"„“”‚‘«»‹›]/gu;
  const closers: string[] = [];
  let start = 0;
  for (const match of value.matchAll(markers)) {
    const mark = match[0];
    if (mark === closers.at(-1)) {
      closers.pop();
      if (closers.length) continue;
      const end = match.index + mark.length;
      if (referenceMarker.test(value.slice(start + 1, match.index))) {
        // An attached group may be just one component of an unquoted path.
        if (/[^\s(:,;]/u.test(value[start - 1] ?? '') || /[^\s).,;:!?]/u.test(value[end] ?? '')) return null;
        ranges.push({ start, end });
      }
    } else {
      if (!Object.hasOwn(pairs, mark)) return null;
      if (!closers.length) start = match.index;
      closers.push(pairs[mark]!);
    }
  }
  return closers.length ? null : ranges;
}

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
  const delimited = delimitedReferences(value);
  if (!delimited) return null;
  const scan = (from: number, to: number) => {
    let unquotedPath = false, at = from;
    for (const match of value.slice(from, to).matchAll(literal)) {
      const start = from + match.index, end = start + match[0].length;
      if (!prose(at, start) || (start && /[\p{L}\p{M}\d_]/u.test(value[start - 1]!)) ||
          (end < to && /[\p{L}\p{M}\d_]/u.test(value[end]!))) return false;
      const rest = value.slice(end, to), groups = match.groups!;
      const nextWord = /^(?:\s*[-‑–—]\s*|\s+)\p{L}/u;
      if (groups.quantity) {
        if (nextWord.test(rest) && (unsuffixed.test(groups.quantity) || groups.quantity.endsWith('°'))) return false;
        if (/^(?:\s*(?:\/|(?:pro|per)\s)|[-‑–—]\p{L})/iu.test(rest)) return false; // unsupported compound
      }
      // An abbreviation or offset after the recognized instant must not be
      // confused with free text (unknown zone, or a second conflicting zone).
      if (groups.instant?.includes(':') && (nextWord.test(rest) || /^\s*[("'„“‘«+−-]/u.test(rest))) return false;
      if (groups.reference) {
        // Brackets/quotes adjoining a token may form part of an unquoted path,
        // e.g. (private)/photo.jpg. Never disclose a partial component.
        if (/[[\](){}'"„“”‚‘’«»‹›]\s*$/u.test(value.slice(from, start)) ||
            /^\s*[[\](){}'"„“”‚‘’«»‹›]/u.test(rest)) return false;
        if (!/^https?:\/\//iu.test(groups.reference)) {
          if (unquotedPath) return false;
          if (/[/\\]/u.test(groups.reference)) {
            if (/^\s+\S/u.test(rest) && !/\.[\p{L}\d]+[.,;:!?]?$/u.test(groups.reference)) return false;
            unquotedPath = true;
          }
        } else unquotedPath = false;
      }
      at = end;
    }
    return prose(at, to);
  };
  let at = 0;
  for (const range of delimited) {
    if (!scan(at, range.start)) return null;
    at = range.end;
  }
  return scan(at, value.length) ? leaves : null;
}

export function validDetailReplacement(value: string): boolean {
  return value === value.trim() && /\p{L}/u.test(value) && proseOnly.test(value) && wholePhrase.test(value) &&
    !containsIdentifier.test(value) && value.search(literal) === -1;
}
