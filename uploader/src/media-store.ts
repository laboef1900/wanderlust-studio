/**
 * The media library's database layer: metadata ABOUT the image files on disk.
 *
 * @ai-warning The filesystem stays the source of truth for a file's
 * existence. A `media` row is metadata about a file under STORAGE_DIR, never
 * the other way round — that is what preserves the property ARCHITECTURE.md
 * relies on: photos survive a database loss. `media-sync.ts` reconciles the two.
 *
 * @ai-context docs/superpowers/specs/2026-07-26-media-library-and-galleries-design.md
 *   — issue #64.
 */
import { randomUUID } from 'node:crypto';
import type { DbClient, DbPool } from './db.js';
import { normalizeExposure, type MediaExif, type MediaExposure } from './exif.js';
import { storedProcessOptions, type ProcessOptions } from './pipeline.js';
import { JPEG_FORMAT, type ImageOutputFormat } from './variants.js';
import {
  assertSafeFolder as validateFolder, cleanText, normalizeTags, canonicalizeConditional,
  type MediaConditional,
} from '../public/media-conditional.js';
export { MAX_FOLDER_DEPTH, MAX_FOLDER_LEN, MAX_TAGS, MAX_TAG_LEN, normalizeTags } from '../public/media-conditional.js';

export type MediaStatus = 'processing' | 'ready' | 'failed' | 'missing';
/**
 * A FIXED ENUM, never a raw error message.
 * @ai-warning libvips embeds filesystem paths in its errors and the library UI
 * displays this field — the real error is logged to stdout only, matching the
 * global error handler's contract.
 *
 * `queue_full`: POST /upload stored the original but the encode backlog
 * refused the job (#348) — nothing was encoded; Retry or a re-send recovers it.
 */
export type MediaError = 'decode_failed' | 'encode_failed' | 'write_failed' | 'no_space' | 'queue_full';

export interface MediaItem {
  key: string;
  src: string;                 // `${baseUrl}/${key}`
  thumbSrc: string | null;     // server-derived; see thumbWidth()
  fullSrc: string | null;      // server-derived largest variant; see fullSrcFor()
  folder: string; title: string;
  alt: { de: string; en: string };
  caption: { de: string; en: string };
  tags: string[];
  width: number; height: number;        // 0 = unknown (unreadable probe)
  origBytes: number; variantBytes: number;
  status: MediaStatus; error: MediaError | null;
  exif: MediaExif;                       // lat/lng redacted for non-admins
  uploadedAt: Date;
  uploadedBy: string | null;             // redacted for non-admins
  /** Omitted means the historical AVIF + WebP pair. */
  format?: ImageOutputFormat;
  /** Snapped at upload so retry/recovery never consults mutable global settings. */
  encoding?: ProcessOptions;
}

export interface NewMediaItem {
  key: string; folder?: string; title?: string;
  alt?: { de?: string; en?: string }; caption?: { de?: string; en?: string };
  tags?: string[];
  width: number; height: number; origBytes: number;
  status: MediaStatus;                   // required — no implicit default
  exif: MediaExif;
  uploadedBy: string | null;
  format?: ImageOutputFormat;
  encoding?: ProcessOptions;
}

export type MediaPatch = Partial<Pick<NewMediaItem, 'folder' | 'title' | 'alt' | 'caption' | 'tags'>>;
export interface ChangedDescriptions {
  de: { alt: boolean; caption: boolean };
  en: { alt: boolean; caption: boolean };
}
export type ConditionalMediaResult = MediaItem & { changedDescriptions: ChangedDescriptions };

/** Compare normalized stored values, not payload presence or a later writer's row. */
function descriptionDelta(before: MediaDescriptions, after: MediaDescriptions): ChangedDescriptions {
  return {
    de: { alt: before.alt.de !== after.alt.de, caption: before.caption.de !== after.caption.de },
    en: { alt: before.alt.en !== after.alt.en, caption: before.caption.en !== after.caption.en },
  };
}

/** The library's localized gallery text for one photo (see `MediaStore.descriptions`). */
export interface MediaDescriptions {
  alt: { de: string; en: string };
  caption: { de: string; en: string };
}

/** One photo's encoding facts, as the Media page's status poll needs them. */
export interface EncodingStatus {
  key: string; status: MediaStatus; error: MediaError | null;
  thumbSrc: string | null; fullSrc: string | null; variantBytes: number;
}
/** No row under this key. Not the stored status `missing` (media-sync's "files are gone"). */
export interface EncodingAbsent { key: string; missing: true }

export interface MediaQuery {
  folder?: string; recursive?: boolean;
  q?: string; tag?: string; status?: MediaStatus;
  /** `'missing'`: photos whose DE and EN alt text are both blank (no non-whitespace character). */
  alt?: 'missing';
  sort?: 'uploaded' | 'taken' | 'title' | 'key';
  order?: 'asc' | 'desc';
  page?: number; pageSize?: number;
}

export interface MediaStore {
  list(q: MediaQuery): Promise<{ items: MediaItem[]; total: number }>;
  count?(q: MediaQuery): Promise<number>;
  get(key: string, client?: Pick<DbClient, 'query'>): Promise<MediaItem | null>;
  upsert(item: NewMediaItem): Promise<MediaItem>;
  patch(key: string, fields: MediaPatch, client?: Pick<DbClient, 'query'>): Promise<MediaItem>;
  /** Atomic field-level compare-and-set; internal patch deliberately remains unconditional. */
  patchConditional(key: string, conditional: MediaConditional): Promise<ConditionalMediaResult>;
  move(keys: string[], folder: string): Promise<number>;
  remove(key: string, client?: Pick<DbClient, 'query'>): Promise<void>;
  /** One snapshot, independent of filters; every requested key appears explicitly. */
  lookup(keys: string[]): Promise<Array<{ key: string; folder: string } | { key: string; missing: true }>>;
  /**
   * Encoding facts of exactly these keys in one read, in request order; a key
   * with no row is `{ key, missing: true }`. Reads no text, EXIF, GPS or
   * uploader column, so the answer is the same for every signed-in user.
   */
  encodingStatus(keys: string[]): Promise<Array<EncodingStatus | EncodingAbsent>>;
  /** Publish gate: unknown keys are NOT returned. Reuse the caller's transaction when supplied. */
  notReadyKeys(keys: string[], client?: Pick<DbClient, 'query'>): Promise<Set<string>>;
  /**
   * Current localized alt/caption of these keys, one query; unknown keys are
   * absent. Reads ONLY the four description columns — never EXIF, GPS or
   * uploader identity — because the result feeds rendered gallery markup.
   */
  descriptions(keys: string[]): Promise<Map<string, MediaDescriptions>>;
  /** Set a row's status; `e` is stored only for `failed` and cleared otherwise. */
  setStatus(key: string, s: MediaStatus, e?: MediaError): Promise<void>;
  /**
   * `setStatus`, but only while the row is still `processing`; resolves whether
   * it changed. The rollback of a refused enqueue (#348) MUST use this: the
   * rollback is async, and an unconditional write landing after a concurrent
   * same-key job already recorded `ready` (or its own failure) would turn an
   * encoded photo back into `failed`.
   */
  setStatusIfProcessing(key: string, s: MediaStatus, e?: MediaError): Promise<boolean>;
  setVariantBytes(key: string, bytes: number): Promise<void>;
  folders(): Promise<string[]>;
  createFolder(path: string): Promise<void>;
  renameFolder(from: string, to: string): Promise<number>;
  deleteFolder(path: string): Promise<void>;
  /** Writes ONLY the five exposure columns (normalized); resolves true when a stored value changed. */
  setExposure(key: string, exposure: MediaExposure): Promise<boolean>;
  /** Keys with a row but no matching file on disk are marked missing by media-sync. */
  allKeys(): Promise<string[]>;
}

export class MediaStoreError extends Error {
  code?: string;
  constructor(message: string, code?: string) { super(message); this.code = code; }
}

export class MediaChangedError extends MediaStoreError {
  constructor(readonly current: MediaItem) { super('media_changed', 'media_changed'); }
}

function conditionalInput(value: MediaConditional): MediaConditional {
  try { return canonicalizeConditional({ conditional: value }); }
  catch { throw new MediaStoreError('invalid_media_conditional'); }
}

/** Fixed SQL-column allowlist, shared by the memory comparison and PG predicates. */
function conditionalFields(fields: MediaPatch): Array<[string, string | string[]]> {
  const out: Array<[string, string | string[]]> = [];
  if (fields.title !== undefined) out.push(['title', fields.title]);
  if (fields.folder !== undefined) out.push(['folder', fields.folder]);
  if (fields.alt?.de !== undefined) out.push(['alt_de', fields.alt.de]);
  if (fields.alt?.en !== undefined) out.push(['alt_en', fields.alt.en]);
  if (fields.caption?.de !== undefined) out.push(['caption_de', fields.caption.de]);
  if (fields.caption?.en !== undefined) out.push(['caption_en', fields.caption.en]);
  if (fields.tags !== undefined) out.push(['tags', fields.tags]);
  return out;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/**
 * One folder-path segment. Unicode letter/digit at both ends; the interior may
 * additionally use space, hyphen, underscore and dot.
 *
 * @ai-warning Deliberately excludes control/format characters (bidi overrides,
 * zero-width joiners), HTML and URL metacharacters, path traversal, and the
 * SQL `LIKE` wildcard `%`. `assertSafeKey`'s narrowness is not reusable here
 * because folder names are human-facing and must allow "Patagonien Süd".
 *
 * `_` — the OTHER LIKE wildcard — is deliberately allowed, because `trip_1` is
 * an ordinary folder name and no folder value ever reaches a LIKE pattern:
 * subtree matching uses `starts_with()` (see `where()` below) and free-text
 * search escapes its wildcards in `likePattern()`. Should a `LIKE folder || …`
 * ever be introduced, this must be revisited — that is the whole reason
 * `starts_with` is used instead.
 */
// Limits and canonicalization are shared with the browser's outcome probe.
/** Unbounded LIMIT would materialize the whole table per request. */
export const MAX_PAGE_SIZE = 200;
export const DEFAULT_PAGE_SIZE = 50;

export function assertSafeFolder(path: string): void {
  try { validateFolder(path); }
  catch (error) { throw new MediaStoreError(error instanceof Error ? error.message : 'invalid folder'); }
}


/** Every ancestor of a folder path, root-first, excluding '' — for upserting the tree. */
export function folderAncestry(path: string): string[] {
  if (path === '') return [];
  const segs = path.split('/');
  return segs.map((_, i) => segs.slice(0, i + 1).join('/'));
}

/**
 * @ai-warning An allow-list MAP, not raw input. `sort` and `order` are SQL
 * identifiers/keywords, which `pg` cannot parameterize, and the TypeScript
 * union type is erased at runtime while the value arrives from a query string.
 * Own-property lookup only — a bare index would resolve 'constructor' to
 * something truthy.
 */
const SORT_COL = { uploaded: 'uploaded_at', taken: 'taken_at', title: 'title', key: 'key' } as const;

export function sortColumn(sort: unknown): string {
  return typeof sort === 'string' && Object.prototype.hasOwnProperty.call(SORT_COL, sort)
    ? SORT_COL[sort as keyof typeof SORT_COL]
    : SORT_COL.uploaded;
}

export function pageSizeOf(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_PAGE_SIZE;
  return Math.min(Math.floor(n), MAX_PAGE_SIZE);
}

/**
 * Escape the `LIKE` wildcards in a search term.
 * @ai-note A bare `_` is otherwise a single-character wildcard, and a pattern
 * like `%a%a%a%a%a%a` is a cheap authenticated CPU sink on the process that
 * also serves the blog. Used with `ILIKE $n ESCAPE '\'`.
 */
export function likePattern(q: unknown): string {
  return `%${String(q ?? '').replace(/[\\%_]/g, '\\$&')}%`;
}

/**
 * The width of the thumbnail that actually EXISTS for a photo.
 *
 * @ai-warning Server-derived on purpose. `variantWidths()` never upscales, so
 * a photo narrower than 640px has no `-640` thumbnail — only the intrinsic
 * width, using `.webp` for modern rows or `.jpeg` for JPEG-only rows. A
 * client deriving this would be a third copy of the width contract, which the
 * codebase deliberately keeps in exactly two cross-referenced places
 * (uploader/src/variants.ts and site/src/lib/images.ts).
 */
export function thumbWidth(width: number): number | null {
  if (!Number.isInteger(width) || width <= 0) return null;
  return Math.min(640, width);
}

function thumbSrcFor(
  baseUrl: string,
  key: string,
  width: number,
  status: MediaStatus,
  format?: ImageOutputFormat,
): string | null {
  // A photo still encoding (or failed) has no variant files yet — offering a
  // URL that 404s would just produce broken images in the library grid.
  if (status !== 'ready') return null;
  const w = thumbWidth(width);
  const extension = format === JPEG_FORMAT ? JPEG_FORMAT : 'webp';
  return w === null ? null : `${baseUrl}/${key}-${w}.${extension}`;
}

/**
 * The largest variant that EXISTS for a photo — what the fullscreen viewer
 * shows (#570).
 *
 * @ai-warning Server-derived for the same reason as `thumbWidth`: the client
 * must not become a third copy of the width contract. `variantWidths()` always
 * appends the intrinsic width (variants.ts), so `-${width}` is the full-size
 * file — `.webp` for modern rows, `.jpeg` for JPEG-only rows. Null exactly when
 * the thumbnail is: no variant files before `ready`, none for an unknown width.
 */
function fullSrcFor(
  baseUrl: string,
  key: string,
  width: number,
  status: MediaStatus,
  format?: ImageOutputFormat,
): string | null {
  if (status !== 'ready' || thumbWidth(width) === null) return null;
  const extension = format === JPEG_FORMAT ? JPEG_FORMAT : 'webp';
  return `${baseUrl}/${key}-${width}.${extension}`;
}

// ---------------------------------------------------------------------------
// Serialization
// ---------------------------------------------------------------------------

/**
 * Strip the fields a non-admin author must not see.
 *
 * @ai-warning `GET /media` is session-level (the gallery picker needs authors
 * to browse) where `GET /images` used to be admin-only. Handing every author
 * the GPS coordinates of every photo through a lower gate would undo the
 * Phase 0 privacy fix, so lat/lng and uploadedBy are redacted here. Tests
 * assert the REDACTION, not just the status code.
 */
export function redactForNonAdmin(item: MediaItem): MediaItem {
  return { ...item, exif: { ...item.exif, lat: null, lng: null }, uploadedBy: null };
}

// ---------------------------------------------------------------------------
// In-memory store (mirrors pgMediaStore so the suites run without a database)
// ---------------------------------------------------------------------------

/** The stored shape: everything but the three URLs, which are derived on read. */
type MemRow = Omit<MediaItem, 'src' | 'thumbSrc' | 'fullSrc'>;

export interface MediaStoreOptions { baseUrl: string }

function applyQuery(rows: MemRow[], q: MediaQuery): MemRow[] {
  const needle = String(q.q ?? '').trim().toLowerCase();
  const folder = q.folder;
  return rows.filter((r) => {
    if (folder !== undefined) {
      if (q.recursive) {
        if (folder !== '' && r.folder !== folder && !r.folder.startsWith(`${folder}/`)) return false;
      } else if (r.folder !== folder) return false;
    }
    if (q.status && r.status !== q.status) return false;
    if (q.tag && !r.tags.includes(q.tag)) return false;
    // Mirrors the SQL `!~ '\S'` in pgMediaStore.where(): blank means no non-whitespace character.
    if (q.alt === 'missing' && (/\S/.test(r.alt.de) || /\S/.test(r.alt.en))) return false;
    if (needle) {
      const hay = [r.key, r.title, r.alt.de, r.alt.en, r.caption.de, r.caption.en, ...r.tags]
        .join(' ').toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });
}

export function memoryMediaStore(opts: MediaStoreOptions): MediaStore {
  const baseUrl = opts.baseUrl.replace(/\/+$/, '');
  const rows = new Map<string, MemRow>();
  const folderSet = new Set<string>();

  const toItem = (r: MemRow): MediaItem => ({
    ...structuredClone(r),
    src: `${baseUrl}/${r.key}`,
    thumbSrc: thumbSrcFor(baseUrl, r.key, r.width, r.status, r.format),
    fullSrc: fullSrcFor(baseUrl, r.key, r.width, r.status, r.format),
  });
  const need = (key: string): MemRow => {
    const r = rows.get(key);
    if (!r) throw new MediaStoreError('media not found', 'not_found');
    return r;
  };
  const addFolders = (path: string) => folderAncestry(path).forEach((p) => folderSet.add(p));

  return {
    async list(q) {
      const filtered = applyQuery([...rows.values()], q);
      const col = sortColumn(q.sort);
      const dir = q.order === 'asc' ? 1 : -1;
      const keyOf = (r: MemRow): string | number => {
        if (col === 'taken_at') return r.exif.takenAt ? r.exif.takenAt.getTime() : -Infinity;
        if (col === 'title') return r.title;
        if (col === 'key') return r.key;
        return r.uploadedAt.getTime();
      };
      const sorted = filtered.slice().sort((a, b) => {
        const ka = keyOf(a); const kb = keyOf(b);
        const cmp = typeof ka === 'string' ? ka.localeCompare(String(kb)) : Number(ka) - Number(kb);
        return dir * cmp || a.key.localeCompare(b.key); // stable tiebreak
      });
      const size = pageSizeOf(q.pageSize);
      const page = Math.max(1, Math.floor(Number(q.page) || 1));
      return { items: sorted.slice((page - 1) * size, page * size).map(toItem), total: filtered.length };
    },
    async count(q) {
      if (q.folder !== undefined) assertSafeFolder(q.folder);
      return applyQuery([...rows.values()], q).length;
    },
    async get(key) {
      const r = rows.get(key);
      return r ? toItem(r) : null;
    },
    async lookup(keys) {
      return keys.map((key) => {
        const item = rows.get(key);
        return item ? { key, folder: item.folder } : { key, missing: true as const };
      });
    },
    async encodingStatus(keys) {
      return keys.map((key) => {
        const r = rows.get(key);
        return r ? {
          key, status: r.status, error: r.error,
          thumbSrc: thumbSrcFor(baseUrl, key, r.width, r.status, r.format),
          fullSrc: fullSrcFor(baseUrl, key, r.width, r.status, r.format),
          variantBytes: r.variantBytes,
        } : { key, missing: true as const };
      });
    },
    async upsert(item) {
      assertSafeFolder(item.folder ?? '');
      const existing = rows.get(item.key);
      // @ai-warning Mirror pgMediaStore's ON CONFLICT clause EXACTLY, blank-for-
      // blank. Its rule is "an empty incoming value keeps what is stored" (a
      // re-upload of the same bytes must not blank an existing title/alt), NOT
      // "an absent one" — `?? existing` diverges the moment a caller sends an
      // explicit '' or []. Most unit tests run against this store, so any drift
      // here passes CI and only shows up in production.
      const keep = (incoming: string | undefined, stored: string | undefined): string =>
        cleanText(incoming) || stored || '';
      const format = imageFormat(item.format);
      const encoding = mediaEncoding(format, item.encoding);
      const row: MemRow = {
        key: item.key,
        folder: item.folder ?? '',                     // pg: folder = EXCLUDED.folder
        title: keep(item.title, existing?.title),
        alt: {
          de: keep(item.alt?.de, existing?.alt.de),
          en: keep(item.alt?.en, existing?.alt.en),
        },
        caption: {
          de: keep(item.caption?.de, existing?.caption.de),
          en: keep(item.caption?.en, existing?.caption.en),
        },
        tags: normalizeTags(item.tags).length > 0 ? normalizeTags(item.tags) : existing?.tags ?? [],
        width: item.width, height: item.height,
        origBytes: item.origBytes,
        variantBytes: existing?.variantBytes ?? 0,
        status: item.status, error: null,
        ...(format ? { format } : {}),
        ...(encoding ? { encoding } : {}),
        // pg applies the same bounds at this write point (see normalizeExposure).
        exif: { ...item.exif, ...normalizeExposure(item.exif) },
        uploadedAt: existing?.uploadedAt ?? new Date(),
        // pg's ON CONFLICT clause never touches uploaded_by: the first
        // uploader stays, even once the FK has nulled it (#135).
        uploadedBy: existing ? existing.uploadedBy : item.uploadedBy ?? null,
      };
      rows.set(item.key, row);
      addFolders(row.folder);
      return toItem(row);
    },
    async patch(key, fields) {
      const r = need(key);
      if (fields.folder !== undefined) { assertSafeFolder(fields.folder); r.folder = fields.folder; addFolders(fields.folder); }
      if (fields.title !== undefined) r.title = cleanText(fields.title);
      if (fields.alt) r.alt = { de: cleanText(fields.alt.de ?? r.alt.de), en: cleanText(fields.alt.en ?? r.alt.en) };
      if (fields.caption) r.caption = { de: cleanText(fields.caption.de ?? r.caption.de), en: cleanText(fields.caption.en ?? r.caption.en) };
      if (fields.tags !== undefined) r.tags = normalizeTags(fields.tags);
      return toItem(r);
    },
    async patchConditional(key, conditional) {
      const { patch, expect } = conditionalInput(conditional);
      const r = need(key);
      const stored = new Map(conditionalFields(r));
      for (const [field, expected] of conditionalFields(expect)) {
        if (JSON.stringify(stored.get(field)) !== JSON.stringify(expected)) throw new MediaChangedError(toItem(r));
      }
      const before = { alt: { ...r.alt }, caption: { ...r.caption } };
      // No await between compare and mutation: concurrent callers cannot interleave.
      if (patch.folder !== undefined) { r.folder = patch.folder; addFolders(patch.folder); }
      if (patch.title !== undefined) r.title = patch.title;
      if (patch.alt) r.alt = { ...r.alt, ...patch.alt };
      if (patch.caption) r.caption = { ...r.caption, ...patch.caption };
      if (patch.tags !== undefined) r.tags = patch.tags;
      return { ...toItem(r), changedDescriptions: descriptionDelta(before, r) };
    },
    async move(keys, folder) {
      assertSafeFolder(folder);
      let n = 0;
      for (const k of keys) {
        const r = rows.get(k);
        if (!r) continue;
        r.folder = folder; n++;
      }
      addFolders(folder);
      return n;
    },
    async remove(key) { rows.delete(key); },
    async notReadyKeys(keys) {
      const out = new Set<string>();
      for (const k of keys) {
        const r = rows.get(k);
        if (r && r.status !== 'ready') out.add(k);
      }
      return out;
    },
    async descriptions(keys) {
      const out = new Map<string, MediaDescriptions>();
      for (const k of keys) {
        const r = rows.get(k);
        if (r) out.set(k, { alt: { ...r.alt }, caption: { ...r.caption } });
      }
      return out;
    },
    async setStatus(key, s, e) {
      const r = rows.get(key);
      if (!r) return;
      r.status = s;
      r.error = s === 'failed' ? e ?? null : null;
    },
    async setStatusIfProcessing(key, s, e) {
      const r = rows.get(key);
      if (!r || r.status !== 'processing') return false;
      r.status = s;
      r.error = s === 'failed' ? e ?? null : null;
      return true;
    },
    async setExposure(key, exposure) {
      const r = rows.get(key);
      if (!r) return false;
      const next = normalizeExposure(exposure);
      const fields = Object.keys(next) as (keyof MediaExposure)[];
      // Mirrors pg's `IS DISTINCT FROM` guard: an identical write changes nothing.
      if (fields.every((field) => r.exif[field] === next[field])) return false;
      r.exif = { ...r.exif, ...next };
      return true;
    },
    async setVariantBytes(key, bytes) {
      const r = rows.get(key);
      if (r) r.variantBytes = bytes;
    },
    async folders() {
      return [...folderSet].sort((a, b) => a.localeCompare(b));
    },
    async createFolder(path) {
      assertSafeFolder(path);
      if (path === '') return;
      addFolders(path);
    },
    async renameFolder(from, to) {
      assertSafeFolder(from); assertSafeFolder(to);
      if (from === '' || to === '') throw new MediaStoreError('cannot rename the root folder');
      if (from === to) return 0;
      if (to === from || to.startsWith(`${from}/`)) {
        throw new MediaStoreError('cannot move a folder into itself', 'invalid');
      }
      if (folderSet.has(to)) throw new MediaStoreError('target folder already exists', 'exists');
      let n = 0;
      for (const r of rows.values()) {
        // Exact match plus prefix rewrite — `Iceland` moves `Iceland/*` but
        // never `Iceland 2024`.
        if (r.folder === from) { r.folder = to; n++; }
        else if (r.folder.startsWith(`${from}/`)) { r.folder = to + r.folder.slice(from.length); n++; }
      }
      for (const f of [...folderSet]) {
        if (f === from) { folderSet.delete(f); folderSet.add(to); }
        else if (f.startsWith(`${from}/`)) { folderSet.delete(f); folderSet.add(to + f.slice(from.length)); }
      }
      addFolders(to);
      return n;
    },
    async deleteFolder(path) {
      assertSafeFolder(path);
      if (path === '') throw new MediaStoreError('cannot delete the root folder');
      const used = [...rows.values()].some((r) => r.folder === path || r.folder.startsWith(`${path}/`));
      const hasChild = [...folderSet].some((f) => f.startsWith(`${path}/`));
      if (used || hasChild) throw new MediaStoreError('folder is not empty', 'not_empty');
      folderSet.delete(path);
    },
    async allKeys() { return [...rows.keys()].sort(); },
  };
}

// ---------------------------------------------------------------------------
// Postgres store
// ---------------------------------------------------------------------------

interface MediaRow {
  key: string; folder: string; title: string;
  alt_de: string; alt_en: string; caption_de: string; caption_en: string;
  tags: string[] | null;
  width: number; height: number;
  orig_bytes: string | number; variant_bytes: string | number;
  status: MediaStatus; error: MediaError | null;
  taken_at: Date | null; camera: string | null; lens: string | null;
  lat: number | null; lng: number | null;
  focal_length: number | null; focal_length_35mm: number | null;
  f_number: number | null; iso: number | null; exposure_time: number | null;
  uploaded_at: Date; uploaded_by: string | null;
  format: unknown;
  encoding: unknown;
}

function imageFormat(value: unknown): ImageOutputFormat | undefined {
  if (value === null || value === undefined) return undefined;
  if (value !== JPEG_FORMAT) throw new Error('invalid stored image format');
  return value;
}

function mediaEncoding(format: ImageOutputFormat | undefined, value: unknown): ProcessOptions | undefined {
  const encoding = storedProcessOptions(value);
  if (format === JPEG_FORMAT && encoding?.convertJpeg !== false) {
    throw new Error('jpeg media requires its persisted conversion profile');
  }
  return encoding;
}

function rowToItem(r: MediaRow, baseUrl: string): MediaItem {
  const format = imageFormat(r.format);
  const encoding = mediaEncoding(format, r.encoding);
  return {
    key: r.key,
    src: `${baseUrl}/${r.key}`,
    thumbSrc: thumbSrcFor(baseUrl, r.key, r.width, r.status, format),
    fullSrc: fullSrcFor(baseUrl, r.key, r.width, r.status, format),
    folder: r.folder, title: r.title,
    alt: { de: r.alt_de, en: r.alt_en },
    caption: { de: r.caption_de, en: r.caption_en },
    tags: r.tags ?? [],
    width: r.width, height: r.height,
    // bigint comes back as a string from node-postgres.
    origBytes: Number(r.orig_bytes), variantBytes: Number(r.variant_bytes),
    status: r.status, error: r.error,
    exif: {
      takenAt: r.taken_at, camera: r.camera, lens: r.lens, lat: r.lat, lng: r.lng,
      focalLength: r.focal_length, focalLength35mm: r.focal_length_35mm,
      fNumber: r.f_number, iso: r.iso, exposureTime: r.exposure_time,
    },
    uploadedAt: r.uploaded_at, uploadedBy: r.uploaded_by,
    ...(format ? { format } : {}),
    ...(encoding ? { encoding } : {}),
  };
}

const COLS = `key, folder, title, alt_de, alt_en, caption_de, caption_en, tags, width, height,
              orig_bytes, variant_bytes, status, error, taken_at, camera, lens, lat, lng,
              focal_length, focal_length_35mm, f_number, iso, exposure_time,
              uploaded_at, uploaded_by, format, encoding`;

export function pgMediaStore(pool: DbPool, opts: MediaStoreOptions): MediaStore {
  const baseUrl = opts.baseUrl.replace(/\/+$/, '');

  /** Build the shared WHERE clause for list(); returns SQL plus bind values. */
  function where(q: MediaQuery): { sql: string; values: unknown[] } {
    const clauses: string[] = [];
    const values: unknown[] = [];
    if (q.folder !== undefined) {
      assertSafeFolder(q.folder);
      if (q.recursive && q.folder !== '') {
        // @ai-warning: starts_with(), never `LIKE folder || '/%'`. A folder
        // literally named `%` would make LIKE match the entire library — the
        // segment regex already excludes `%`, but this is an irreversible bulk
        // read/write path and defence in depth is cheap.
        values.push(q.folder);
        clauses.push(`(folder = $${values.length} OR starts_with(folder, $${values.length} || '/'))`);
      } else if (!q.recursive) {
        values.push(q.folder);
        clauses.push(`folder = $${values.length}`);
      }
    }
    if (q.status) { values.push(q.status); clauses.push(`status = $${values.length}`); }
    if (q.tag) { values.push(q.tag); clauses.push(`$${values.length} = ANY(tags)`); }
    // No non-whitespace character in either alt column; a constant pattern, nothing user-supplied.
    if (q.alt === 'missing') clauses.push(`alt_de !~ '\\S' AND alt_en !~ '\\S'`);
    if (q.q !== undefined && String(q.q).trim() !== '') {
      values.push(likePattern(q.q));
      const i = values.length;
      clauses.push(`(key ILIKE $${i} ESCAPE '\\' OR title ILIKE $${i} ESCAPE '\\'
                     OR alt_de ILIKE $${i} ESCAPE '\\' OR alt_en ILIKE $${i} ESCAPE '\\'
                     OR caption_de ILIKE $${i} ESCAPE '\\' OR caption_en ILIKE $${i} ESCAPE '\\')`);
    }
    return { sql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', values };
  }

  async function getRow(key: string, client: Pick<DbClient, 'query'> = pool): Promise<MediaRow | null> {
    const { rows } = await client.query<MediaRow>(`SELECT ${COLS} FROM media WHERE key = $1`, [key]);
    return rows[0] ?? null;
  }

  async function ensureFolders(path: string, q: Pick<DbClient, 'query'> = pool): Promise<void> {
    for (const p of folderAncestry(path)) {
      await q.query(`INSERT INTO media_folders (path) VALUES ($1) ON CONFLICT (path) DO NOTHING`, [p]);
    }
  }

  /**
   * One transaction on a checked-out client. `media_folders` is the single
   * source of truth for the tree (db.ts), so the check + `media` rewrite +
   * `media_folders` rewrite of a rename, and the emptiness check + DELETE of a
   * delete, must land or vanish together — a dropped connection or a
   * concurrent folder create between two pool queries otherwise strands media
   * rows in a folder the tree no longer lists (#133).
   */
  async function transaction<T>(fn: (client: DbClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  return {
    async list(q) {
      const { sql, values } = where(q);
      const col = sortColumn(q.sort);
      const dir = q.order === 'asc' ? 'ASC' : 'DESC';
      const size = pageSizeOf(q.pageSize);
      const page = Math.max(1, Math.floor(Number(q.page) || 1));
      const countRes = await pool.query<{ n: string }>(`SELECT count(*) AS n FROM media ${sql}`, values);
      const { rows } = await pool.query<MediaRow>(
        // `col` and `dir` are allow-listed constants, never interpolated input.
        `SELECT ${COLS} FROM media ${sql}
          ORDER BY ${col} ${dir} NULLS LAST, key ASC
          LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
        [...values, size, (page - 1) * size],
      );
      return { items: rows.map((r) => rowToItem(r, baseUrl)), total: Number(countRes.rows[0]?.n ?? 0) };
    },
    async count(q) {
      const { sql, values } = where(q);
      const countRes = await pool.query<{ n: string }>(`SELECT count(*) AS n FROM media ${sql}`, values);
      return Number(countRes.rows[0]?.n ?? 0);
    },
    async get(key, client) {
      const r = await getRow(key, client);
      return r ? rowToItem(r, baseUrl) : null;
    },
    async lookup(keys) {
      const { rows } = await pool.query<{ key: string; folder: string }>(
        `SELECT key, folder FROM media WHERE key = ANY($1::text[])`, [keys],
      );
      const folders = new Map(rows.map((row) => [row.key, row.folder]));
      return keys.map((key) => folders.has(key)
        ? { key, folder: folders.get(key)! } : { key, missing: true as const });
    },
    async encodingStatus(keys) {
      const { rows } = await pool.query<Pick<MediaRow, 'key' | 'status' | 'error' | 'width' | 'variant_bytes' | 'format'>>(
        `SELECT key, status, error, width, variant_bytes, format FROM media WHERE key = ANY($1::text[])`, [keys],
      );
      const byKey = new Map(rows.map((row) => [row.key, row]));
      return keys.map((key): EncodingStatus | EncodingAbsent => {
        const r = byKey.get(key);
        if (!r) return { key, missing: true };
        const format = imageFormat(r.format);
        return {
          key, status: r.status, error: r.error,
          thumbSrc: thumbSrcFor(baseUrl, key, r.width, r.status, format),
          fullSrc: fullSrcFor(baseUrl, key, r.width, r.status, format),
          // bigint comes back as a string from node-postgres.
          variantBytes: Number(r.variant_bytes),
        };
      });
    },
    async upsert(item) {
      const folder = item.folder ?? '';
      assertSafeFolder(folder);
      await ensureFolders(folder);
      // COALESCE on update keeps text a caller omitted (a re-upload of the same
      // bytes must not blank an existing title/alt), while status/dimensions
      // always take the new value.
      const format = imageFormat(item.format);
      const encoding = mediaEncoding(format, item.encoding);
      // @ai-warning The exposure bounds are applied HERE, at the write point, not
      // trusted from the caller: `double precision` accepts NaN and there is no
      // DB CHECK (see db.ts), so this is what keeps a stored row restorable.
      const exposure = normalizeExposure(item.exif);
      await pool.query(
        `INSERT INTO media (key, folder, title, alt_de, alt_en, caption_de, caption_en, tags,
                            width, height, orig_bytes, status, error,
                            taken_at, camera, lens, lat, lng, uploaded_by, format, encoding,
                            focal_length, focal_length_35mm, f_number, iso, exposure_time)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::text[],$9,$10,$11,$12,NULL,$13,$14,$15,$16,$17,$18,$19,$20::jsonb,
                 $21,$22,$23,$24,$25)
         ON CONFLICT (key) DO UPDATE SET
           folder = EXCLUDED.folder,
           title = CASE WHEN EXCLUDED.title = '' THEN media.title ELSE EXCLUDED.title END,
           alt_de = CASE WHEN EXCLUDED.alt_de = '' THEN media.alt_de ELSE EXCLUDED.alt_de END,
           alt_en = CASE WHEN EXCLUDED.alt_en = '' THEN media.alt_en ELSE EXCLUDED.alt_en END,
           caption_de = CASE WHEN EXCLUDED.caption_de = '' THEN media.caption_de ELSE EXCLUDED.caption_de END,
           caption_en = CASE WHEN EXCLUDED.caption_en = '' THEN media.caption_en ELSE EXCLUDED.caption_en END,
           tags = CASE WHEN cardinality(EXCLUDED.tags) = 0 THEN media.tags ELSE EXCLUDED.tags END,
           width = EXCLUDED.width, height = EXCLUDED.height, orig_bytes = EXCLUDED.orig_bytes,
           status = EXCLUDED.status, error = NULL,
           taken_at = EXCLUDED.taken_at, camera = EXCLUDED.camera, lens = EXCLUDED.lens,
           lat = EXCLUDED.lat, lng = EXCLUDED.lng,
           focal_length = EXCLUDED.focal_length, focal_length_35mm = EXCLUDED.focal_length_35mm,
           f_number = EXCLUDED.f_number, iso = EXCLUDED.iso, exposure_time = EXCLUDED.exposure_time,
           format = EXCLUDED.format, encoding = EXCLUDED.encoding`,
        [
          item.key, folder, cleanText(item.title), cleanText(item.alt?.de), cleanText(item.alt?.en),
          cleanText(item.caption?.de), cleanText(item.caption?.en), normalizeTags(item.tags),
          item.width, item.height, item.origBytes, item.status,
          item.exif.takenAt, item.exif.camera, item.exif.lens, item.exif.lat, item.exif.lng,
          item.uploadedBy, format ?? null, encoding ? JSON.stringify(encoding) : null,
          exposure.focalLength, exposure.focalLength35mm, exposure.fNumber, exposure.iso, exposure.exposureTime,
        ],
      );
      const saved = await getRow(item.key);
      if (!saved) throw new MediaStoreError('failed to save media row');
      return rowToItem(saved, baseUrl);
    },
    async patch(key, fields, client = pool) {
      const sets: string[] = [];
      const values: unknown[] = [];
      const set = (col: string, value: unknown, cast = '') => {
        values.push(value);
        sets.push(`${col} = $${values.length}${cast}`);
      };
      if (fields.folder !== undefined) { assertSafeFolder(fields.folder); await ensureFolders(fields.folder, client); set('folder', fields.folder); }
      if (fields.title !== undefined) set('title', cleanText(fields.title));
      if (fields.alt?.de !== undefined) set('alt_de', cleanText(fields.alt.de));
      if (fields.alt?.en !== undefined) set('alt_en', cleanText(fields.alt.en));
      if (fields.caption?.de !== undefined) set('caption_de', cleanText(fields.caption.de));
      if (fields.caption?.en !== undefined) set('caption_en', cleanText(fields.caption.en));
      if (fields.tags !== undefined) set('tags', normalizeTags(fields.tags), '::text[]');
      if (sets.length > 0) {
        values.push(key);
        const res = await client.query(`UPDATE media SET ${sets.join(', ')} WHERE key = $${values.length}`, values);
        if (res.rowCount === 0) throw new MediaStoreError('media not found', 'not_found');
      }
      const saved = await getRow(key, client);
      if (!saved) throw new MediaStoreError('media not found', 'not_found');
      return rowToItem(saved, baseUrl);
    },
    async patchConditional(key, conditional) {
      const { patch, expect } = conditionalInput(conditional);
      const write = async (client: Pick<DbClient, 'query'>): Promise<ConditionalMediaResult> => {
        const locked = await client.query<MediaRow>(`SELECT ${COLS} FROM media WHERE key = $1 FOR UPDATE`, [key]);
        if (!locked.rows[0]) throw new MediaStoreError('media not found', 'not_found');
        const before = rowToItem(locked.rows[0], baseUrl);
        const values: unknown[] = [key];
        const sets = conditionalFields(patch).map(([column, value]) => {
          values.push(value);
          return `${column} = $${values.length}${column === 'tags' ? '::text[]' : ''}`;
        });
        const checks = conditionalFields(expect).map(([column, value]) => {
          values.push(value);
          return `${column} IS NOT DISTINCT FROM $${values.length}${column === 'tags' ? '::text[]' : ''}`;
        });
        // PostgreSQL rechecks these predicates after a competing row writer commits.
        // RETURNING is this write's result, never a later unrelated get().
        const result = await client.query<MediaRow>(
          `UPDATE media SET ${sets.join(', ')} WHERE key = $1 AND ${checks.join(' AND ')} RETURNING ${COLS}`, values,
        );
        if (!result.rows[0]) {
          const current = await getRow(key, client);
          if (!current) throw new MediaStoreError('media not found', 'not_found');
          throw new MediaChangedError(rowToItem(current, baseUrl));
        }
        if (patch.folder !== undefined) await ensureFolders(patch.folder, client);
        const saved = rowToItem(result.rows[0], baseUrl);
        return { ...saved, changedDescriptions: descriptionDelta(before, saved) };
      };
      // The preimage, conditional mutation, delta and folder ancestors share one row lock and transaction.
      return transaction(write);
    },
    async move(keys, folder) {
      assertSafeFolder(folder);
      if (keys.length === 0) return 0;
      await ensureFolders(folder);
      const res = await pool.query(`UPDATE media SET folder = $1 WHERE key = ANY($2::text[])`, [folder, keys]);
      return res.rowCount ?? 0;
    },
    async remove(key, client = pool) {
      await client.query(`DELETE FROM media WHERE key = $1`, [key]);
    },
    async notReadyKeys(keys, client = pool) {
      if (keys.length === 0) return new Set();
      const { rows } = await client.query<{ key: string }>(
        `SELECT key FROM media WHERE key = ANY($1::text[]) AND status <> 'ready'`, [keys],
      );
      return new Set(rows.map((r) => r.key));
    },
    async descriptions(keys) {
      const out = new Map<string, MediaDescriptions>();
      if (keys.length === 0) return out;
      const { rows } = await pool.query<{
        key: string; alt_de: string; alt_en: string; caption_de: string; caption_en: string;
      }>(
        `SELECT key, alt_de, alt_en, caption_de, caption_en FROM media WHERE key = ANY($1::text[])`, [keys],
      );
      for (const r of rows) {
        out.set(r.key, { alt: { de: r.alt_de, en: r.alt_en }, caption: { de: r.caption_de, en: r.caption_en } });
      }
      return out;
    },
    async setStatus(key, s, e) {
      await pool.query(`UPDATE media SET status = $1, error = $2 WHERE key = $3`, [s, s === 'failed' ? e ?? null : null, key]);
    },
    async setStatusIfProcessing(key, s, e) {
      const res = await pool.query(
        `UPDATE media SET status = $1, error = $2 WHERE key = $3 AND status = 'processing'`,
        [s, s === 'failed' ? e ?? null : null, key],
      );
      return (res.rowCount ?? 0) > 0;
    },
    async setExposure(key, exposure) {
      const e = normalizeExposure(exposure);
      // The row comparison is NULL-safe, so an identical second write matches no
      // row: that is what makes the backfill idempotent and its `updated` count
      // honest. No other column is named.
      const res = await pool.query(
        `UPDATE media SET focal_length = $2, focal_length_35mm = $3, f_number = $4, iso = $5, exposure_time = $6
          WHERE key = $1
            AND (focal_length, focal_length_35mm, f_number, iso, exposure_time)
                IS DISTINCT FROM ($2::double precision, $3::integer, $4::double precision, $5::integer, $6::double precision)`,
        [key, e.focalLength, e.focalLength35mm, e.fNumber, e.iso, e.exposureTime],
      );
      return (res.rowCount ?? 0) > 0;
    },
    async setVariantBytes(key, bytes) {
      await pool.query(`UPDATE media SET variant_bytes = $1 WHERE key = $2`, [bytes, key]);
    },
    async folders() {
      const { rows } = await pool.query<{ path: string }>(`SELECT path FROM media_folders ORDER BY path`);
      return rows.map((r) => r.path);
    },
    async createFolder(path) {
      assertSafeFolder(path);
      if (path === '') return;
      await ensureFolders(path);
    },
    async renameFolder(from, to) {
      assertSafeFolder(from); assertSafeFolder(to);
      if (from === '' || to === '') throw new MediaStoreError('cannot rename the root folder');
      if (from === to) return 0;
      if (to.startsWith(`${from}/`)) throw new MediaStoreError('cannot move a folder into itself', 'invalid');
      return transaction(async (client) => {
        const exists = await client.query(`SELECT 1 FROM media_folders WHERE path = $1`, [to]);
        if ((exists.rowCount ?? 0) > 0) throw new MediaStoreError('target folder already exists', 'exists');
        // Exact match plus prefix rewrite, via starts_with() rather than LIKE —
        // see the @ai-warning in where(). `Iceland` moves `Iceland/*` but never
        // `Iceland 2024`.
        const res = await client.query(
          `UPDATE media SET folder = $2 || substr(folder, length($1) + 1)
            WHERE folder = $1 OR starts_with(folder, $1 || '/')`, [from, to],
        );
        await client.query(
          `UPDATE media_folders SET path = $2 || substr(path, length($1) + 1)
            WHERE path = $1 OR starts_with(path, $1 || '/')`, [from, to],
        );
        // AFTER the rewrite, never before: inserting `to` first would make the
        // UPDATE above collide with the row it just created (media_folders.path
        // is the primary key). This only fills in ancestors when `to` is nested
        // deeper than `from` — e.g. renaming `a` to `x/y` needs `x`.
        await ensureFolders(to, client);
        return res.rowCount ?? 0;
      });
    },
    async deleteFolder(path) {
      assertSafeFolder(path);
      if (path === '') throw new MediaStoreError('cannot delete the root folder');
      await transaction(async (client) => {
        const used = await client.query(
          `SELECT 1 FROM media WHERE folder = $1 OR starts_with(folder, $1 || '/') LIMIT 1`, [path],
        );
        const child = await client.query(
          `SELECT 1 FROM media_folders WHERE starts_with(path, $1 || '/') LIMIT 1`, [path],
        );
        if ((used.rowCount ?? 0) > 0 || (child.rowCount ?? 0) > 0) {
          throw new MediaStoreError('folder is not empty', 'not_empty');
        }
        await client.query(`DELETE FROM media_folders WHERE path = $1`, [path]);
      });
    },
    async allKeys() {
      const { rows } = await pool.query<{ key: string }>(`SELECT key FROM media ORDER BY key`);
      return rows.map((r) => r.key);
    },
  };
}

/** Storage key for a bulk-library upload; `contentHashKey` then appends `-<hash8>`.
 *
 * @ai-warning Deliberately NOT derived from the virtual folder: folders are
 * renameable, storage keys are immutable, and coupling them would desynchronise
 * on the first rename. Editor uploads keep their existing
 * `trips/<slug>/hero` keys unchanged.
 *
 * @ai-note This exists because KEY_RE / SAFE_KEY_RE are lowercase-only, so a
 * Leica's `L1002345.JPG` is a 400 today — bulk upload has no post slug to
 * derive a key from, so the server derives one.
 */
export function libraryKey(filename: string, now: Date): string {
  const base = String(filename ?? '')
    .replace(/\.[^.]+$/, '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')   // strip diacritics left by NFKD
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');
  return `library/${now.getUTCFullYear()}/${base || 'photo'}`;
}
