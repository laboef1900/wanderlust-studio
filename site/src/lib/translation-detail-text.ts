import countryAliases from './translation-country-aliases.json' with { type: 'json' };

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
const rangeJoin = new RegExp(between, 'iy');
const scale = String.raw`(?:thousand|tausend|million(?:en|s)?|billion(?:s)?|milliarden?)`;
// A dash introduces a suffix in "15-km", but starts a range when what
// follows it can introduce another complete prefixed endpoint ("15–USD 20").
const prefix = `(?:${currency}\\s*|(?<!\\p{L})${direction}\\s+)`;
const unitJoin = `(?:\\s*[-‑–]\\s*(?!\\s*${prefix}${number})|\\s*)`;
const boundary = String.raw`(?![\p{L}\p{N}])`;
const suffix = `(?:${unitJoin}${scale}${boundary}(?:${unitJoin}${unit}${boundary})?|${unitJoin}${unit}${boundary})`;
const quantity = `(?:${prefix}${number}(?:${suffix})?|${number}${suffix})`;
// A pair is stronger evidence than a dotted basename or two independent bare
// numbers. Require a decimal or an explicit sign for each axis.
const axis = String.raw`(?:[+−-]\d{1,3}(?:\.\d+)?|\d{1,3}\.\d+)`;
// If the pair shares a quantity suffix, its last axis and suffix form one endpoint.
const coordinates = `(?<latitude>${axis})\\s*[,;]\\s*(?<longitude>${axis})(?<pairSuffix>${suffix})?`;
const offset = String.raw`[+−-]\d{1,2}(?::?\d{2})?`;
const regionZone = String.raw`[A-Za-z_][A-Za-z_0-9+-]*(?:/[A-Za-z_][A-Za-z_0-9+-]*)+`;
const zone = `(?:UTC|GMT)(?:\\s*${offset})?|[ECMP][DS]T|CEST|CET|MEZ|MESZ|BST|JST|Z|${offset}|${regionZone}`;
const regions = new RegExp(regionZone, 'gu');
function validRegionZone(timeZone: string): boolean {
  // The parser accepts historical aliases omitted by supportedValuesOf.
  try { new Intl.DateTimeFormat('en', { timeZone }); return true; }
  catch (error) { if (error instanceof RangeError) return false; throw error; }
}
const timeMarker = String.raw`(?:[ap]\.?\p{Zs}*m\.?|Uhr)${boundary}`;
const timeZone = String.raw`(?:\(\s*(?:${zone})\s*\)|(?:${zone})${boundary})`;
const clockFace = String.raw`\d{1,2}:\d{2}(?::\d{2})?(?:\s*${timeMarker})?`;
const clock = String.raw`(?:${timeZone}\s+${clockFace}|${clockFace}(?:\s*${timeZone})?)`;
const month = String.raw`(?:jan(?:uary|uar)?|feb(?:ruary|ruar)?|märz|mär|mrz|mar(?:ch)?|apr(?:il)?|may|mai|jun(?:e|i)?|jul(?:y|i)?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|okt(?:ober)?|nov(?:ember)?|dec(?:ember)?|dez(?:ember)?)\.?`;
const day = String.raw`\d{1,2}(?:st|nd|rd|th|\.)?`;
const year = String.raw`\d{4}`;
const dayFirst = String.raw`${day}\s+${month}(?:\s+${year})?`;
const namedDate = String.raw`(?:${dayFirst}|${month}\s+(?:${year}|${day}(?:,?\s+${year})?))${boundary}`;
const date = String.raw`(?:\d{4}-\d{2}-\d{2}|\d{1,2}(?<separator>[./-])\d{1,2}\k<separator>\d{2,4}|${namedDate})`;
// Controls and line separators are rejected before scanning. In an HTTP URL
// a non-ASCII space is data (percent-encoded on serialization), not a boundary.
// Keep the source spelling, including those spaces, rather than serializing it.
const referenceDelimiters = String.raw`"'“”„‚‘’«»‹›()\[\]{}<>`;
const url = `https?://[^ ${referenceDelimiters}]*`;
const token = String.raw`[^\s${referenceDelimiters}]`;
const referenceMarker = /[/\\]|\.[\p{L}\p{N}]/u;
const identifier = `(?:${url}|${token}*(?:${referenceMarker.source})${token}*)`;
// Strong atoms win before reference ambiguity; the ambiguous dotted-number
// branch wins before bare numerical interpretation. Only contextual range
// endpoints (e.g. May or 1.) can match without being protected by themselves.
const dottedNumber = String.raw`(?=[+−\d.,'’′\p{Zs}-]*\.\d)${number}`;
const atomPattern = `(?<pair>${coordinates})|(?<instant>${date}(?:[T ]${clock})?|${clock})|(?<quantity>${quantity})|` +
  `(?<dotted>${dottedNumber})|(?<ordinal>\\d{1,2}(?:st|nd|rd|th|\\.(?![\\p{L}\\d]))${boundary})|(?<bare>${number})|` +
  `(?<reference>${identifier})|(?<parenthesized>\\(\\s*${unit}\\s*\\))|(?<month>${month}${boundary})`;
const atoms = new RegExp(atomPattern, 'giu');
const nextAtom = new RegExp(atomPattern, 'iyu');
const unsuffixed = new RegExp(`^${number}(?:${unitJoin}${scale})?$`, 'iu');
const unitOnly = new RegExp(`^\\s*(?:${scale}(?:${unitJoin}${unit})?|${unit})\\s*$`, 'iu');
const proseOnly = /^[\p{L}\p{M}\p{Zs}.,;:!?()“”„«»‘’'"&–—-]*$/u;
const containsIdentifier = /[\p{L}\p{M}]\.[\p{L}\p{M}]|\p{L}:\S/u;
// Single quotes between letters are apostrophes (d’Ivoire), not paired delimiters.
const phrase = /(?:[^()“”„«»"‘’']|(?<=\p{L})['’](?=\p{L}))+/gu;
const wholePhrase = new RegExp(`^(?:${phrase.source})$`, 'u');

export type DetailField = 'country' | 'factValue' | 'text';
const knownAliases = new Set(countryAliases);
const countryAlias = (text: string) => knownAliases.has(text.toLowerCase());
export interface DetailLeaf { start: number; end: number }
function rangeable(groups: Record<string, string>): boolean {
  return !groups.reference && !groups.parenthesized;
}
function family(groups: Record<string, string>): string | undefined {
  if (groups.pair) return 'coordinate';
  if (groups.instant || groups.month || groups.ordinal) return 'date/time';
  if (groups.quantity) return 'quantity';
  return undefined; // a bare number may share the other endpoint's month or unit
}
const degrees = (text: string) => Number(text.replace('−', '-'));
// Only explicit quotation marks delimit a local path embedded in prose.
// Parentheses are sentence punctuation, not authority to withhold a clause.
const pairs: Record<string, string> = { '"': '"', "'": "'",
  '„': '“', '“': '”', '‚': '‘', '‘': '’', '«': '»', '»': '«', '‹': '›', '›': '‹' };
function hasReferenceToken(text: string): boolean {
  for (const match of text.matchAll(atoms)) if (match.groups?.reference) return true;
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
export function detailLeaves(value: string, field: DetailField): DetailLeaf[] | null {
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(value)) return null;
  if (field === 'country') {
    const name = value.trim();
    if (countryAlias(name)) {
      const start = value.indexOf(name);
      return [{ start, end: start + name.length }];
    }
  }
  if (field === 'factValue' && unitOnly.test(value)) return [];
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
    const part = value.slice(from, to);
    const scanner = new RegExp(atoms);
    let at = from, match: RegExpExecArray | null;
    while ((match = scanner.exec(part))) {
      const start = from + match.index;
      let end = scanner.lastIndex;
      const first = match.groups!;
      // "May" inside an ordinary word cannot start a range or split prose.
      if (first.month && start && /\p{L}/u.test(value[start - 1]!)) continue;
      let endpoint = match, count = 1;
      let ambiguous = false, kind: string | undefined;
      for (;;) {
        const g = endpoint.groups!;
        if (g.pair && (Math.abs(degrees(g.latitude!)) > 90 || Math.abs(degrees(g.longitude!)) > 180)) return false;
        ambiguous ||= !!g.dotted;
        const category = family(g);
        if (kind && category && kind !== category) return false;
        kind ??= category;
        if (g.instant) {
          for (const zone of g.instant.matchAll(regions)) if (!validRegionZone(zone[0])) return false;
        }
        if (!rangeable(g)) break;
        rangeJoin.lastIndex = end;
        if (!rangeJoin.test(part)) break;
        nextAtom.lastIndex = rangeJoin.lastIndex;
        const next = nextAtom.exec(part);
        if (!next || !rangeable(next.groups!)) break;
        endpoint = next;
        end = nextAtom.lastIndex;
        count++;
      }
      if (first.month && count === 1) continue; // a month without date/range context is prose
      scanner.lastIndex = end;
      if (!prose(at, start) || (start && /[\p{L}\p{M}\d_]/u.test(value[start - 1]!)) ||
          (end < part.length && /[\p{L}\p{M}\d_]/u.test(part[end]!))) return false;
      const rest = part.slice(end), last = endpoint.groups!;
      if (ambiguous && !kind && value.trim() !== part.slice(match.index, end)) return false;
      if (first.instant?.includes(':') && /(?:^|\s)[A-Z]{2,}\s+$/u.test(part.slice(0, match.index))) return false;
      if (first.bare || first.dotted || first.quantity || first.instant) {
        if (/(?<!\p{L})[A-Z]{3}\s*$/u.test(part.slice(0, match.index))) return false;
      }
      if (last.quantity || last.bare || last.ordinal || last.dotted || last.pairSuffix) {
        const terminal = last.pairSuffix ? last.longitude + last.pairSuffix : endpoint[0];
        if ((last.ordinal || unsuffixed.test(terminal) || terminal.endsWith('°')) &&
            /^(?:\s*[-‑–—]\s*|\s+|\.\s*)\p{L}/u.test(rest)) return false;
        if (/^(?:\s*(?:\(\s*)?(?:\/|(?:pro|per)\b)|[-‑–—]\p{L})/iu.test(rest)) return false;
      }
      if (last.instant?.includes(':') && /^\s*(?:[A-Z]{2,}\b|\(\s*[\p{L}_/+-]+\s*\)|["'„“‘«+−-])/u.test(rest)) return false;
      if (first.reference) {
        if (!/^https?:\/\//iu.test(first.reference)) {
          if (value.trim() !== first.reference) return false;
        } else if (/[[\](){}'"„“”‚‘’«»‹›]/u.test(value[from + end] ?? '')) return false;
      }
      at = from + end;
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

export function validDetailReplacement(value: string, field: DetailField): boolean {
  if (value !== value.trim() || !/\p{L}/u.test(value)) return false;
  if (field === 'country' && countryAlias(value)) return true;
  if (!proseOnly.test(value) || !wholePhrase.test(value) || containsIdentifier.test(value)) return false;
  // A leaf may be a unit word within prose. Standalone-unit and alias status
  // are checked on the reconstructed field, not inferred from a partial leaf.
  const leaves = detailLeaves(value, 'text');
  return leaves?.length === 1 && leaves[0]!.start === 0 && leaves[0]!.end === value.length;
}
