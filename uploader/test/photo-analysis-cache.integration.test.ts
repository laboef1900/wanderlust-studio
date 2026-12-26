import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dumpDatabase, restoreDatabase } from '../src/backup.js';
import type { DbPool } from '../src/db.js';
import { pgPhotoAnalysisCache } from '../src/media-analysis-cache.js';
import { assertBootstrapOnlyTarget, initializeApplicationSchema } from '../src/onboarding-bootstrap.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('pgPhotoAnalysisCache & onboarding bootstrap schema integration', () => {
  let admin: DbPool;
  let pool: DbPool;
  let schema: string;

  beforeAll(() => {
    admin = new pg.Pool({ connectionString: url });
  });

  beforeEach(async () => {
    schema = 'photo_cache_' + randomUUID().replaceAll('-', '');
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  });

  afterEach(async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  });

  afterAll(async () => {
    await admin.end();
  });

  it('passes onboarding bootstrap validation and persists/updates/isolates cached photo analyses in Postgres', async () => {
    await initializeApplicationSchema(pool, () => {});
    // Verify the fresh schema (including media_photo_analysis) is accepted by onboarding bootstrap checks
    await assertBootstrapOnlyTarget(pool, () => {});

    const cache = pgPhotoAnalysisCache(pool);
    const stored = await cache.store([
      {
        key: 'nyc-1-12-2024-161428-a1',
        description: 'Brooklyn Bridge at dusk',
        scene: 'bridge',
        timeOfDay: 'night',
        peopleProminent: false,
        quality: 5,
        duplicateGroup: 'grp-1',
      },
      {
        key: 'nyc-1-12-2024-161500-a2',
        description: 'Close-up street portrait',
        scene: 'street',
        timeOfDay: 'day',
        peopleProminent: true,
        quality: 4,
        duplicateGroup: null,
      },
    ], 'openai:gpt-4o-mini', 1);
    expect(stored).toBe(2);

    const hits = await cache.lookup(['nyc-1-12-2024-161428-a1', 'nyc-1-12-2024-161500-a2', 'missing-key'], 'openai:gpt-4o-mini', 1);
    expect(hits).toEqual({
      'nyc-1-12-2024-161428-a1': {
        description: 'Brooklyn Bridge at dusk',
        scene: 'bridge',
        timeOfDay: 'night',
        peopleProminent: false,
        quality: 5,
        duplicateGroup: 'grp-1',
      },
      'nyc-1-12-2024-161500-a2': {
        description: 'Close-up street portrait',
        scene: 'street',
        timeOfDay: 'day',
        peopleProminent: true,
        quality: 4,
        duplicateGroup: null,
      },
    });

    // Different modelKey or promptVersion is isolated
    expect(await cache.lookup(['nyc-1-12-2024-161428-a1'], 'anthropic:claude-sonnet', 1)).toEqual({});
    expect(await cache.lookup(['nyc-1-12-2024-161428-a1'], 'openai:gpt-4o-mini', 2)).toEqual({});

    // Re-storing updates existing row idempotently via ON CONFLICT
    await cache.store([{
      key: 'nyc-1-12-2024-161428-a1',
      description: 'Updated description',
      scene: 'skyline',
      timeOfDay: 'day',
      peopleProminent: false,
      quality: 4,
      duplicateGroup: null,
    }], 'openai:gpt-4o-mini', 1);
    const updated = await cache.lookup(['nyc-1-12-2024-161428-a1'], 'openai:gpt-4o-mini', 1);
    expect(updated['nyc-1-12-2024-161428-a1']).toMatchObject({
      description: 'Updated description',
      scene: 'skyline',
      quality: 4,
      duplicateGroup: null,
    });

    // Database restore clears operational media_photo_analysis rows cleanly
    const dir = await mkdtemp(join(await realpath(tmpdir()), 'photo-cache-restore-'));
    try {
      const dump = await dumpDatabase(pool, dir);
      await restoreDatabase(pool, join(dir, dump));
      expect(await cache.lookup(['nyc-1-12-2024-161428-a1', 'nyc-1-12-2024-161500-a2'], 'openai:gpt-4o-mini', 1)).toEqual({});
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
