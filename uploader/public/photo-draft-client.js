/*
 * Pure client-side orchestration for photo-backed AI story drafting:
 *  - full paginated folder loading (pageSize = 200, deduplicated by key)
 *  - `header-*` partitioning, EXIF/filename capture-time parsing & sorting
 *  - deterministic short-ID assignment (P001, P002, …)
 *  - batched vision analysis with persistent cache lookup/store, partial-batch
 *    failure tracking, retry of failed batches, cancellation & non-vision stop
 *  - catalog preparation for drafting (filtering prominent people & near-dups)
 *
 * NO DOM ACCESS — unit-tested directly in a `vm` sandbox like `media-ai.js`.
 */
window.PhotoDraftClient = (function () {
  'use strict';

  const PAGE_SIZE = 200;
  const MAX_PHOTOS = 500;
  const DEFAULT_BATCH_SIZE = 6;
  const VISION_MAX_EDGE = 640;
  const PROMPT_VERSION = 1;
  const hasOwn = (obj, key) => obj != null && Object.prototype.hasOwnProperty.call(obj, key);

  // Deterministic 32-bit FNV-1a hex hash for per-batch duplicateGroup scoping so
  // "group-1" in batch 1 never collides with "group-1" in batch 2.
  function batchScopeId(keys) {
    let hash = 0x811c9dc5;
    const joined = [...keys].sort().join('\0');
    for (let i = 0; i < joined.length; i++) {
      hash ^= joined.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return 'b' + hash.toString(16).padStart(8, '0');
  }

  function scanInlineImageUrls(line, urls) {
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
        const ch = line[j];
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

  function extractExistingBodyImageUrls(markdown) {
    const urls = new Set();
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
        if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
          fenceChar = '';
          fenceLen = 0;
          inGallery = false;
          continue;
        }
        if (inGallery) {
          const raw = (line.split('|', 1)[0] || '').trim();
          if (raw && !raw.startsWith('#')) {
            urls.add(raw.replace(/-\d+\.(?:avif|webp|jpeg)$/i, ''));
          }
        }
        continue;
      }
      const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(containerTrim);
      if (openMatch && !(openMatch[1][0] === '`' && openMatch[2].includes('`'))) {
        fenceChar = openMatch[1][0];
        fenceLen = openMatch[1].length;
        inGallery = openMatch[2].trim().toLowerCase().split(/\s+/, 1)[0] === 'gallery';
        continue;
      }
      scanInlineImageUrls(line, urls);
    }
    return urls;
  }

  const pad2 = (n) => String(n).padStart(2, '0');

  function formatIso(year, month, day, hour, minute, second, hasTime) {
    const datePart = year + '-' + pad2(month) + '-' + pad2(day);
    return hasTime ? datePart + 'T' + pad2(hour) + ':' + pad2(minute) + ':' + pad2(second) + 'Z' : datePart;
  }

  function buildUtcTimestamp(year, month, day, hour, minute, second, hasTime) {
    if (!Number.isInteger(year) || year < 1970 || year > 2100) return null;
    if (!Number.isInteger(month) || month < 1 || month > 12) return null;
    if (!Number.isInteger(day) || day < 1 || day > 31) return null;
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null;
    if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;
    if (!Number.isInteger(second) || second < 0 || second > 59) return null;
    const ms = Date.UTC(year, month - 1, day, hour, minute, second);
    const check = new Date(ms);
    if (
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() !== month - 1 ||
      check.getUTCDate() !== day ||
      check.getUTCHours() !== hour ||
      check.getUTCMinutes() !== minute ||
      check.getUTCSeconds() !== second
    ) {
      return null;
    }
    return { timeMs: ms, iso: formatIso(year, month, day, hour, minute, second, hasTime), hasTime };
  }

  function basenameOf(key) {
    const trimmed = String(key ?? '').trim();
    const slash = trimmed.lastIndexOf('/');
    const base = slash === -1 ? trimmed : trimmed.slice(slash + 1);
    return base.replace(/\.[a-z0-9]{2,5}$/i, '');
  }

  function isHeaderPhotoKey(key) {
    return /^header-/i.test(basenameOf(key));
  }

  // Mirrors uploader/src/photo-draft-dates.ts FILENAME_PATTERNS.
  const FILENAME_PATTERNS = [
    {
      re: /(?:^|[-_])(\d{1,2})[-_](\d{1,2})[-_]((?:19|20)\d{2})[-_](\d{1,2})[-_](\d{2})[-_](\d{2})(?=$|[-_])/g,
      parse: (m) => buildUtcTimestamp(Number(m[3]), Number(m[2]), Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6]), true),
    },
    {
      re: /(?:^|[-_])(\d{1,2})[-_](\d{1,2})[-_]((?:19|20)\d{2})[-_](\d{2})(\d{2})(\d{2})(?=$|[-_])/g,
      parse: (m) => buildUtcTimestamp(Number(m[3]), Number(m[2]), Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6]), true),
    },
    {
      re: /(?:^|[-_])((?:19|20)\d{2})[-_](\d{2})[-_](\d{2})[-_T](\d{2})[-_:]?(\d{2})[-_:]?(\d{2})(?=$|[-_])/g,
      parse: (m) => buildUtcTimestamp(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), true),
    },
    {
      re: /(?:^|[-_])((?:19|20)\d{2})(\d{2})(\d{2})[-_T](\d{2})(\d{2})(\d{2})(?=$|[-_])/g,
      parse: (m) => buildUtcTimestamp(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), true),
    },
    {
      re: /(?:^|[-_])(\d{1,2})[-_](\d{1,2})[-_]((?:19|20)\d{2})(?=$|[-_])/g,
      parse: (m) => buildUtcTimestamp(Number(m[3]), Number(m[2]), Number(m[1]), 0, 0, 0, false),
    },
    {
      re: /(?:^|[-_])((?:19|20)\d{2})[-_](\d{2})[-_](\d{2})(?=$|[-_])/g,
      parse: (m) => buildUtcTimestamp(Number(m[1]), Number(m[2]), Number(m[3]), 0, 0, 0, false),
    },
  ];

  function parseFilenameCaptureTime(key) {
    const base = basenameOf(key);
    if (!base) return null;
    for (const spec of FILENAME_PATTERNS) {
      spec.re.lastIndex = 0;
      let match;
      while ((match = spec.re.exec(base)) !== null) {
        const parsed = spec.parse(match);
        if (parsed) return parsed;
        spec.re.lastIndex = match.index + 1;
      }
    }
    return null;
  }

  function parseExifTakenAt(raw) {
    if (raw === null || raw === undefined) return null;
    const isDateLike = raw instanceof Date || Object.prototype.toString.call(raw) === '[object Date]';
    const date = isDateLike ? raw : typeof raw === 'string' && raw.trim() !== '' ? new Date(raw) : null;
    if (!date || Number.isNaN(date.getTime())) return null;
    const year = date.getUTCFullYear();
    if (year < 1970 || year > 2100) return null;
    return {
      timeMs: date.getTime(),
      iso: formatIso(year, date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(), true),
    };
  }

  function resolveCaptureTime(item) {
    const exif = parseExifTakenAt(item && item.exif && item.exif.takenAt);
    if (exif) return { timeMs: exif.timeMs, source: 'exif', iso: exif.iso };
    const fromName = parseFilenameCaptureTime(item && item.key);
    if (fromName) return { timeMs: fromName.timeMs, source: 'filename', iso: fromName.iso };
    return { timeMs: null, source: 'none', iso: null };
  }

  function formatPhotoId(index) {
    return 'P' + String(index + 1).padStart(3, '0');
  }

  function sortPhotosChronologically(items) {
    return (Array.isArray(items) ? items : [])
      .map((item, folderOrder) => {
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

  function partitionFolderPhotos(items) {
    const readyStory = [];
    const readyHeaders = [];
    let skippedNotReady = 0;
    for (const item of Array.isArray(items) ? items : []) {
      if (!item || item.status !== 'ready') {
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

  /**
   * Load ALL pages of a folder via `fetchPage(page, pageSize)` (which resolves
   * `{ items, total }`), deduplicating rows by `key` across page shifts.
   */
  async function collectFolderPhotos(fetchPage, signal, pageSize = PAGE_SIZE) {
    const items = [];
    const seen = new Set();
    let total = 0;
    for (let page = 1; ; page++) {
      if (signal && signal.aborted) {
        const err = new Error('Folder loading cancelled');
        err.name = 'AbortError';
        throw err;
      }
      const res = await fetchPage(page, pageSize);
      const batch = Array.isArray(res && res.items) ? res.items : [];
      if (typeof res?.total === 'number' && Number.isFinite(res.total)) total = res.total;
      for (const item of batch) {
        if (!item || typeof item.key !== 'string' || seen.has(item.key)) continue;
        seen.add(item.key);
        items.push(item);
      }
      if (batch.length === 0 || (total > 0 && page * pageSize >= total) || batch.length < pageSize) {
        return { items, total: total || items.length };
      }
    }
  }

  /**
   * Split an array into chunks of at most `size` elements.
   */
  function chunk(list, size) {
    const out = [];
    const step = Math.max(1, size | 0);
    for (let i = 0; i < list.length; i += step) out.push(list.slice(i, i + step));
    return out;
  }

  /**
   * Select the highest-quality representative per near-duplicate group
   * (excluding prominent-people shots first so an excluded portrait never
   * knocks out a clean photo in the same duplicate group), returning the
   * drafting-ready eligible photos and pre-excluded sets.
   */
  function prepareDraftCatalog(photos, analysesByKey, allowPeopleKeysOrIds) {
    const allowed = new Set(Array.isArray(allowPeopleKeysOrIds) ? allowPeopleKeysOrIds : []);
    const isExcludedPeople = (photo, analysis) =>
      Boolean(analysis && analysis.peopleProminent === true && !allowed.has(photo.key) && !allowed.has(photo.photoId));

    const bestDup = new Map();
    photos.forEach((photo, order) => {
      const analysis = hasOwn(analysesByKey, photo.key) ? analysesByKey[photo.key] : null;
      if (isExcludedPeople(photo, analysis)) return;
      const group = analysis && typeof analysis.duplicateGroup === 'string' ? analysis.duplicateGroup.trim() : '';
      if (!group) return;
      const quality = analysis && typeof analysis.quality === 'number' ? analysis.quality : 3;
      const prev = bestDup.get(group);
      if (!prev || quality > prev.quality || (quality === prev.quality && order < prev.order)) {
        bestDup.set(group, { id: photo.photoId, quality, order });
      }
    });

    const eligible = [];
    const excludedPeople = [];
    const excludedDuplicates = [];
    for (const photo of photos) {
      const analysis = hasOwn(analysesByKey, photo.key) ? analysesByKey[photo.key] : null;
      if (isExcludedPeople(photo, analysis)) {
        excludedPeople.push({ photo, analysis });
        continue;
      }
      const group = analysis && typeof analysis.duplicateGroup === 'string' ? analysis.duplicateGroup.trim() : '';
      if (group && bestDup.get(group)?.id !== photo.photoId) {
        excludedDuplicates.push({ photo, analysis, keptId: bestDup.get(group)?.id });
        continue;
      }
      eligible.push({
        id: photo.photoId,
        captureIso: photo.captureIso,
        description: analysis ? analysis.description : (photo.title || photo.key),
        scene: analysis ? analysis.scene : '',
        timeOfDay: analysis ? analysis.timeOfDay : 'unknown',
        quality: analysis ? analysis.quality : 3,
      });
    }
    return { eligible, excludedPeople, excludedDuplicates };
  }

  /**
   * Analyse selected photos in batches with cache lookup/store, progress
   * reporting, cancellation, non-vision detection, and partial-batch failure
   * recovery (call again with only the failed batches to retry).
   */
  async function runVisionBatches(opts) {
    const {
      photos,
      batchSize = DEFAULT_BATCH_SIZE,
      modelKey,
      promptVersion = PROMPT_VERSION,
      existingAnalyses = {},
      lookupCache,
      storeCache,
      prepareImage,
      analyzeBatch,
      folderName = '',
      notesHint = '',
      signal,
      onProgress,
    } = opts;

    const analyses = Object.assign(Object.create(null), existingAnalyses);
    const missingForLookup = photos.map((p) => p.key).filter((k) => !hasOwn(analyses, k));
    if (missingForLookup.length > 0 && typeof lookupCache === 'function') {
      const hits = await lookupCache(missingForLookup, modelKey, promptVersion, signal);
      if (hits && typeof hits === 'object') {
        for (const [key, val] of Object.entries(hits)) {
          if (val && typeof val === 'object') analyses[key] = val;
        }
      }
    }

    const toAnalyze = photos.filter((p) => !hasOwn(analyses, p.key));
    const batches = chunk(toAnalyze, batchSize);
    const failedBatches = [];
    let completedBatches = 0;
    let cachedCount = photos.length - toAnalyze.length;
    let analyzedCount = 0;
    let visionUnsupported = false;
    let cancelled = false;

    const emit = (status) => {
      if (typeof onProgress === 'function') {
        onProgress({
          totalPhotos: photos.length,
          cachedCount,
          analyzedCount,
          totalBatches: batches.length,
          completedBatches,
          failedBatches: failedBatches.length,
          visionUnsupported,
          cancelled,
          status,
        });
      }
    };

    emit('starting');

    for (let i = 0; i < batches.length; i++) {
      if (signal && signal.aborted) {
        cancelled = true;
        break;
      }
      const batch = batches[i];
      emit('batch');
      try {
        const prepared = [];
        for (const photo of batch) {
          if (signal && signal.aborted) {
            const err = new Error('Photo analysis cancelled');
            err.name = 'AbortError';
            throw err;
          }
          const prep = await prepareImage(photo, VISION_MAX_EDGE, signal);
          prepared.push({
            id: photo.photoId,
            key: photo.key,
            filename: basenameOf(photo.key),
            captureIso: photo.captureIso,
            dataUrl: prep.dataUrl,
          });
        }
        const batchResults = await analyzeBatch({
          photos: prepared,
          folderName,
          notesHint,
          signal,
        });
        const scope = batchScopeId(batch.map((p) => p.key));
        const toStore = [];
        for (const photo of batch) {
          const rawRes = hasOwn(batchResults, photo.photoId) ? batchResults[photo.photoId] : null;
          if (!rawRes) throw new Error('Vision batch response missing photo ' + photo.photoId);
          // Scope non-null duplicateGroup to this batch so independent batches never collide.
          const scopedGroup = rawRes.duplicateGroup
            ? (scope + ':' + String(rawRes.duplicateGroup)).slice(0, 80)
            : null;
          const res = { ...rawRes, duplicateGroup: scopedGroup };
          analyses[photo.key] = res;
          toStore.push({ key: photo.key, ...res });
        }
        analyzedCount += batch.length;
        completedBatches += 1;
        if (toStore.length > 0 && typeof storeCache === 'function') {
          try { await storeCache(toStore, modelKey, promptVersion, signal); }
          catch (_) { /* Cache persistence is best-effort; in-memory result is kept. */ }
        }
        emit('batch-done');
      } catch (error) {
        if ((signal && signal.aborted) || (error && error.name === 'AbortError')) {
          cancelled = true;
          break;
        }
        if (error && error.code === 'vision_unsupported') {
          visionUnsupported = true;
          failedBatches.push({ batchIndex: i, photos: batch, reason: error.message, visionUnsupported: true });
          break;
        }
        failedBatches.push({
          batchIndex: i,
          photos: batch,
          reason: error && error.message ? String(error.message) : 'Batch analysis failed',
          visionUnsupported: false,
        });
        emit('batch-failed');
      }
    }

    emit(cancelled ? 'cancelled' : visionUnsupported ? 'vision-unsupported' : failedBatches.length ? 'partial-failure' : 'done');
    return {
      analyses,
      cachedCount,
      analyzedCount,
      totalBatches: batches.length,
      completedBatches,
      failedBatches,
      visionUnsupported,
      cancelled,
    };
  }

  return {
    PAGE_SIZE,
    MAX_PHOTOS,
    DEFAULT_BATCH_SIZE,
    VISION_MAX_EDGE,
    PROMPT_VERSION,
    isHeaderPhotoKey,
    extractExistingBodyImageUrls,
    parseFilenameCaptureTime,
    resolveCaptureTime,
    formatPhotoId,
    sortPhotosChronologically,
    partitionFolderPhotos,
    collectFolderPhotos,
    chunk,
    prepareDraftCatalog,
    runVisionBatches,
  };
})();
