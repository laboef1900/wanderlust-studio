/**
 * Persistent cache for per-photo AI vision analyses used by photo-backed
 * story drafting. Keyed by `(mediaKey, modelKey, promptVersion)` so a second
 * run over the same folder skips already-analysed photos.
 */
import type { DbPool } from './db.js';
import { isPlainObject } from './request-guards.js';
import { assertSafeKey } from './storage.js';

export type PhotoTimeOfDay = 'day' | 'night' | 'unknown';

export interface PhotoAnalysisValue {
  description: string;
  scene: string;
  timeOfDay: PhotoTimeOfDay;
  peopleProminent: boolean;
  quality: number;
  duplicateGroup: string | null;
}

export interface PhotoAnalysisCacheEntry extends PhotoAnalysisValue {
  key: string;
}

export interface PhotoAnalysisCache {
  lookup(keys: readonly string[], modelKey: string, promptVersion: number): Promise<Record<string, PhotoAnalysisValue>>;
  store(entries: readonly PhotoAnalysisCacheEntry[], modelKey: string, promptVersion: number): Promise<number>;
  deleteByKey(key: string): Promise<void>;
}

export const PHOTO_ANALYSIS_PROMPT_VERSION = 1;
export const MAX_CACHE_LOOKUP_KEYS = 500;
export const MAX_CACHE_STORE_ENTRIES = 100;
const MAX_MODEL_KEY = 160;
const MAX_DESCRIPTION = 300;
const MAX_SCENE = 120;
const MAX_DUP_GROUP = 80;

export class PhotoAnalysisCacheError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PhotoAnalysisCacheError';
  }
}

function cleanLine(value: unknown, max: number, label: string, required: boolean): string {
  if (typeof value !== 'string') {
    if (!required && (value === null || value === undefined)) return '';
    throw new PhotoAnalysisCacheError(`${label} must be a string`);
  }
  const cleaned = value.replace(/\s+/gu, ' ').replace(/\p{C}/gu, '').trim().slice(0, max);
  const safe = /[\uD800-\uDBFF]$/.test(cleaned) ? cleaned.slice(0, -1) : cleaned;
  if (required && !safe) throw new PhotoAnalysisCacheError(`${label} must be non-empty`);
  return safe;
}

export function validateModelKey(value: unknown): string {
  const key = cleanLine(value, MAX_MODEL_KEY, 'modelKey', true);
  return key;
}

export function validatePromptVersion(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 1000) {
    throw new PhotoAnalysisCacheError('promptVersion must be an integer between 1 and 1000');
  }
  return value;
}

export function validateCacheEntry(raw: unknown): PhotoAnalysisCacheEntry {
  if (!isPlainObject(raw)) throw new PhotoAnalysisCacheError('Analysis entry must be an object');
  if (typeof raw.key !== 'string') throw new PhotoAnalysisCacheError('Analysis entry key must be a string');
  try { assertSafeKey(raw.key); } catch { throw new PhotoAnalysisCacheError('Invalid media key'); }
  const description = cleanLine(raw.description, MAX_DESCRIPTION, 'description', true);
  const scene = cleanLine(raw.scene, MAX_SCENE, 'scene', true);
  const timeOfDay = raw.timeOfDay;
  if (timeOfDay !== 'day' && timeOfDay !== 'night' && timeOfDay !== 'unknown') {
    throw new PhotoAnalysisCacheError('timeOfDay must be day, night, or unknown');
  }
  if (typeof raw.peopleProminent !== 'boolean') {
    throw new PhotoAnalysisCacheError('peopleProminent must be a boolean');
  }
  const quality = raw.quality;
  if (typeof quality !== 'number' || !Number.isInteger(quality) || quality < 1 || quality > 5) {
    throw new PhotoAnalysisCacheError('quality must be an integer from 1 to 5');
  }
  let duplicateGroup: string | null = null;
  if (raw.duplicateGroup !== null && raw.duplicateGroup !== undefined && raw.duplicateGroup !== '') {
    const group = cleanLine(raw.duplicateGroup, MAX_DUP_GROUP, 'duplicateGroup', false);
    duplicateGroup = group || null;
  }
  return {
    key: raw.key,
    description,
    scene,
    timeOfDay,
    peopleProminent: raw.peopleProminent,
    quality,
    duplicateGroup,
  };
}

export function memoryPhotoAnalysisCache(): PhotoAnalysisCache {
  const rows = new Map<string, PhotoAnalysisValue>();
  const rowKey = (key: string, modelKey: string, promptVersion: number) => `${promptVersion}\0${modelKey}\0${key}`;

  return {
    async lookup(keys, modelKey, promptVersion) {
      const out: Record<string, PhotoAnalysisValue> = {};
      for (const key of keys) {
        const hit = rows.get(rowKey(key, modelKey, promptVersion));
        if (hit) out[key] = { ...hit };
      }
      return out;
    },
    async store(entries, modelKey, promptVersion) {
      for (const entry of entries) {
        rows.set(rowKey(entry.key, modelKey, promptVersion), {
          description: entry.description,
          scene: entry.scene,
          timeOfDay: entry.timeOfDay,
          peopleProminent: entry.peopleProminent,
          quality: entry.quality,
          duplicateGroup: entry.duplicateGroup,
        });
      }
      return entries.length;
    },
    async deleteByKey(key) {
      const suffix = `\0${key}`;
      for (const fullKey of [...rows.keys()]) {
        if (fullKey.endsWith(suffix)) rows.delete(fullKey);
      }
    },
  };
}

export function pgPhotoAnalysisCache(pool: DbPool): PhotoAnalysisCache {
  return {
    async lookup(keys, modelKey, promptVersion) {
      if (keys.length === 0) return {};
      const result = await pool.query<{
        media_key: string;
        description: string;
        scene: string;
        time_of_day: PhotoTimeOfDay;
        people_prominent: boolean;
        quality: number;
        duplicate_group: string | null;
      }>(
        `SELECT media_key, description, scene, time_of_day, people_prominent, quality, duplicate_group
         FROM media_photo_analysis
         WHERE model_key = $1 AND prompt_version = $2 AND media_key = ANY($3::text[])`,
        [modelKey, promptVersion, [...keys]],
      );
      const out: Record<string, PhotoAnalysisValue> = {};
      for (const row of result.rows) {
        out[row.media_key] = {
          description: row.description,
          scene: row.scene,
          timeOfDay: row.time_of_day === 'day' || row.time_of_day === 'night' ? row.time_of_day : 'unknown',
          peopleProminent: Boolean(row.people_prominent),
          quality: Math.max(1, Math.min(5, Math.round(Number(row.quality) || 3))),
          duplicateGroup: row.duplicate_group ?? null,
        };
      }
      return out;
    },
    async store(entries, modelKey, promptVersion) {
      if (entries.length === 0) return 0;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        for (const entry of entries) {
          await client.query(
            `INSERT INTO media_photo_analysis
               (media_key, model_key, prompt_version, description, scene, time_of_day, people_prominent, quality, duplicate_group, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
             ON CONFLICT (media_key, model_key, prompt_version) DO UPDATE SET
               description = EXCLUDED.description,
               scene = EXCLUDED.scene,
               time_of_day = EXCLUDED.time_of_day,
               people_prominent = EXCLUDED.people_prominent,
               quality = EXCLUDED.quality,
               duplicate_group = EXCLUDED.duplicate_group,
               updated_at = now()`,
            [
              entry.key,
              modelKey,
              promptVersion,
              entry.description,
              entry.scene,
              entry.timeOfDay,
              entry.peopleProminent,
              entry.quality,
              entry.duplicateGroup,
            ],
          );
        }
        await client.query('COMMIT');
        return entries.length;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },
    async deleteByKey(key) {
      await pool.query('DELETE FROM media_photo_analysis WHERE media_key = $1', [key]);
    },
  };
}
