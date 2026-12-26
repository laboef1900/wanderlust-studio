/**
 * Server-side compiler, schema validator, Mode-2 verbatim-text verifier, and
 * preview renderer for AI photo-backed story drafting.
 *
 * The LLM never outputs image URLs or gallery Markdown: it returns structured
 * JSON referencing short photo IDs (`P001`, `P002`, …). This module validates
 * every ID against `MediaStore`, enforces single-use / near-duplicate /
 * prominent-people rules, builds canonical Markdown (`![alt](<src>)` and
 * ```` ```gallery\n#captions: hidden\n…``` ````), fills `images` maps for BOTH
 * locales (`de` and `en`), verifies verbatim text preservation in Mode 2, and
 * renders a live preview through the real site Markdown/gallery pipeline.
 */
import { MAX_GALLERY_TEXT } from '../public/gallery-photo-line.js';
import { canonicalImagesMap, imageMarkdown, imagesMapError, type ImageMeta } from './body-content.js';
import { loadGalleryMetadata } from './gallery-metadata.js';
import type { MediaItem, MediaStore } from './media-store.js';
import { extractExistingBodyImageUrls, isHeaderPhotoKey } from './photo-draft-dates.js';
import type { Locale, PostPair } from './posts.js';
import { previewCsp, renderPreviewHtml } from './preview.js';
import { isPlainObject } from './request-guards.js';
import { assertSafeKey } from './storage.js';

export type PhotoDraftMode = 'new' | 'insert-photos';

export type PhotoDraftErrorCode =
  | 'invalid_request'
  | 'invalid_photo_catalog'
  | 'photo_not_found'
  | 'photo_not_ready'
  | 'header_photo_forbidden'
  | 'invalid_model_output'
  | 'unknown_photo_id'
  | 'duplicate_photo_id'
  | 'forbidden_markdown_syntax'
  | 'invalid_segment_index'
  | 'mode2_text_modified';

export class PhotoDraftError extends Error {
  constructor(readonly code: PhotoDraftErrorCode, message: string) {
    super(message);
    this.name = 'PhotoDraftError';
  }
}

export interface PhotoAnalysisSummary {
  description?: string;
  scene?: string;
  timeOfDay?: 'day' | 'night' | 'unknown';
  peopleProminent?: boolean;
  quality?: number;
  duplicateGroup?: string | null;
}

export interface PhotoCatalogEntry {
  id: string;
  key: string;
  analysis?: PhotoAnalysisSummary;
}

export interface PhotoDraftPreviewMeta {
  title?: string;
  country?: string;
  countryCode?: string;
  region?: string;
  date?: string;
}

export interface CompilePhotoDraftInput {
  mode: PhotoDraftMode;
  locale: Locale;
  existingBody?: string;
  existingTitle?: string;
  existingExcerpt?: string;
  existingImages?: {
    de?: Record<string, ImageMeta>;
    en?: Record<string, ImageMeta>;
  };
  previewMeta?: PhotoDraftPreviewMeta;
  photos: PhotoCatalogEntry[];
  allowPeopleIds?: string[];
  modelOutput: unknown;
}

export interface UnusedPhotoItem {
  id: string;
  key: string;
  src: string;
  thumbSrc: string | null;
  reason: 'prominent_people' | 'near_duplicate' | 'unmatched';
  detail?: string;
}

export interface CompiledPhotoDraft {
  mode: PhotoDraftMode;
  locale: Locale;
  title?: string;
  excerpt?: string;
  bodyMarkdown: string;
  images: {
    de: Record<string, ImageMeta>;
    en: Record<string, ImageMeta>;
  };
  placedIds: string[];
  unused: {
    prominentPeople: UnusedPhotoItem[];
    nearDuplicates: UnusedPhotoItem[];
    unmatched: UnusedPhotoItem[];
  };
  warnings: string[];
  previewHtml: string;
  mode2Verified?: boolean;
}

export interface StorySegment {
  index: number;
  start: number;
  end: number;
  text: string;
}

export interface InsertedBlockSpan {
  start: number;
  end: number;
  markdown: string;
}

const PHOTO_ID_RE = /^P\d{3,5}$/;
const MAX_PHOTOS = 500;
const MAX_BLOCKS = 300;
const MAX_GALLERY_IDS = 30;
const MAX_WARNINGS = 20;
const MAX_TITLE = 200;
const MAX_EXCERPT = 300;
const MAX_ALT = 300;
const MAX_WARNING = 400;
const MAX_BODY = 150_000;

// Mirrors LLM.js DRAFT_FORBIDDEN: forbids raw HTML, entities, backslash escapes,
// Markdown images/links/definitions, autolink URLs/emails, and code/gallery fences
// inside model-authored prose blocks so the model can never bypass ID-based rendering.
const DRAFT_FORBIDDEN = [
  /<\S/,
  /&(?:#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{0,31});/,
  /\\[!-/:-@[-`{-~]/,
  /!\[/,
  /\]\(/,
  /\]:/,
  /https?:\/\/|www\.|mailto:|xmpp:/i,
  /[A-Za-z0-9._+-]@[A-Za-z0-9._-]/,
  /```|~~~/,
];
const DRAFT_INVISIBLE = /(?![\u00ad\u200c\u200d\ufe0e\ufe0f])\p{Default_Ignorable_Code_Point}/u;
const DRAFT_VISIBLE = /[^\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/u;
const DRAFT_FRONT_MATTER = /^\uFEFF?(?:---|\+\+\+)[ \t]*$/;
const DRAFT_H1_LINE = /^[ \t]*#[ \t]/m;
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;
const UNSAFE_OBJ_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function safeAssignImages(target: Record<string, ImageMeta>, source: Readonly<Record<string, ImageMeta>>): void {
  for (const [src, meta] of Object.entries(source)) {
    if (UNSAFE_OBJ_KEYS.has(src)) {
      throw new PhotoDraftError('invalid_request', `Unsafe image key "${src}"`);
    }
    Object.defineProperty(target, src, { value: meta, enumerable: true, writable: true, configurable: true });
  }
}

function hasForbiddenSyntax(text: string): boolean {
  return DRAFT_INVISIBLE.test(text) || /\p{Cs}/u.test(text) || DRAFT_FORBIDDEN.some((re) => re.test(text));
}

function validatePlainLine(value: unknown, max: number, label: string): string {
  if (typeof value !== 'string') {
    throw new PhotoDraftError('invalid_model_output', `${label} must be a string`);
  }
  if (DRAFT_INVISIBLE.test(value) || /\p{Cs}/u.test(value)) {
    throw new PhotoDraftError('forbidden_markdown_syntax', `${label} contains forbidden invisible characters`);
  }
  const text = value.replace(/\s+/gu, ' ').trim();
  if (!DRAFT_VISIBLE.test(text) || text.length > max || /\p{Cc}/u.test(text)) {
    throw new PhotoDraftError('invalid_model_output', `${label} must be non-empty plain text within ${max} characters`);
  }
  if (hasForbiddenSyntax(text)) {
    throw new PhotoDraftError('forbidden_markdown_syntax', `${label} contains forbidden syntax or URLs`);
  }
  return text;
}

function validateAltText(value: unknown): string {
  if (typeof value !== 'string') {
    throw new PhotoDraftError('invalid_model_output', 'Photo alt text must be a string');
  }
  if (DRAFT_INVISIBLE.test(value) || /\p{Cs}/u.test(value)) {
    throw new PhotoDraftError('forbidden_markdown_syntax', 'Photo alt text contains forbidden invisible characters');
  }
  const text = value.replace(/\s+/gu, ' ').trim();
  if (!DRAFT_VISIBLE.test(text) || text.length > MAX_ALT || /\p{Cc}/u.test(text)) {
    throw new PhotoDraftError('invalid_model_output', `Photo alt text must be 1–${MAX_ALT} characters`);
  }
  if (/<\S|https?:\/\/|www\.|```|~~~/i.test(text)) {
    throw new PhotoDraftError('forbidden_markdown_syntax', 'Photo alt text must not contain HTML, URLs, or code fences');
  }
  return text;
}

function validateProseMarkdown(value: unknown): string {
  if (typeof value !== 'string') {
    throw new PhotoDraftError('invalid_model_output', 'Text block markdown must be a string');
  }
  const normalized = value.replace(/\r\n?/g, '\n').trim();
  if (!DRAFT_VISIBLE.test(normalized) || normalized.length > MAX_BODY || CONTROL_CHARS.test(normalized)) {
    throw new PhotoDraftError('invalid_model_output', 'Text block markdown is empty or contains invalid characters');
  }
  if (hasForbiddenSyntax(normalized) || DRAFT_FRONT_MATTER.test(normalized.split('\n', 1)[0] ?? '') || DRAFT_H1_LINE.test(normalized)) {
    throw new PhotoDraftError('forbidden_markdown_syntax', 'Text block contains forbidden syntax (H1 headings, HTML, URLs, images, links, or fences)');
  }
  return normalized;
}

function validateWarnings(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new PhotoDraftError('invalid_model_output', 'warnings must be an array of strings');
  }
  const out: string[] = [];
  for (const item of value.slice(0, MAX_WARNINGS)) {
    if (typeof item !== 'string') {
      throw new PhotoDraftError('invalid_model_output', 'Each warning must be a string');
    }
    const cleaned = item.replace(/\s+/gu, ' ').replace(/\p{C}/gu, '').trim().slice(0, MAX_WARNING);
    if (cleaned && DRAFT_VISIBLE.test(cleaned)) out.push(cleaned);
  }
  return out;
}

function checkAllowedKeys(obj: Record<string, unknown>, required: readonly string[], optional: readonly string[], label: string): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of required) {
    if (!Object.hasOwn(obj, key)) {
      throw new PhotoDraftError('invalid_model_output', `${label} is missing required field "${key}"`);
    }
  }
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new PhotoDraftError('invalid_model_output', `${label} contains unexpected field "${key}"`);
    }
  }
}

/**
 * Split an existing Markdown story into immutable top-level segments at blank
 * lines outside fenced code/gallery blocks. Preserves exact byte offsets into
 * the original string (including CRLF/LF line endings) so Mode 2 can insert
 * photos between segments without altering a single byte of existing text.
 */
export function splitStorySegments(markdown: string): StorySegment[] {
  if (!markdown.trim()) return [];
  const segments: StorySegment[] = [];
  let offset = 0;
  let segStart: number | null = null;
  let segEnd = 0;
  let fenceChar = '';
  let fenceLen = 0;

  // Preserve exact line break lengths (\r\n, \r, or \n) while scanning
  const re = /\r\n|\r|\n/g;
  const lineRanges: Array<{ start: number; end: number; next: number }> = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(markdown)) !== null) {
    lineRanges.push({ start: last, end: m.index, next: m.index + m[0].length });
    last = m.index + m[0].length;
  }
  if (last <= markdown.length) {
    lineRanges.push({ start: last, end: markdown.length, next: markdown.length });
  }

  for (const lr of lineRanges) {
    const line = markdown.slice(lr.start, lr.end);
    offset = lr.next;

    // CommonMark allows at most 3 leading spaces (or blockquote markers) before a fence;
    // 4+ spaces is an indented code block, never a fenced block.
    const containerTrim = line.replace(/^(?:[ ]{0,3}>[ ]?)*[ ]{0,3}/, '');
    const isIndentedCode = /^(?:[ ]{4}|\t)/.test(containerTrim);

    if (fenceChar) {
      if (segStart === null) segStart = lr.start;
      segEnd = lr.end;
      if (!isIndentedCode) {
        const closeMatch = /^(`{3,}|~{3,})[ \t]*$/.exec(containerTrim);
        if (closeMatch && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLen) {
          fenceChar = '';
          fenceLen = 0;
        }
      }
      continue;
    }

    if (!isIndentedCode) {
      const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(containerTrim);
      if (openMatch && !(openMatch[1]![0] === '`' && openMatch[2]!.includes('`'))) {
        if (segStart === null) segStart = lr.start;
        segEnd = lr.end;
        fenceChar = openMatch[1]![0]!;
        fenceLen = openMatch[1]!.length;
        continue;
      }
    }

    if (line.trim() === '') {
      if (segStart !== null) {
        segments.push({
          index: segments.length,
          start: segStart,
          end: segEnd,
          text: markdown.slice(segStart, segEnd),
        });
        segStart = null;
      }
    } else {
      if (segStart === null) segStart = lr.start;
      segEnd = lr.end;
    }
  }
  void offset;

  if (segStart !== null) {
    segments.push({
      index: segments.length,
      start: segStart,
      end: segEnd,
      text: markdown.slice(segStart, segEnd),
    });
  }
  return segments;
}

/**
 * Independent verification for Mode 2: removes ONLY the exact inserted slices
 * from `compiledBody` and asserts that the remaining text is byte-for-byte
 * identical to `originalNormalized`.
 */
export function verifyMode2Preservation(
  originalNormalized: string,
  compiledBody: string,
  insertedSpans: readonly InsertedBlockSpan[],
): boolean {
  let cursor = 0;
  let reconstructed = '';
  for (const span of insertedSpans) {
    if (span.start < cursor || span.end > compiledBody.length || span.start > span.end) return false;
    if (compiledBody.slice(span.start, span.end) !== span.markdown) return false;
    reconstructed += compiledBody.slice(cursor, span.start);
    cursor = span.end;
  }
  reconstructed += compiledBody.slice(cursor);
  return reconstructed === originalNormalized;
}

function buildGalleryMarkdown(srcs: readonly string[]): string {
  return ['```gallery', '#captions: hidden', ...srcs, '```'].join('\n');
}

function cleanLibraryText(value: string | undefined): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, MAX_GALLERY_TEXT);
}

interface ResolvedCatalogPhoto {
  id: string;
  order: number;
  item: MediaItem;
  analysis: PhotoAnalysisSummary;
}

/**
 * Pick the highest-quality representative for each near-duplicate group
 * (tie-breaking by earliest chronological order), considering ONLY photos not
 * excluded by prominent-people filtering so an excluded portrait never knocks
 * out a clean photo in the same group.
 */
function pickBestDuplicateIds(
  catalog: readonly ResolvedCatalogPhoto[],
  isExcludedForPeople: (entry: ResolvedCatalogPhoto) => boolean,
): Map<string, string> {
  const best = new Map<string, ResolvedCatalogPhoto>();
  for (const entry of catalog) {
    if (isExcludedForPeople(entry)) continue;
    const group = typeof entry.analysis.duplicateGroup === 'string' ? entry.analysis.duplicateGroup.trim() : '';
    if (!group) continue;
    const prev = best.get(group);
    const quality = typeof entry.analysis.quality === 'number' && Number.isFinite(entry.analysis.quality)
      ? entry.analysis.quality : 3;
    const prevQuality = prev && typeof prev.analysis.quality === 'number' && Number.isFinite(prev.analysis.quality)
      ? prev.analysis.quality : 3;
    if (!prev || quality > prevQuality || (quality === prevQuality && entry.order < prev.order)) {
      best.set(group, entry);
    }
  }
  const map = new Map<string, string>();
  for (const [group, entry] of best) map.set(group, entry.id);
  return map;
}

interface ValidatedNewOutput {
  title: string;
  excerpt: string;
  blocks: Array<
    | { type: 'text'; markdown: string }
    | { type: 'photo'; id: string; alt: string }
    | { type: 'gallery'; ids: string[] }
  >;
  warnings: string[];
}

function validateNewOutput(raw: unknown, catalogById: ReadonlyMap<string, ResolvedCatalogPhoto>): ValidatedNewOutput {
  if (!isPlainObject(raw)) {
    throw new PhotoDraftError('invalid_model_output', 'Model output must be a JSON object');
  }
  checkAllowedKeys(raw, ['title', 'excerpt', 'blocks'], ['warnings'], 'Draft output');
  const title = validatePlainLine(raw.title, MAX_TITLE, 'title');
  const excerpt = validatePlainLine(raw.excerpt, MAX_EXCERPT, 'excerpt');
  const warnings = validateWarnings(raw.warnings);
  if (!Array.isArray(raw.blocks) || raw.blocks.length === 0 || raw.blocks.length > MAX_BLOCKS) {
    throw new PhotoDraftError('invalid_model_output', `blocks must contain 1–${MAX_BLOCKS} items`);
  }
  const seenIds = new Set<string>();
  const blocks: ValidatedNewOutput['blocks'] = [];
  for (const entry of raw.blocks) {
    if (!isPlainObject(entry) || typeof entry.type !== 'string') {
      throw new PhotoDraftError('invalid_model_output', 'Each block must be an object with a type');
    }
    if (entry.type === 'text') {
      checkAllowedKeys(entry, ['type', 'markdown'], [], 'Text block');
      blocks.push({ type: 'text', markdown: validateProseMarkdown(entry.markdown) });
    } else if (entry.type === 'photo') {
      checkAllowedKeys(entry, ['type', 'id', 'alt'], [], 'Photo block');
      const id = typeof entry.id === 'string' ? entry.id.trim() : '';
      if (!PHOTO_ID_RE.test(id) || !catalogById.has(id)) {
        throw new PhotoDraftError('unknown_photo_id', `Unknown photo ID "${id}"`);
      }
      if (seenIds.has(id)) {
        throw new PhotoDraftError('duplicate_photo_id', `Duplicate photo ID "${id}"`);
      }
      seenIds.add(id);
      blocks.push({ type: 'photo', id, alt: validateAltText(entry.alt) });
    } else if (entry.type === 'gallery') {
      checkAllowedKeys(entry, ['type', 'ids'], [], 'Gallery block');
      if (!Array.isArray(entry.ids) || entry.ids.length === 0 || entry.ids.length > MAX_GALLERY_IDS) {
        throw new PhotoDraftError('invalid_model_output', `Gallery ids must contain 1–${MAX_GALLERY_IDS} photo IDs`);
      }
      const ids: string[] = [];
      for (const rawId of entry.ids) {
        const id = typeof rawId === 'string' ? rawId.trim() : '';
        if (!PHOTO_ID_RE.test(id) || !catalogById.has(id)) {
          throw new PhotoDraftError('unknown_photo_id', `Unknown photo ID "${id}"`);
        }
        if (seenIds.has(id)) {
          throw new PhotoDraftError('duplicate_photo_id', `Duplicate photo ID "${id}"`);
        }
        seenIds.add(id);
        ids.push(id);
      }
      blocks.push({ type: 'gallery', ids });
    } else {
      throw new PhotoDraftError('invalid_model_output', `Unsupported block type "${entry.type}"`);
    }
  }
  return { title, excerpt, blocks, warnings };
}

interface ValidatedInsertOutput {
  insertions: Array<
    | { afterSegment: number; type: 'photo'; id: string; alt: string }
    | { afterSegment: number; type: 'gallery'; ids: string[] }
  >;
  warnings: string[];
}

function validateInsertOutput(
  raw: unknown,
  segmentCount: number,
  catalogById: ReadonlyMap<string, ResolvedCatalogPhoto>,
): ValidatedInsertOutput {
  if (!isPlainObject(raw)) {
    throw new PhotoDraftError('invalid_model_output', 'Model output must be a JSON object');
  }
  checkAllowedKeys(raw, ['insertions'], ['warnings'], 'Photo insertion output');
  const warnings = validateWarnings(raw.warnings);
  if (!Array.isArray(raw.insertions) || raw.insertions.length > MAX_BLOCKS) {
    throw new PhotoDraftError('invalid_model_output', `insertions must be an array of at most ${MAX_BLOCKS} items`);
  }
  const seenIds = new Set<string>();
  const insertions: ValidatedInsertOutput['insertions'] = [];
  for (const entry of raw.insertions) {
    if (!isPlainObject(entry) || typeof entry.type !== 'string') {
      throw new PhotoDraftError('invalid_model_output', 'Each insertion must be an object with a type');
    }
    const afterSegment = entry.afterSegment;
    if (typeof afterSegment !== 'number' || !Number.isInteger(afterSegment) || afterSegment < -1 || afterSegment >= segmentCount) {
      throw new PhotoDraftError('invalid_segment_index', `Invalid afterSegment index ${String(afterSegment)}`);
    }
    if (entry.type === 'photo') {
      checkAllowedKeys(entry, ['afterSegment', 'type', 'id', 'alt'], [], 'Photo insertion');
      const id = typeof entry.id === 'string' ? entry.id.trim() : '';
      if (!PHOTO_ID_RE.test(id) || !catalogById.has(id)) {
        throw new PhotoDraftError('unknown_photo_id', `Unknown photo ID "${id}"`);
      }
      if (seenIds.has(id)) {
        throw new PhotoDraftError('duplicate_photo_id', `Duplicate photo ID "${id}"`);
      }
      seenIds.add(id);
      insertions.push({ afterSegment, type: 'photo', id, alt: validateAltText(entry.alt) });
    } else if (entry.type === 'gallery') {
      checkAllowedKeys(entry, ['afterSegment', 'type', 'ids'], [], 'Gallery insertion');
      if (!Array.isArray(entry.ids) || entry.ids.length === 0 || entry.ids.length > MAX_GALLERY_IDS) {
        throw new PhotoDraftError('invalid_model_output', `Gallery ids must contain 1–${MAX_GALLERY_IDS} photo IDs`);
      }
      const ids: string[] = [];
      for (const rawId of entry.ids) {
        const id = typeof rawId === 'string' ? rawId.trim() : '';
        if (!PHOTO_ID_RE.test(id) || !catalogById.has(id)) {
          throw new PhotoDraftError('unknown_photo_id', `Unknown photo ID "${id}"`);
        }
        if (seenIds.has(id)) {
          throw new PhotoDraftError('duplicate_photo_id', `Duplicate photo ID "${id}"`);
        }
        seenIds.add(id);
        ids.push(id);
      }
      insertions.push({ afterSegment, type: 'gallery', ids });
    } else {
      throw new PhotoDraftError('invalid_model_output', `Unsupported insertion type "${entry.type}"`);
    }
  }
  return { insertions, warnings };
}

function buildImageEntries(
  item: MediaItem,
  locale: Locale,
  singleAlt?: string,
): { de: ImageMeta; en: ImageMeta } {
  const formatPart = item.format === 'jpeg' ? { format: 'jpeg' as const } : {};
  const altDe = cleanLibraryText(item.alt.de) || (locale === 'de' && singleAlt ? cleanLibraryText(singleAlt) : '');
  const altEn = cleanLibraryText(item.alt.en) || (locale === 'en' && singleAlt ? cleanLibraryText(singleAlt) : '');
  const capDe = cleanLibraryText(item.caption.de);
  const capEn = cleanLibraryText(item.caption.en);
  return {
    de: {
      width: item.width,
      height: item.height,
      ...formatPart,
      ...(altDe ? { alt: altDe } : {}),
      ...(capDe ? { caption: capDe } : {}),
    },
    en: {
      width: item.width,
      height: item.height,
      ...formatPart,
      ...(altEn ? { alt: altEn } : {}),
      ...(capEn ? { caption: capEn } : {}),
    },
  };
}

function syntheticPreviewPair(
  locale: Locale,
  title: string,
  excerpt: string,
  bodyMarkdown: string,
  images: { de: Record<string, ImageMeta>; en: Record<string, ImageMeta> },
  meta?: PhotoDraftPreviewMeta,
): PostPair {
  const emptyLocale = (loc: Locale) => ({
    locale: loc,
    slug: 'preview-draft',
    title: loc === locale ? title : '',
    country: typeof meta?.country === 'string' ? meta.country.slice(0, 200) : '',
    excerpt: loc === locale ? excerpt : '',
    heroImage: { src: '', alt: '', width: 0, height: 0 },
    bodyMarkdown: loc === locale ? bodyMarkdown : '',
    images: images[loc],
    status: 'draft' as const,
  });
  const dateStr = typeof meta?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(meta.date)
    ? meta.date : '';
  const countryCode = typeof meta?.countryCode === 'string' && /^[A-Za-z]{2}$/.test(meta.countryCode)
    ? meta.countryCode.toUpperCase() : '';
  const region = typeof meta?.region === 'string' && ['europe', 'asia', 'africa', 'north-america', 'south-america', 'oceania', 'antarctica'].includes(meta.region)
    ? meta.region as PostPair['shared']['region'] : 'europe';
  return {
    translationKey: '00000000-0000-4000-8000-000000000000',
    status: 'draft',
    shared: {
      date: dateStr,
      countryCode,
      region,
      coordinates: { lat: 0, lng: 0 },
    },
    de: emptyLocale('de'),
    en: emptyLocale('en'),
  };
}

function withSrcdocCspMeta(html: string, imageBase: string): string {
  // frame-ancestors is ignored/warned in <meta> CSP; strip it while keeping img-src / default-src.
  const metaPolicy = previewCsp(imageBase)
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part && !part.startsWith('frame-ancestors'))
    .join('; ');
  const escaped = metaPolicy.replaceAll('"', '&quot;');
  return html.replace('<meta charset="utf-8">', `<meta charset="utf-8">\n<meta http-equiv="Content-Security-Policy" content="${escaped}">`);
}

/**
 * Compile and validate a photo-backed AI draft (Mode 1 or Mode 2) against
 * authoritative `MediaStore` rows, returning Markdown, BOTH-locale `images`
 * maps, unused photo lists, warnings, and rendered preview HTML.
 */
export async function compilePhotoDraft(
  input: CompilePhotoDraftInput,
  deps: { media: Pick<MediaStore, 'get' | 'descriptions'>; imageBase: string },
): Promise<CompiledPhotoDraft> {
  if (!isPlainObject(input)) {
    throw new PhotoDraftError('invalid_request', 'Request body must be an object');
  }
  const { mode, locale } = input;
  if (mode !== 'new' && mode !== 'insert-photos') {
    throw new PhotoDraftError('invalid_request', 'mode must be "new" or "insert-photos"');
  }
  if (locale !== 'de' && locale !== 'en') {
    throw new PhotoDraftError('invalid_request', 'locale must be "de" or "en"');
  }
  if (!Array.isArray(input.photos) || input.photos.length === 0 || input.photos.length > MAX_PHOTOS) {
    throw new PhotoDraftError('invalid_photo_catalog', `photos must contain 1–${MAX_PHOTOS} entries`);
  }

  const allowPeople = new Set<string>(
    Array.isArray(input.allowPeopleIds)
      ? input.allowPeopleIds.filter((id): id is string => typeof id === 'string' && PHOTO_ID_RE.test(id))
      : [],
  );

  // Validate existingImages if provided (prototype-safe copy)
  const imagesDe: Record<string, ImageMeta> = {};
  const imagesEn: Record<string, ImageMeta> = {};
  if (input.existingImages !== undefined) {
    if (!isPlainObject(input.existingImages)) {
      throw new PhotoDraftError('invalid_request', 'existingImages must be an object');
    }
    for (const [loc, target] of [['de', imagesDe], ['en', imagesEn]] as const) {
      const rawMap = input.existingImages[loc];
      if (rawMap === undefined) continue;
      const err = imagesMapError(rawMap);
      if (err) throw new PhotoDraftError('invalid_request', `existingImages.${loc}: ${err}`);
      safeAssignImages(target, canonicalImagesMap(rawMap));
    }
  }

  // Resolve and validate every catalog photo against MediaStore
  const catalog: ResolvedCatalogPhoto[] = [];
  const catalogById = new Map<string, ResolvedCatalogPhoto>();
  const seenKeys = new Set<string>();
  for (let i = 0; i < input.photos.length; i++) {
    const raw = input.photos[i];
    if (!isPlainObject(raw) || typeof raw.id !== 'string' || !PHOTO_ID_RE.test(raw.id) || typeof raw.key !== 'string') {
      throw new PhotoDraftError('invalid_photo_catalog', `Invalid catalog entry at index ${i}`);
    }
    if (catalogById.has(raw.id)) {
      throw new PhotoDraftError('invalid_photo_catalog', `Duplicate catalog photo ID "${raw.id}"`);
    }
    try { assertSafeKey(raw.key); } catch {
      throw new PhotoDraftError('invalid_photo_catalog', `Unsafe media key "${raw.key}"`);
    }
    if (seenKeys.has(raw.key)) {
      throw new PhotoDraftError('invalid_photo_catalog', `Duplicate media key "${raw.key}"`);
    }
    seenKeys.add(raw.key);
    if (isHeaderPhotoKey(raw.key)) {
      throw new PhotoDraftError('header_photo_forbidden', `Header photo "${raw.key}" cannot be placed in the story body`);
    }
    const item = await deps.media.get(raw.key);
    if (!item) {
      throw new PhotoDraftError('photo_not_found', `Media item "${raw.key}" not found`);
    }
    if (item.status !== 'ready' || !Number.isInteger(item.width) || item.width <= 0 || !Number.isInteger(item.height) || item.height <= 0) {
      throw new PhotoDraftError('photo_not_ready', `Media item "${raw.key}" is not ready`);
    }
    const analysis: PhotoAnalysisSummary = isPlainObject(raw.analysis) ? {
      ...(typeof raw.analysis.description === 'string' ? { description: raw.analysis.description.slice(0, 300) } : {}),
      ...(typeof raw.analysis.scene === 'string' ? { scene: raw.analysis.scene.slice(0, 120) } : {}),
      ...(raw.analysis.timeOfDay === 'day' || raw.analysis.timeOfDay === 'night' || raw.analysis.timeOfDay === 'unknown'
        ? { timeOfDay: raw.analysis.timeOfDay } : {}),
      ...(typeof raw.analysis.peopleProminent === 'boolean' ? { peopleProminent: raw.analysis.peopleProminent } : {}),
      ...(typeof raw.analysis.quality === 'number' && Number.isFinite(raw.analysis.quality)
        ? { quality: Math.max(1, Math.min(5, Math.round(raw.analysis.quality))) } : {}),
      ...(typeof raw.analysis.duplicateGroup === 'string' && raw.analysis.duplicateGroup.trim()
        ? { duplicateGroup: raw.analysis.duplicateGroup.trim().slice(0, 80) } : { duplicateGroup: null }),
    } : {};

    const entry: ResolvedCatalogPhoto = { id: raw.id, order: i, item, analysis };
    catalog.push(entry);
    catalogById.set(raw.id, entry);
  }

  const isExcludedForPeople = (entry: ResolvedCatalogPhoto): boolean =>
    entry.analysis.peopleProminent === true && !allowPeople.has(entry.id);

  const bestDuplicateIds = pickBestDuplicateIds(catalog, isExcludedForPeople);
  const placedIds: string[] = [];
  const placedSet = new Set<string>();
  const usedDuplicateGroups = new Set<string>();

  const isExcludedForDuplicate = (entry: ResolvedCatalogPhoto): boolean => {
    const group = entry.analysis.duplicateGroup;
    if (!group) return false;
    return bestDuplicateIds.get(group) !== entry.id || usedDuplicateGroups.has(group);
  };

  const acceptPhoto = (id: string, singleAlt?: string): ResolvedCatalogPhoto | null => {
    const entry = catalogById.get(id)!;
    if (isExcludedForPeople(entry)) return null;
    if (isExcludedForDuplicate(entry)) return null;
    placedIds.push(id);
    placedSet.add(id);
    if (entry.analysis.duplicateGroup) usedDuplicateGroups.add(entry.analysis.duplicateGroup);
    const pair = buildImageEntries(entry.item, locale, singleAlt);
    safeAssignImages(imagesDe, { [entry.item.src]: pair.de });
    safeAssignImages(imagesEn, { [entry.item.src]: pair.en });
    return entry;
  };

  let compiledBody = '';
  let compiledTitle: string | undefined;
  let compiledExcerpt: string | undefined;
  let warnings: string[] = [];
  let mode2Verified: boolean | undefined;

  if (mode === 'new') {
    const validated = validateNewOutput(input.modelOutput, catalogById);
    compiledTitle = validated.title;
    compiledExcerpt = validated.excerpt;
    warnings = validated.warnings;

    const parts: string[] = [];
    for (const block of validated.blocks) {
      if (block.type === 'text') {
        parts.push(block.markdown);
      } else if (block.type === 'photo') {
        const accepted = acceptPhoto(block.id, block.alt);
        if (accepted) parts.push(imageMarkdown(block.alt, accepted.item.src));
      } else {
        const sortedIds = [...block.ids].sort((a, b) => catalogById.get(a)!.order - catalogById.get(b)!.order);
        const srcs: string[] = [];
        for (const id of sortedIds) {
          const accepted = acceptPhoto(id);
          if (accepted) srcs.push(accepted.item.src);
        }
        if (srcs.length > 0) parts.push(buildGalleryMarkdown(srcs));
      }
    }
    compiledBody = parts.join('\n\n');
    if (compiledBody.length > MAX_BODY) {
      throw new PhotoDraftError('invalid_model_output', 'Compiled body exceeds maximum length');
    }
  } else {
    if (typeof input.existingBody !== 'string' || !input.existingBody.trim()) {
      throw new PhotoDraftError('invalid_request', 'existingBody is required in insert-photos mode');
    }
    const originalBody = input.existingBody;
    const eol = originalBody.includes('\r\n') ? '\r\n' : '\n';
    const existingUrls = extractExistingBodyImageUrls(originalBody);
    const segments = splitStorySegments(originalBody);
    if (segments.length === 0) {
      throw new PhotoDraftError('invalid_request', 'existingBody has no text segments');
    }
    const validated = validateInsertOutput(input.modelOutput, segments.length, catalogById);
    // Reject insertions referencing any photo already present in the existing story
    for (const ins of validated.insertions) {
      const idsToCheck = ins.type === 'photo' ? [ins.id] : ins.ids;
      for (const id of idsToCheck) {
        const entry = catalogById.get(id)!;
        if (existingUrls.has(entry.item.src)) {
          throw new PhotoDraftError('duplicate_photo_id', `Photo "${id}" is already present in the existing story`);
        }
      }
    }
    warnings = validated.warnings;

    // Group compiled insertion markdown by target segment boundary
    const byAnchor = new Map<number, string[]>();
    for (const ins of validated.insertions) {
      let md = '';
      if (ins.type === 'photo') {
        const accepted = acceptPhoto(ins.id, ins.alt);
        if (accepted) md = imageMarkdown(ins.alt, accepted.item.src);
      } else {
        const sortedIds = [...ins.ids].sort((a, b) => catalogById.get(a)!.order - catalogById.get(b)!.order);
        const srcs: string[] = [];
        for (const id of sortedIds) {
          const accepted = acceptPhoto(id);
          if (accepted) srcs.push(accepted.item.src);
        }
        if (srcs.length > 0) md = buildGalleryMarkdown(srcs).replace(/\n/g, eol);
      }
      if (!md) continue;
      const list = byAnchor.get(ins.afterSegment) ?? [];
      list.push(md);
      byAnchor.set(ins.afterSegment, list);
    }

    // Splice insertions at exact offsets in originalBody and record every inserted span
    const points: Array<{ offset: number; prefix: string; suffix: string; blocks: string[] }> = [];
    const beforeFirst = byAnchor.get(-1);
    if (beforeFirst && beforeFirst.length > 0) {
      points.push({ offset: segments[0]!.start, prefix: '', suffix: `${eol}${eol}`, blocks: beforeFirst });
    }
    for (const seg of segments) {
      const afterSeg = byAnchor.get(seg.index);
      if (afterSeg && afterSeg.length > 0) {
        points.push({ offset: seg.end, prefix: `${eol}${eol}`, suffix: '', blocks: afterSeg });
      }
    }

    const insertedSpans: InsertedBlockSpan[] = [];
    let out = '';
    let origCursor = 0;
    for (const point of points) {
      out += originalBody.slice(origCursor, point.offset);
      const insertedText = `${point.prefix}${point.blocks.join(`${eol}${eol}`)}${point.suffix}`;
      const spanStart = out.length;
      out += insertedText;
      insertedSpans.push({ start: spanStart, end: out.length, markdown: insertedText });
      origCursor = point.offset;
    }
    out += originalBody.slice(origCursor);
    compiledBody = out;

    if (compiledBody.length > MAX_BODY) {
      throw new PhotoDraftError('invalid_model_output', 'Compiled body exceeds maximum length');
    }
    mode2Verified = verifyMode2Preservation(originalBody, compiledBody, insertedSpans);
    if (!mode2Verified) {
      throw new PhotoDraftError('mode2_text_modified', 'Existing story text verification failed');
    }
  }

  // Categorize all unused photos for the review panel
  const unused: CompiledPhotoDraft['unused'] = {
    prominentPeople: [],
    nearDuplicates: [],
    unmatched: [],
  };
  for (const entry of catalog) {
    if (placedSet.has(entry.id)) continue;
    const base = {
      id: entry.id,
      key: entry.item.key,
      src: entry.item.src,
      thumbSrc: entry.item.thumbSrc,
    };
    if (isExcludedForPeople(entry)) {
      unused.prominentPeople.push({
        ...base,
        reason: 'prominent_people',
        ...(entry.analysis.description ? { detail: entry.analysis.description } : {}),
      });
    } else if (entry.analysis.duplicateGroup && bestDuplicateIds.get(entry.analysis.duplicateGroup) !== entry.id) {
      unused.nearDuplicates.push({
        ...base,
        reason: 'near_duplicate',
        detail: bestDuplicateIds.get(entry.analysis.duplicateGroup),
      });
    } else {
      unused.unmatched.push({
        ...base,
        reason: 'unmatched',
        ...(entry.analysis.description ? { detail: entry.analysis.description } : {}),
      });
    }
  }

  // Render live preview through the exact site Markdown + gallery + <picture> pipeline
  const previewTitle = compiledTitle ?? (typeof input.existingTitle === 'string' ? input.existingTitle : input.previewMeta?.title ?? '');
  const previewExcerpt = compiledExcerpt ?? (typeof input.existingExcerpt === 'string' ? input.existingExcerpt : '');
  const images = { de: imagesDe, en: imagesEn };
  const previewPair = syntheticPreviewPair(locale, previewTitle, previewExcerpt, compiledBody, images, input.previewMeta);
  const galleryMetadata = await loadGalleryMetadata(previewPair, deps.media, deps.imageBase);
  const previewHtml = withSrcdocCspMeta(
    await renderPreviewHtml(previewPair, locale, deps.imageBase, galleryMetadata[locale]),
    deps.imageBase,
  );

  return {
    mode,
    locale,
    ...(compiledTitle !== undefined ? { title: compiledTitle } : {}),
    ...(compiledExcerpt !== undefined ? { excerpt: compiledExcerpt } : {}),
    bodyMarkdown: compiledBody,
    images,
    placedIds,
    unused,
    warnings,
    previewHtml,
    ...(mode2Verified !== undefined ? { mode2Verified } : {}),
  };
}
