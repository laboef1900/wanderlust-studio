/**
 * Pure capture-time resolution, `header-*` partitioning, chronological sorting,
 * and deterministic short-ID assignment (`P001`, `P002`, …) for AI photo drafting.
 *
 * Priority:
 *  1. `exif.takenAt` (EXIF DateTimeOriginal, UTC-relabeled wall-clock)
 *  2. Capture timestamp parsed from the filename/key (day-month-year formats
 *     observed in Wanderlust Studio uploads, plus ISO fallback)
 *  3. Original folder order
 */

export type CaptureSource = 'exif' | 'filename' | 'none';

export interface ParsedCaptureTime {
  timeMs: number;
  iso: string;
  hasTime: boolean;
}

export interface ResolvedCaptureTime {
  timeMs: number | null;
  source: CaptureSource;
  iso: string | null;
}

export interface PhotoDateInput {
  key: string;
  exif?: { takenAt?: Date | string | null } | null;
}

export type SortedPhoto<T extends PhotoDateInput> = T & {
  captureTimeMs: number | null;
  captureSource: CaptureSource;
  captureIso: string | null;
  folderOrder: number;
};

export type AssignedPhoto<T extends PhotoDateInput> = SortedPhoto<T> & {
  photoId: string;
};

const pad2 = (n: number): string => String(n).padStart(2, '0');

function formatIso(year: number, month: number, day: number, hour: number, minute: number, second: number, hasTime: boolean): string {
  const datePart = `${year}-${pad2(month)}-${pad2(day)}`;
  return hasTime ? `${datePart}T${pad2(hour)}:${pad2(minute)}:${pad2(second)}Z` : datePart;
}

function buildUtcTimestamp(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  hasTime: boolean,
): ParsedCaptureTime | null {
  if (!Number.isInteger(year) || year < 1970 || year > 2100) return null;
  if (!Number.isInteger(month) || month < 1 || month > 12) return null;
  if (!Number.isInteger(day) || day < 1 || day > 31) return null;
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null;
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;
  if (!Number.isInteger(second) || second < 0 || second > 59) return null;
  const ms = Date.UTC(year, month - 1, day, hour, minute, second);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day
    || check.getUTCHours() !== hour
    || check.getUTCMinutes() !== minute
    || check.getUTCSeconds() !== second
  ) {
    return null;
  }
  return { timeMs: ms, iso: formatIso(year, month, day, hour, minute, second, hasTime), hasTime };
}

function basenameOf(key: string): string {
  const trimmed = String(key ?? '').trim();
  const slash = trimmed.lastIndexOf('/');
  const base = slash === -1 ? trimmed : trimmed.slice(slash + 1);
  return base.replace(/\.[a-z0-9]{2,5}$/i, '');
}

/** True when the photo's basename starts with `header-` (case-insensitive). */
export function isHeaderPhotoKey(key: string): boolean {
  return /^header-/i.test(basenameOf(key));
}

/**
 * Linear-time O(n) scanner for inline Markdown images `![alt](url)` on a single
 * line (avoids regex backtracking on repeated backslashes).
 */
function scanInlineImageUrls(line: string, urls: Set<string>): void {
  let i = 0;
  while (i < line.length) {
    const bang = line.indexOf('![', i);
    if (bang === -1) break;
    let j = bang + 2;
    let foundClose = false;
    while (j < line.length) {
      const ch = line[j];
      if (ch === '\\') {
        j += 2;
        continue;
      }
      if (ch === ']') {
        foundClose = true;
        j += 1;
        break;
      }
      j += 1;
    }
    if (!foundClose) break;
    if (line[j] !== '(') {
      i = j;
      continue;
    }
    j += 1;
    while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j += 1;
    const angle = line[j] === '<';
    if (angle) j += 1;
    const urlStart = j;
    while (j < line.length) {
      const ch = line[j]!;
      if (angle ? (ch === '>' || ch === '\n' || ch === '\r') : (ch === ')' || ch === ' ' || ch === '\t')) break;
      j += 1;
    }
    let endParen = j;
    if (angle) {
      if (line[endParen] !== '>') {
        i = endParen;
        continue;
      }
      endParen += 1;
    }
    while (endParen < line.length && line[endParen] !== ')') endParen += 1;
    if (endParen >= line.length) break;
    const rawUrl = line.slice(urlStart, j);
    if (rawUrl) urls.add(rawUrl.replace(/-\d+\.(?:avif|webp|jpeg)$/i, ''));
    i = endParen + 1;
  }
}

/**
 * Extract all image URLs already referenced in a Markdown body (both inline
 * `![alt](src)` images and photo lines inside ```gallery fences) so Mode 2
 * never inserts a photo that is already in the story.
 */
export function extractExistingBodyImageUrls(markdown: string): Set<string> {
  const urls = new Set<string>();
  if (typeof markdown !== 'string' || !markdown) return urls;
  const normalized = markdown.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  let fenceChar = '';
  let fenceLen = 0;
  let inGallery = false;

  for (const line of lines) {
    const containerTrim = line.replace(/^(?:[ ]{0,3}>[ ]?)*[ ]{0,3}/, '');
    if (fenceChar) {
      const closeMatch = /^(`{3,}|~{3,})[ \t]*$/.exec(containerTrim);
      if (closeMatch && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLen) {
        fenceChar = '';
        fenceLen = 0;
        inGallery = false;
        continue;
      }
      if (inGallery) {
        const raw = (line.split('|', 1)[0] ?? '').trim();
        if (raw && !raw.startsWith('#')) {
          urls.add(raw.replace(/-\d+\.(?:avif|webp|jpeg)$/i, ''));
        }
      }
      continue;
    }

    const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(containerTrim);
    if (openMatch && !(openMatch[1]![0] === '`' && openMatch[2]!.includes('`'))) {
      fenceChar = openMatch[1]![0]!;
      fenceLen = openMatch[1]!.length;
      inGallery = openMatch[2]!.trim().toLowerCase().split(/\s+/, 1)[0] === 'gallery';
      continue;
    }

    scanInlineImageUrls(line, urls);
  }
  return urls;
}

interface PatternSpec {
  re: RegExp;
  parse: (m: RegExpExecArray) => ParsedCaptureTime | null;
}

// Each pattern scans left-to-right; invalid calendar matches advance by 1 char
// so a non-date digit sequence earlier in the filename cannot mask a real date.
const FILENAME_PATTERNS: readonly PatternSpec[] = [
  // DD-MM-YYYY-HH-MM-SS (e.g. mexico-04-02-2021-11-59-23-<hash>)
  {
    re: /(?:^|[-_])(\d{1,2})[-_](\d{1,2})[-_]((?:19|20)\d{2})[-_](\d{1,2})[-_](\d{2})[-_](\d{2})(?=$|[-_])/g,
    parse: (m) => buildUtcTimestamp(Number(m[3]), Number(m[2]), Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6]), true),
  },
  // D-M-YYYY-HHMMSS / DD-MM-YYYY-HHMMSS (e.g. new-york-city-1-12-2024-161428-<hash>, holland-02-07-2022-165240_<hash>)
  {
    re: /(?:^|[-_])(\d{1,2})[-_](\d{1,2})[-_]((?:19|20)\d{2})[-_](\d{2})(\d{2})(\d{2})(?=$|[-_])/g,
    parse: (m) => buildUtcTimestamp(Number(m[3]), Number(m[2]), Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6]), true),
  },
  // ISO YYYY-MM-DD[-_T]HH[-_:]?MM[-_:]?SS
  {
    re: /(?:^|[-_])((?:19|20)\d{2})[-_](\d{2})[-_](\d{2})[-_T](\d{2})[-_:]?(\d{2})[-_:]?(\d{2})(?=$|[-_])/g,
    parse: (m) => buildUtcTimestamp(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), true),
  },
  // Compact camera YYYYMMDD[-_T]HHMMSS (e.g. IMG_20241201_161428)
  {
    re: /(?:^|[-_])((?:19|20)\d{2})(\d{2})(\d{2})[-_T](\d{2})(\d{2})(\d{2})(?=$|[-_])/g,
    parse: (m) => buildUtcTimestamp(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), true),
  },
  // D-M-YYYY / DD-MM-YYYY without time
  {
    re: /(?:^|[-_])(\d{1,2})[-_](\d{1,2})[-_]((?:19|20)\d{2})(?=$|[-_])/g,
    parse: (m) => buildUtcTimestamp(Number(m[3]), Number(m[2]), Number(m[1]), 0, 0, 0, false),
  },
  // ISO YYYY-MM-DD without time
  {
    re: /(?:^|[-_])((?:19|20)\d{2})[-_](\d{2})[-_](\d{2})(?=$|[-_])/g,
    parse: (m) => buildUtcTimestamp(Number(m[1]), Number(m[2]), Number(m[3]), 0, 0, 0, false),
  },
];

/**
 * Parse a capture timestamp from a media key / filename, or return `null` when
 * no valid calendar timestamp is present.
 */
export function parseFilenameCaptureTime(key: string): ParsedCaptureTime | null {
  const base = basenameOf(key);
  if (!base) return null;
  for (const spec of FILENAME_PATTERNS) {
    spec.re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = spec.re.exec(base)) !== null) {
      const parsed = spec.parse(match);
      if (parsed) return parsed;
      spec.re.lastIndex = match.index + 1;
    }
  }
  return null;
}

function parseExifTakenAt(raw: Date | string | null | undefined): { timeMs: number; iso: string } | null {
  if (raw === null || raw === undefined) return null;
  const date = raw instanceof Date ? raw : typeof raw === 'string' && raw.trim() !== '' ? new Date(raw) : null;
  if (!date || Number.isNaN(date.getTime())) return null;
  const year = date.getUTCFullYear();
  if (year < 1970 || year > 2100) return null;
  return {
    timeMs: date.getTime(),
    iso: formatIso(
      year,
      date.getUTCMonth() + 1,
      date.getUTCDate(),
      date.getUTCHours(),
      date.getUTCMinutes(),
      date.getUTCSeconds(),
      true,
    ),
  };
}

/** Resolve capture time: EXIF `takenAt` first, then filename date, else `none`. */
export function resolveCaptureTime(item: PhotoDateInput): ResolvedCaptureTime {
  const exif = parseExifTakenAt(item.exif?.takenAt);
  if (exif) return { timeMs: exif.timeMs, source: 'exif', iso: exif.iso };
  const fromName = parseFilenameCaptureTime(item.key);
  if (fromName) return { timeMs: fromName.timeMs, source: 'filename', iso: fromName.iso };
  return { timeMs: null, source: 'none', iso: null };
}

/** Deterministic short ID for 0-based photo index (`P001`, `P002`, …, `P1000`). */
export function formatPhotoId(index: number): string {
  return `P${String(index + 1).padStart(3, '0')}`;
}

/**
 * Sort photos chronologically (EXIF first, then filename date), keeping
 * untimestamped photos afterwards in their original folder order.
 */
export function sortPhotosChronologically<T extends PhotoDateInput>(items: readonly T[]): SortedPhoto<T>[] {
  return items
    .map((item, folderOrder): SortedPhoto<T> => {
      const resolved = resolveCaptureTime(item);
      return {
        ...item,
        captureTimeMs: resolved.timeMs,
        captureSource: resolved.source,
        captureIso: resolved.iso,
        folderOrder,
      };
    })
    .sort((a, b) => {
      if (a.captureTimeMs !== null && b.captureTimeMs !== null) {
        return a.captureTimeMs - b.captureTimeMs || a.folderOrder - b.folderOrder;
      }
      if (a.captureTimeMs !== null) return -1;
      if (b.captureTimeMs !== null) return 1;
      return a.folderOrder - b.folderOrder;
    });
}

export interface PartitionedFolderPhotos<T extends PhotoDateInput> {
  /** Ready non-header photos in capture order with deterministic `P001`..`PNNN` IDs. */
  storyPhotos: AssignedPhoto<T>[];
  /** Ready `header-*` photos in capture order, offered as optional title images. */
  headerPhotos: SortedPhoto<T>[];
  /** Count of items skipped because `status !== 'ready'`. */
  skippedNotReady: number;
}

/**
 * Filter a folder listing to `status === 'ready'`, separate `header-*` files
 * from story photos, sort chronologically, and assign short IDs (`P001`, …).
 */
export function partitionFolderPhotos<T extends PhotoDateInput & { status: string }>(
  items: readonly T[],
): PartitionedFolderPhotos<T> {
  const readyStory: T[] = [];
  const readyHeaders: T[] = [];
  let skippedNotReady = 0;
  for (const item of items) {
    if (item.status !== 'ready') {
      skippedNotReady += 1;
      continue;
    }
    if (isHeaderPhotoKey(item.key)) readyHeaders.push(item);
    else readyStory.push(item);
  }
  const storyPhotos = sortPhotosChronologically(readyStory).map((item, index) => ({
    ...item,
    photoId: formatPhotoId(index),
  }));
  const headerPhotos = sortPhotosChronologically(readyHeaders);
  return { storyPhotos, headerPhotos, skippedNotReady };
}
