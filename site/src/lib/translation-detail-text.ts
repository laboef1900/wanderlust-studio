// The model gets only prose between literal source ranges, never a placeholder to reproduce.
// Ambiguous identifiers, unsupported numeric notation and unknown units fail closed.
const number = String.raw`[+−-]?\d+(?:[.,'’′\u202f\u00a0 ]\d{3}(?!\d))*(?:[.,]\d+)?`;
const direction = String.raw`(?:(?:north|south)(?:[- ]?(?:east|west))?|(?:nord|süd)(?:[- ]?(?:ost|west))?|east|west|ost|[NS][EWO]|[NSEWO])`;
// ISO codes are uppercase: English words such as "try" are not currency.
// Keep accepting the three case-insensitive codes already used in measurements.
const currencyCode = `(?:USD|EUR|CHF|(?-i:${Intl.supportedValuesOf('currency').join('|')}))`;
const currency = String.raw`(?:${currencyCode}(?:\s*\p{Sc})?|(?:(?-i:[A-Z]{1,2})\s*)?\p{Sc})`;
const measure = String.raw`(?:km²|m²|km|cm|mm|mi|ft|in|m|kg|mg|g|ml|l|°[CF]?|%|${currency}|h|min|s|Stunden?|Std\.?|hours?|Minuten?|minutes?|Sekunden?|seconds?|Tagen?|Tag|days?|Nächten?|Nacht|nights?|Wochen?|weeks?|Kilometern?|miles?|Metern?|met(?:er|re)s?|mph)`;
const denominator = String.raw`(?:/|\b(?:per|pro)\b)\s*${measure}`;
const rate = `${measure}(?:\\s*(?:${denominator}|\\(\\s*${denominator}\\s*\\)))?`;
const unit = `(?:°\\s*${direction}|${rate}|${direction})`;
const between = String.raw`(?:\s*[-‑–—]\s*|\s+(?:bis|to|through|until)\s+)`;
const pricedNumber = String.raw`(?:${currency}\s*)?${number}`;
const amount = `${pricedNumber}(?:${between}${pricedNumber})?`;
const scale = String.raw`(?:thousand|tausend|million(?:en|s)?|billion(?:s)?|milliarden?)`;
const unitJoin = String.raw`(?:\s*[-‑–]\s*|\s*)`;
const boundary = String.raw`(?![\p{L}\p{N}])`;
const quantity = `${amount}(?:${unitJoin}${scale}${boundary})?(?:${unitJoin}${unit}${boundary})?`;
const offset = String.raw`[+−-]\d{1,2}(?::?\d{2})?`;
const regionZone = String.raw`[A-Za-z_][A-Za-z_0-9+-]*(?:/[A-Za-z_][A-Za-z_0-9+-]*)+`;
const zone = `(?:UTC|GMT)(?:\\s*${offset})?|[ECMP][DS]T|CEST|CET|MEZ|MESZ|BST|JST|Z|${offset}|${regionZone}`;
const regionZoneSuffix = new RegExp(`(${regionZone})\\s*\\)?$`, 'u');
function validRegionZone(timeZone: string): boolean {
  // The parser accepts historical aliases omitted by supportedValuesOf.
  try { new Intl.DateTimeFormat('en', { timeZone }); return true; }
  catch (error) { if (error instanceof RangeError) return false; throw error; }
}
const timeMarker = String.raw`(?:[ap]\.?m\.?|Uhr)${boundary}`;
const timeZone = String.raw`(?:\(\s*(?:${zone})\s*\)|(?:${zone})${boundary})`;
const clock = String.raw`\d{1,2}:\d{2}(?::\d{2})?(?:\s*${timeMarker})?(?:\s*${timeZone})?`;
const month = String.raw`(?:jan(?:uary|uar)?|feb(?:ruary|ruar)?|märz|mär|mrz|mar(?:ch)?|apr(?:il)?|may|mai|jun(?:e|i)?|jul(?:y|i)?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|okt(?:ober)?|nov(?:ember)?|dec(?:ember)?|dez(?:ember)?)\.?`;
const day = String.raw`\d{1,2}(?:st|nd|rd|th|\.)?`;
const year = String.raw`\d{4}`;
const monthFirst = String.raw`${month}(?:\s+(?:${year}|${day}(?:,?\s+${year})?))?`;
const dayFirst = String.raw`${day}\s+${month}(?:\s+${year})?`;
const namedEndpoint = `(?:${dayFirst}|${monthFirst})`;
// A bare month/day is an endpoint only in a range. Outside a range, "May"
// can be ordinary prose. A year or month shared by two endpoints stays local.
const namedRange = `${namedEndpoint}${between}(?:${namedEndpoint}|${day}(?:,?\\s+${year})?)|${day}${between}${dayFirst}`;
const namedDate = String.raw`(?:${namedRange}|${dayFirst}|${month}\s+(?:${year}|${day}(?:,?\s+${year})?))${boundary}`;
const date = String.raw`(?:\d{4}-\d{2}-\d{2}|\d{1,2}(?<separator>[./-])\d{1,2}\k<separator>\d{2,4}|${namedDate})`;
// A whole non-space path/URL/filename token, including its extension and query. Keep
// punctuation attached to the identifier on the source side rather than guessing its end.
const token = String.raw`[^\s"'“”„‚‘’«»‹›()\[\]{}<>]`;
const referenceMarker = /[/\\]|\.[\p{L}\p{N}]/u;
const identifier = `${token}*(?:${referenceMarker.source})${token}*`;
const literal = new RegExp(`(?<instant>${date}(?:[T ]${clock})?|${clock})|(?<quantity>(?:(?<!\\p{L})${direction}\\s+)?${quantity})|(?<reference>${identifier})|\\(\\s*${unit}\\s*\\)`, 'giu');
const unsuffixed = new RegExp(`^${number}(?:${between}${number})?(?:${unitJoin}${scale})?$`, 'iu');
const unitOnly = new RegExp(`^\\s*(?:${scale}(?:${unitJoin}${unit})?|${unit})\\s*$`, 'iu');
const proseOnly = /^[\p{L}\p{M}\p{Zs}.,;:!?()“”„«»‘’'"&–—-]*$/u;
const containsIdentifier = /[\p{L}\p{M}]\.[\p{L}\p{M}]|\p{L}:\S/u;
// Single quotes between letters are apostrophes (d’Ivoire), not paired delimiters.
const phrase = /(?:[^()“”„«»"‘’']|(?<=\p{L})['’](?=\p{L}))+/gu;
const wholePhrase = new RegExp(`^(?:${phrase.source})$`, 'u');

export interface DetailLeaf { start: number; end: number }
// Only explicit quotation marks delimit a local path embedded in prose.
// Parentheses are sentence punctuation, not authority to withhold a clause.
const pairs: Record<string, string> = { '"': '"', "'": "'",
  '„': '“', '“': '”', '‚': '‘', '‘': '’', '«': '»', '»': '«', '‹': '›', '›': '‹' };
function hasReferenceToken(text: string): boolean {
  for (const match of text.matchAll(literal)) if (match.groups?.reference) return true;
  return false;
}
function delimitedReferences(value: string): DetailLeaf[] | null {
  const ranges: DetailLeaf[] = [];
  if (!referenceMarker.test(value)) return ranges;
  const markers = /(?<![\p{L}\p{N}])['’]|['’](?![\p{L}\p{N}])|["„“”‚‘«»‹›]/gu;
  const closers: string[] = [];
  let start = 0;
  for (const match of value.matchAll(markers)) {
    const mark = match[0];
    if (mark === closers.at(-1)) {
      closers.pop();
      if (closers.length) continue;
      const end = match.index + mark.length;
      const contents = value.slice(start + 1, match.index);
      if (referenceMarker.test(contents)) {
        // Classify the whole quotation before creating slots. A numeric
        // extension can also lex as a number; a date/rate can look like a
        // spaced path. Never expose a partial name in the ambiguous case.
        if (!/\.\p{N}+\s*$/u.test(contents) && !hasReferenceToken(contents)) return null;
        // An attached group may be just one component of an unquoted path.
        if (/[^\s(:,;]/u.test(value[start - 1] ?? '') || /[^\s).,;:!?]/u.test(value[end] ?? '')) return null;
        ranges.push({ start, end });
      }
    } else {
      // After a word, an apostrophe that does not close the active quote
      // belongs to the author (James’ photo, the hikers' route).
      if ((mark === "'" || mark === '’') && /[\p{L}\p{M}\p{N}]$/u.test(value.slice(0, match.index))) continue;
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
    let at = from;
    for (const match of value.slice(from, to).matchAll(literal)) {
      const start = from + match.index, end = start + match[0].length;
      if (!prose(at, start) || (start && /[\p{L}\p{M}\d_]/u.test(value[start - 1]!)) ||
          (end < to && /[\p{L}\p{M}\d_]/u.test(value[end]!))) return false;
      const rest = value.slice(end, to), groups = match.groups!;
      const nextWord = /^(?:\s*[-‑–—]\s*|\s+)\p{L}/u;
      if (groups.quantity) {
        if (/(?<!\p{L})[A-Z]{3}\s*$/u.test(value.slice(from, start))) return false; // unknown currency-like prefix
        if (nextWord.test(rest) && (unsuffixed.test(groups.quantity) || groups.quantity.endsWith('°'))) return false;
        if (/^\.\s*\p{L}/u.test(rest) && unsuffixed.test(groups.quantity)) return false; // unrecognized ordinal/date
        if (/^(?:\s*(?:\(\s*)?(?:\/|(?:pro|per)\b)|[-‑–—]\p{L})/iu.test(rest)) return false;
      }
      if (groups.instant?.includes(':')) {
        // An arbitrary relative path is not an IANA time zone. Do not use a
        // supposed zone to split an otherwise ambiguous, unquoted filename.
        const region = regionZoneSuffix.exec(groups.instant)?.[1];
        if (region && !validRegionZone(region)) return false;
        // Known zones and Uhr/AM/PM are already consumed. A remaining zone
        // abbreviation, parenthesized zone or offset cannot become a prose slot.
        if (/^\s*(?:[A-Z]{2,}\b|\(\s*[\p{L}_/+-]+\s*\)|["'„“‘«+−-])/u.test(rest)) return false;
      }
      if (groups.reference) {
        // Whitespace cannot distinguish preceding prose from the first word
        // of a local basename. Never guess from a suffix, slash or adjective.
        // Absolute web URLs, unlike local filenames, have a defined start.
        if (!/^https?:\/\//iu.test(groups.reference)) {
          if (value.trim() !== groups.reference) return false;
        } else if (/[[\](){}'"„“”‚‘’«»‹›]/u.test(value[end] ?? '')) return false;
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
