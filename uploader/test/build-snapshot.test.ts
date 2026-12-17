import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { STORY_BODY_SIZES, transformBodyImages } from '../../site/src/lib/body-images.js';
import { writeReleaseManifest } from '../../site/src/lib/publication-manifest.js';
import { renderMarkdown } from '../../site/src/lib/render-markdown.js';
import { createSiteBuilder } from '../src/build.js';
import { withBuildSnapshot } from '../src/build-snapshot.js';
import { readReleaseMedia } from '../src/release-media.js';
import type { IdentityRow } from '../src/site-identity.js';

const identity: IdentityRow = {
  id: true, revision: 1, seed_source: 'neutral', saved_at: null, updated_at: new Date(0),
  site_name: '', author_name: '', canonical_origin: null, localized: {}, social_links: [],
};
const languageRow = { primary_locale: 'en', enabled_locales: ['en', 'de'], locked_at: null, updated_at: new Date(0) };
function capturePool(languageRows: unknown[], databaseSnapshot = '00000003-0000000A-1', identityRow: IdentityRow = identity) {
  const connection = new EventEmitter();
  const release = vi.fn();
  const query = vi.fn(async (sql: string) => {
    if (sql.startsWith('BEGIN ')) return { rows: [] };
    if (sql === "SELECT set_config('idle_in_transaction_session_timeout', $1, true)") return { rows: [] };
    if (sql === 'SELECT pg_export_snapshot() AS snapshot') return { rows: [{ snapshot: databaseSnapshot }] };
    if (sql === 'SELECT * FROM site_identity WHERE id = true') return { rows: [identityRow] };
    if (sql.includes('FROM site_language')) return { rows: languageRows };
    if (sql.includes('FROM site_identity_assets')) return { rows: [] };
    throw new Error(`Unexpected capture query: ${sql}`);
  });
  const client = Object.assign(connection, { release, query });
  const connect = vi.fn(async () => client);
  return { pool: { connect } as unknown as pg.Pool, release, query, connect };
}

describe('build snapshot deadline', () => {
  it.each([0, -1, 1.5, NaN, Infinity, 2_147_483_647 - 30_000 + 1])('rejects unsupported timeout %s before acquisition', async timeoutMs => {
    const fixture = capturePool([languageRow]);
    await expect(withBuildSnapshot(fixture.pool, { timeoutMs }, async () => {})).rejects.toThrow(RangeError);
    expect(fixture.connect).not.toHaveBeenCalled();
  });

  it('accepts the largest deadline with room for finite exporter cleanup', async () => {
    const fixture = capturePool([languageRow]);
    await withBuildSnapshot(fixture.pool, { timeoutMs: 2_147_483_647 - 30_000 }, async snapshot => {
      expect(snapshot.signal.aborted).toBe(false);
    });
    expect(fixture.query).toHaveBeenCalledWith("SELECT set_config('idle_in_transaction_session_timeout', $1, true)", ['2147483647ms']);
  });

  it('counts acquisition against the deadline and destroys a late connection', async () => {
    const fixture = capturePool([languageRow]);
    const acquired = Promise.withResolvers<void>();
    const connect = fixture.connect.getMockImplementation()!;
    fixture.connect.mockImplementationOnce(async () => { await acquired.promise; return connect(); });
    vi.useFakeTimers();
    try {
      const result = expect(withBuildSnapshot(fixture.pool, { timeoutMs: 1 }, async () => {}))
        .rejects.toMatchObject({ name: 'BuildSnapshotTimeoutError', timeoutMs: 1 });
      await vi.advanceTimersByTimeAsync(1);
      await result;
      acquired.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(fixture.query).not.toHaveBeenCalled();
      expect(fixture.release).toHaveBeenCalledExactlyOnceWith(true);
    } finally {
      acquired.resolve();
      vi.useRealTimers();
    }
  });
});

it('inventories generated links and pictures using the canonical origin captured for each promotion', async () => {
  const root = await mkdtemp(join(tmpdir(), 'release-origins-'));
  const siteAppDir = join(root, 'app');
  const releasesRoot = join(root, 'site');
  const row: IdentityRow = { ...identity, canonical_origin: 'https://blog.example' };
  const { pool } = capturePool([languageRow], undefined, row);
  const baseUrl = 'https://img.example';
  const builder = createSiteBuilder({
    pool, siteAppDir, releasesRoot, originRoles: { baseUrl, imgHost: 'img.example' },
    async runBuild(out, manifest) {
      // A later settings save must not change the document base of this build.
      row.canonical_origin = null;
      const html = await transformBodyImages(await renderMarkdown([
        '[Download](/trips/lake-640.webp)',
        `[Hosted](${baseUrl}/trips/shore-640.webp)`,
        `![Mountain](${baseUrl}/trips/mountain)`,
      ].join('\n\n')), { [`${baseUrl}/trips/mountain`]: { width: 900, height: 600 } },
      baseUrl, { locale: 'en', inlineSizes: STORY_BODY_SIZES });
      await mkdir(out, { recursive: true });
      await writeFile(join(out, 'index.html'), html);
      await writeReleaseManifest([], manifest);
    },
  });
  try {
    await mkdir(siteAppDir);
    expect((await builder.build('publish')).ok).toBe(true);
    const served = await readFile(join(releasesRoot, 'current', 'index.html'), 'utf8');
    expect(served).toContain('href="/trips/lake-640.webp"');
    expect(served).toContain('src="https://img.example/trips/mountain-900.webp"');
    expect(await readReleaseMedia(releasesRoot)).toEqual({ release: 'known', keys: new Set(['trips/shore', 'trips/mountain']) });
    expect((await builder.build('rebuild')).ok).toBe(true);
    expect(await readReleaseMedia(releasesRoot)).toEqual({
      release: 'known', keys: new Set(['trips/lake', 'trips/shore', 'trips/mountain']),
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

describe('build language capture integrity', () => {
  it.each([
    { baseUrl: 'https://blog.example', imgHost: 'images.example' },
    { baseUrl: 'https://cdn.example', imgHost: 'BLOG.example:443' },
    { baseUrl: 'https://cdn.example', imgHost: 'user@images.example' },
  ])('refuses captured canonical conflicting with actual image roles %j before invoking the build', async originRoles => {
    const fixture = capturePool([languageRow], undefined, { ...identity, canonical_origin: 'https://blog.example' });
    const consume = vi.fn(async () => {});
    await expect(withBuildSnapshot(fixture.pool, { timeoutMs: 5000, originRoles }, consume))
      .rejects.toMatchObject({ code: 'invalid_identity', field: 'canonicalOrigin' });
    expect(consume).not.toHaveBeenCalled();
    expect(fixture.release).toHaveBeenCalledExactlyOnceWith(true);
  });
  it('captures a normalized canonical separately from the image URL and routing authority', async () => {
    const fixture = capturePool([languageRow], undefined, { ...identity, canonical_origin: 'https://BÜCHER.example:443/' });
    await withBuildSnapshot(fixture.pool, { timeoutMs: 5000,
      originRoles: { baseUrl: 'https://cdn.example', imgHost: 'images.example' } }, async snapshot => {
      expect(snapshot.identity.canonicalOrigin).toBe('https://xn--bcher-kva.example');
      expect(snapshot.language).toEqual({ primary: 'en', locales: ['en', 'de'] });
    });
  });
  it('captures normalized language from the same exporter connection, without history in the child contract', async () => {
    const fixture = capturePool([{ ...languageRow, enabled_locales: ['de', 'en'] }]);
    await withBuildSnapshot(fixture.pool, { timeoutMs: 5000 }, async snapshot => {
      expect(snapshot.language).toEqual({ primary: 'en', locales: ['en', 'de'] });
      expect(snapshot.databaseSnapshot).toBe('00000003-0000000A-1');
      expect(fixture.release).not.toHaveBeenCalled();
    });
    expect(fixture.connect).toHaveBeenCalledTimes(1);
    expect(fixture.query.mock.calls[0]).toEqual(['BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY']);
    expect(fixture.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it.each(['de', 'en'] as const)('excludes disabled localized identity from the %s-only snapshot', async primary => {
    const secondary = primary === 'de' ? 'en' : 'de';
    const localized = {
      tagline: { [primary]: 'Public tagline', [secondary]: 'PRIVATE_DISABLED_TAGLINE' },
      aboutRole: { [primary]: 'Public role', [secondary]: 'PRIVATE_DISABLED_ROLE' },
      aboutGear: { [primary]: 'Public gear', [secondary]: 'PRIVATE_DISABLED_GEAR' },
      studioDescriptor: { [primary]: 'PRIVATE_ADMIN_DESCRIPTOR' },
    };
    const fixture = capturePool(
      [{ ...languageRow, primary_locale: primary, enabled_locales: [primary] }],
      '00000003-0000000A-1',
      { ...identity, localized },
    );
    await withBuildSnapshot(fixture.pool, { timeoutMs: 5000 }, async snapshot => {
      expect(snapshot.language).toEqual({ primary, locales: [primary] });
      expect(snapshot.identity.locales).toEqual([primary]);
      expect(snapshot.identity.tagline).toEqual({ [primary]: 'Public tagline' });
      expect(snapshot.identity.aboutRole).toEqual({ [primary]: 'Public role' });
      expect(snapshot.identity.aboutGear).toEqual({ [primary]: 'Public gear' });
      expect(JSON.stringify(snapshot.identity)).not.toContain('PRIVATE_');
    });
    expect(fixture.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it.each([
    { name: 'missing singleton', rows: [] },
    { name: 'duplicate singleton', rows: [languageRow, languageRow] },
    { name: 'unknown primary', rows: [{ ...languageRow, primary_locale: 'fr' }] },
    { name: 'disabled primary', rows: [{ ...languageRow, enabled_locales: ['de'] }] },
    { name: 'duplicate enabled locale', rows: [{ ...languageRow, enabled_locales: ['en', 'en'] }] },
    { name: 'invalid history', rows: [{ ...languageRow, updated_at: 'not-a-date' }] },
  ])('fails closed for $name and preserves the live release while releasing the exporter', async ({ rows }) => {
    const root = await mkdtemp(join(tmpdir(), 'language-capture-'));
    const siteAppDir = join(root, 'app');
    const releasesRoot = join(root, 'site');
    await mkdir(siteAppDir);
    const runBuild = vi.fn(async (outDir: string) => {
      await mkdir(outDir, { recursive: true });
      await writeFile(join(outDir, 'index.html'), 'previous release');
    });
    const fixture = capturePool(rows);
    try {
      expect((await createSiteBuilder({ siteAppDir, releasesRoot, runBuild }).build('rebuild')).ok).toBe(true);
      runBuild.mockClear();
      const outcome = await createSiteBuilder({ siteAppDir, releasesRoot, runBuild, pool: fixture.pool }).build('rebuild');
      expect(outcome.ok).toBe(false);
      expect(runBuild).not.toHaveBeenCalled();
      expect(fixture.release).toHaveBeenCalledExactlyOnceWith(true);
      expect(await readFile(join(releasesRoot, 'current', 'index.html'), 'utf8')).toBe('previous release');
      expect(await readdir(join(siteAppDir, '.build-tmp')).catch(() => [])).toEqual([]);
      expect((await readdir(join(releasesRoot, 'releases'))).filter(name => name.endsWith('.partial'))).toEqual([]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each([
    { stopped: false, code: 'internal' },
    { stopped: true, code: 'build_stopped' },
  ] as const)('classifies capture failure as $code rather than a release write error', async ({ stopped, code }) => {
    const root = await mkdtemp(join(tmpdir(), 'build-capture-failure-'));
    const fixture = capturePool([languageRow]);
    const controller = new AbortController();
    const runBuild = vi.fn(async () => {});
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    fixture.query.mockImplementationOnce(async () => {
      if (stopped) controller.abort();
      throw Object.assign(new Error('private capture diagnostic'), { code: 'EACCES' });
    });
    const builder = createSiteBuilder({
      siteAppDir: join(root, 'app'), releasesRoot: join(root, 'site'), pool: fixture.pool,
      signal: controller.signal, runBuild,
    });
    try {
      const outcome = await builder.build('rebuild');
      expect(outcome).toMatchObject({ ok: false, attemptId: expect.any(String), code });
      expect(outcome.error).not.toContain('private capture diagnostic');
      expect(runBuild).not.toHaveBeenCalled();
      expect(fixture.release).toHaveBeenCalledExactlyOnceWith(true);
      expect((await builder.status()).last).toMatchObject({ result: 'failed', failure: { code } });
    } finally {
      await builder.quiesce();
      log.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('retains successful promotion when releasing the exported snapshot throws', async () => {
    const root = await mkdtemp(join(tmpdir(), 'build-snapshot-settle-'));
    const fixture = capturePool([languageRow]);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    fixture.release.mockImplementationOnce(() => {
      throw Object.assign(new Error('private snapshot settlement diagnostic'), { code: 'EACCES' });
    });
    const builder = createSiteBuilder({
      siteAppDir: join(root, 'app'), releasesRoot: join(root, 'site'), pool: fixture.pool,
      runBuild: async outDir => {
        await mkdir(outDir, { recursive: true });
        await writeFile(join(outDir, 'index.html'), 'promoted before snapshot settlement');
      },
    });
    try {
      const outcome = await builder.build('publish');
      expect(outcome).toMatchObject({ ok: true, release: outcome.attemptId, liveRelease: outcome.attemptId });
      expect(outcome).not.toHaveProperty('code');
      expect(await readFile(join(root, 'site', 'current', 'index.html'), 'utf8')).toBe('promoted before snapshot settlement');
      expect((await builder.status()).last).toMatchObject({
        result: 'succeeded', release: outcome.attemptId, failure: null, triggers: ['publish'],
      });
      expect(fixture.release).toHaveBeenCalledExactlyOnceWith(true);
      expect(log).toHaveBeenCalled();
    } finally {
      await builder.quiesce();
      log.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(['', 'invalid snapshot', "00000003-0000000A-1'; SELECT 1"] )('never consumes malformed exported snapshot %j', async value => {
    const fixture = capturePool([languageRow], value);
    const consume = vi.fn(async () => {});
    await expect(withBuildSnapshot(fixture.pool, { timeoutMs: 5000 }, consume)).rejects.toThrow();
    expect(consume).not.toHaveBeenCalled();
    expect(fixture.release).toHaveBeenCalledExactlyOnceWith(true);
  });
});
