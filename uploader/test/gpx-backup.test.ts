import { randomUUID } from 'node:crypto';
import { openSync } from 'node:fs';
import { link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { Header } from 'tar';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BackupError, createDbBackup, createRetainedManifestIndex, createRouteManifestPinReader, dumpDatabase, listBackups, listRouteArchives, pruneBackups, readDump,
  sweepOrphanRouteArchives, type Connectable, type Dump,
} from '../src/backup.js';
import {
  createRouteArchive, routeRecoverySummary, validateRouteDumpRows, verifyRouteArchive, type RouteArchiveManifest, type RouteDumpRow,
} from '../src/gpx-backup.js';
import { createGpxFiles, safePairHash, sourceDigest, type GpxFiles } from '../src/gpx-files.js';
import { GPX_LIMITS } from '../public/gpx-geometry.js';
import { identityDumpRow } from './site-identity-fixture.js';
import { DEFAULT_NAVIGATION } from '../../site/src/lib/navigation.js';
import type * as FsModule from 'node:fs';
import type * as ZlibModule from 'node:zlib';
import type * as GpxBackupModule from '../src/gpx-backup.js';

// Pass-through spies on the real decode and open paths of backup.ts.
vi.mock('node:zlib', async (importOriginal) => {
  const actual = await importOriginal<typeof ZlibModule>();
  return { ...actual, gunzipSync: vi.fn(actual.gunzipSync) };
});
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof FsModule>();
  return { ...actual, openSync: vi.fn(actual.openSync) };
});
// A validator backup.ts calls on every v10+ dump, to inject a validator RangeError.
vi.mock('../src/gpx-backup.js', async (importOriginal) => {
  const actual = await importOriginal<typeof GpxBackupModule>();
  return { ...actual, validateRouteDumpRows: vi.fn(actual.validateRouteDumpRows) };
});
const realGunzip = vi.mocked(gunzipSync).getMockImplementation()!;
const realOpen = vi.mocked(openSync).getMockImplementation()!;
const realValidateRoutes = vi.mocked(validateRouteDumpRows).getMockImplementation()!;
const decodes = () => vi.mocked(gunzipSync).mock.calls.length;
// Real files carry real change times; these readings sit far after or before them.
const settled = () => Date.now() + 60_000;
const unsettled = () => Date.now() - 60_000;

const original = Buffer.from('<gpx><trk><trkseg><trkpt lat="1.123456789" lon="2.987654321"/></trkseg></trk></gpx>');
const now = new Date('2026-10-24T12:34:56.789Z');

// These are recovery-boundary fixtures, not parser fixtures: original bytes are
// opaque, and a retained original can legitimately have been damaged on disk.
function route(): RouteDumpRow {
  return { translation_key: randomUUID(), version: randomUUID(), geometry: null,
    source_id: randomUUID(), source_sha256: sourceDigest(original), source_bytes: original.length, updated_at: now.toISOString() };
}
function source(row: RouteDumpRow) {
  return { translationKey: row.translation_key, sourceId: row.source_id, sha256: row.source_sha256, bytes: row.source_bytes };
}
function dump(rows: RouteDumpRow[], routeArchive?: RouteArchiveManifest): Dump {
  return { version: 10, createdAt: now.toISOString(), tables: { users: [],
    posts: rows.flatMap((row) => ['de', 'en'].map((locale) => ({ translation_key: row.translation_key, locale }))),
    post_routes: rows }, ...(routeArchive ? { routeArchive } : {}) };
}
function database(rows: RouteDumpRow[]): Connectable {
  const query = async (sql: string) => ({ rows: sql.includes('to_regclass') ? [{ present: true, journeys: true, locales: true, members: true }]
    : sql.includes('FROM site_language') ? [{
      id: true, primary_locale: 'de', enabled_locales: ['de', 'en'], locked_at: null, updated_at: now.toISOString(),
    }]
    : sql.includes('FROM site_nav') ? [{ id: 1, config: DEFAULT_NAVIGATION, updated_at: now.toISOString() }]
    : sql.includes('FROM post_routes') ? rows.map((row) => ({ ...row }))
    : sql.includes('FROM site_identity ORDER') ? [identityDumpRow()]
    : sql.includes('FROM posts') ? dump(rows).tables.posts.map((row) => ({
      ...row, status: 'draft', omitted: false, published_at: null, published_snapshot: null,
    })) : [] });
  return { query, connect: async () => ({ query, release() {} }) };
}

let root: string;
let files: GpxFiles;
let dir: string;
beforeEach(async () => {
  vi.mocked(gunzipSync).mockImplementation(realGunzip).mockClear();
  vi.mocked(openSync).mockImplementation(realOpen).mockClear();
  vi.mocked(validateRouteDumpRows).mockImplementation(realValidateRoutes);
  root = await mkdtemp(join(await realpath(tmpdir()), 'gpx-backup-unit-'));
  files = createGpxFiles({ storageDir: join(root, 'images') });
  dir = join(root, 'backups');
});
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });

async function saveDump(name: string, value: Dump): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, gzipSync(JSON.stringify(value)));
  return path;
}
async function recoverySet() {
  const row = route();
  await files.writeOriginal(source(row), original);
  const manifest = (await createRouteArchive(files, dir, [row], now))!;
  const path = await saveDump('db-20261024-123456.json.gz', dump([row], manifest));
  return { row, manifest, path };
}

describe('private route recovery archives and retained-manifest pins', () => {
  it('clears the previous recovery claim during a failed new dump and restores it after a successful retry', async () => {
    const row = route();
    await files.writeOriginal(source(row), original);
    const db = database([row]);
    const backup = createDbBackup({ db, dir, routeFiles: files, retention: () => 5 });
    const successful = await backup.runNow();
    expect(successful.lastError).toBeUndefined();
    expect(successful.routeRecovery).toEqual({ status: 'complete', present: 1, missing: 0, corrupt: 0, unreadable: 0, oversized: 0 });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const connect = vi.spyOn(db, 'connect').mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      throw new Error('synthetic database unavailable');
    });
    const failedAttempt = backup.runNow();
    await entered.promise;
    const during = backup.state();
    release.resolve();
    const failed = await failedAttempt;
    expect(during.routeRecovery).toBeUndefined();
    expect(failed.lastError).toBe('synthetic database unavailable');
    expect(failed.lastSuccessAt).toBe(successful.lastSuccessAt);
    expect(failed.routeRecovery).toBeUndefined();
    expect(backup.state().routeRecovery).toBeUndefined();
    expect(backup.list()).toHaveLength(1);
    expect(backup.listRouteArchives()).toHaveLength(1);
    connect.mockRestore();
    const retried = await backup.runNow();
    expect(retried.lastError).toBeUndefined();
    expect(retried.routeRecovery).toEqual(successful.routeRecovery);
    expect(backup.state().routeRecovery).toEqual(successful.routeRecovery);
    expect(backup.list()).toHaveLength(2);
  });

  it.each(['complete', 'degraded'] as const)('preserves this run’s %s recovery evidence when later retention fails', async (status) => {
    const row = route();
    await files.writeOriginal(source(row), original);
    if (status === 'degraded') await files.removeOriginal(source(row));
    const backup = createDbBackup({
      db: database([row]), dir, routeFiles: files,
      retention: () => { throw new Error('synthetic retention failure'); },
    });
    const result = await backup.runNow();
    expect(result.lastError).toBe('prune failed: synthetic retention failure');
    expect(result.lastSuccessAt).toBeTruthy();
    expect(result.routeRecovery).toEqual({
      status, present: status === 'complete' ? 1 : 0, missing: status === 'degraded' ? 1 : 0,
      corrupt: 0, unreadable: 0, oversized: 0,
    });
    expect(backup.state().routeRecovery).toEqual(result.routeRecovery);
    const saved = backup.list();
    expect(saved).toHaveLength(1);
    const path = join(dir, saved[0]!.name);
    const manifest = readDump(path).routeArchive!;
    await verifyRouteArchive(path, manifest, [row]);
  });

  it('retains completed recovery evidence when ownership is lost immediately after dump publication', async () => {
    const row = route();
    await files.writeOriginal(source(row), original);
    let writable = true;
    const gate = files.gate.runExclusive.bind(files.gate);
    files.gate.runExclusive = async <T>(fn: () => Promise<T>): Promise<T> => {
      const result = await gate(fn);
      writable = false;
      return result;
    };
    const backup = createDbBackup({ db: database([row]), dir, routeFiles: files, retention: () => 5, isWritable: () => writable });
    const result = await backup.runNow();
    expect(result.lastError).toBe('storage_read_only');
    expect(result.lastSuccessAt).toBeTruthy();
    expect(result.routeRecovery).toEqual({ status: 'complete', present: 1, missing: 0, corrupt: 0, unreadable: 0, oversized: 0 });
    const path = join(dir, backup.list()[0]!.name);
    await verifyRouteArchive(path, readDump(path).routeArchive!, [row]);
  });

  it('preserves bounded corrupt and empty bytes, omits unavailable bytes, and pins only unarchived salvageable sources', async () => {
    const rows = Array.from({ length: 6 }, route);
    for (const row of rows) await files.writeOriginal(source(row), original);
    const pathOf = (row: RouteDumpRow) => join(files.root, 'originals', safePairHash(row.translation_key), `${row.source_id}.gpx`);
    const damaged = Buffer.from('bounded damaged private source');
    await writeFile(pathOf(rows[1]!), damaged);
    await writeFile(pathOf(rows[2]!), Buffer.alloc(0));
    await rm(pathOf(rows[3]!));
    await writeFile(pathOf(rows[5]!), Buffer.alloc(GPX_LIMITS.fileBytes + 1));
    const inspect = files.inspectOriginal.bind(files);
    vi.spyOn(files, 'inspectOriginal').mockImplementation((value) => value.sourceId === rows[4]!.source_id
      ? Promise.resolve({ state: 'unreadable' }) : inspect(value));
    const manifest = (await createRouteArchive(files, dir, rows, now))!;
    const path = await saveDump('db-20261024-123456.json.gz', dump(rows, manifest));
    expect(readDump(path).routeArchive).toEqual(manifest);
    expect(manifest.originals.map((entry) => entry.state)).toEqual(['present', 'corrupt', 'corrupt', 'missing', 'unreadable', 'oversized']);
    expect(routeRecoverySummary(manifest)).toEqual({ status: 'degraded', present: 1, corrupt: 2, missing: 1, unreadable: 1, oversized: 1 });
    const recovered = new Map<string, Buffer>();
    await verifyRouteArchive(path, manifest, rows, async (entry, bytes) => { recovered.set(entry.sourceId, bytes); });
    expect([...recovered.keys()]).toEqual(rows.slice(0, 3).map((row) => row.source_id));
    expect(recovered.get(rows[0]!.source_id)).toEqual(original);
    expect(recovered.get(rows[1]!.source_id)).toEqual(damaged);
    expect(recovered.get(rows[2]!.source_id)).toEqual(Buffer.alloc(0));
    expect(await createRouteManifestPinReader(dir)()).toEqual(new Set([rows[4]!.source_id, rows[5]!.source_id]));
  });

  it.each(['payload', 'truncated', 'hash', 'unsafe-path', 'symlink-member', 'extra-member', 'nonzero-tail'] as const)(
    'rejects a %s archive even when attacker-controlled outer metadata is recomputed', async (kind) => {
      const { row, manifest, path } = await recoverySet();
      let bytes = await readFile(join(dir, manifest.name));
      if (kind === 'payload') bytes[512] = bytes[512]! ^ 1;
      if (kind === 'truncated') bytes = bytes.subarray(0, bytes.length - 1);
      if (kind === 'hash') manifest.sha256 = '0'.repeat(64);
      if (kind === 'unsafe-path' || kind === 'symlink-member') {
        const header = new Header({ path: kind === 'unsafe-path' ? '../escape.gpx' : `${safePairHash(row.translation_key)}/${row.source_id}.gpx`,
          type: kind === 'symlink-member' ? 'SymbolicLink' : 'File', linkpath: kind === 'symlink-member' ? '../escape.gpx' : '',
          size: original.length, mode: 0o600 });
        bytes.fill(0, 0, 512); header.encode(bytes);
      }
      if (kind === 'extra-member') {
        const header = Buffer.alloc(512);
        new Header({ path: 'unexpected.gpx', type: 'File', size: 0, mode: 0o600 }).encode(header);
        bytes = Buffer.concat([bytes.subarray(0, -1024), header, Buffer.alloc(1024)]);
      }
      if (kind === 'nonzero-tail') bytes[bytes.length - 1] = 1;
      if (kind !== 'hash') manifest.sha256 = sourceDigest(bytes);
      await writeFile(join(dir, manifest.name), bytes);
      await expect(verifyRouteArchive(path, manifest, [row])).rejects.toThrow();
      expect((await files.inspectOriginal(source(row))).bytes).toEqual(original);
    },
  );

  it('rejects an archive replaced by a symlink rather than following it', async () => {
    const { row, manifest, path } = await recoverySet();
    const archive = join(dir, manifest.name);
    const outside = join(root, 'outside.tar');
    await writeFile(outside, await readFile(archive));
    await rm(archive); await symlink(outside, archive);
    await expect(verifyRouteArchive(path, manifest, [row])).rejects.toThrow();
    expect(await readFile(outside)).toHaveLength(manifest.bytes);
  });

  it.each(['pairHash', 'sourceId', 'expectedSha256', 'expectedBytes'] as const)(
    'rejects manifest %s that does not identify the dumped original', async (field) => {
      const { manifest, path } = await recoverySet();
      const value = readDump(path);
      const entry = manifest.originals[0]!;
      if (field === 'sourceId') entry.sourceId = randomUUID();
      else if (field === 'expectedBytes') entry.expectedBytes++;
      else entry[field] = '0'.repeat(64);
      value.routeArchive = manifest;
      await saveDump('db-20261024-123456.json.gz', value);
      expect(() => readDump(path)).toThrow();
    },
  );

  it('retains shared archives until the last referring dump expires, then releases cached pins', async () => {
    const row = route(); await files.writeOriginal(source(row), original);
    const inspect = vi.spyOn(files, 'inspectOriginal').mockResolvedValue({ state: 'unreadable' });
    const manifest = (await createRouteArchive(files, dir, [row], now))!;
    const value = dump([row], manifest);
    await saveDump('db-20261024-123456.json.gz', value);
    await saveDump('db-20261024-123457.json.gz', value);
    const pins = createRouteManifestPinReader(dir);
    expect(await pins()).toEqual(new Set([row.source_id]));
    expect(pruneBackups(dir, 1)).toEqual(['db-20261024-123456.json.gz']);
    expect(listRouteArchives(dir).map((entry) => entry.name)).toEqual([manifest.name]);
    expect(await pins()).toEqual(new Set([row.source_id]));
    inspect.mockRestore();
    const complete = (await createRouteArchive(files, dir, [row], new Date(now.getTime() + 2000)))!;
    await saveDump('db-20261024-123458.json.gz', dump([row], complete));
    pruneBackups(dir, 1);
    expect(listRouteArchives(dir).map((entry) => entry.name)).toEqual([complete.name]);
    expect(await pins()).toEqual(new Set());
  });

  it('advertises only completed recovery sets and expires only old unreferenced archives', async () => {
    const { row, manifest } = await recoverySet();
    const orphan = (await createRouteArchive(files, dir, [row], now))!;
    const fresh = (await createRouteArchive(files, dir, [row], now))!;
    const clock = new Date();
    const old = new Date(clock.getTime() - 3_600_001);
    await utimes(join(dir, manifest.name), old, old);
    await utimes(join(dir, orphan.name), old, old);
    await utimes(join(dir, fresh.name), clock, clock);
    expect(listRouteArchives(dir).map((entry) => entry.name)).toEqual([manifest.name]);
    expect(sweepOrphanRouteArchives(dir, clock.getTime())).toEqual([orphan.name]);
    expect(await readFile(join(dir, manifest.name))).toHaveLength(manifest.bytes);
    expect(await readFile(join(dir, fresh.name))).toHaveLength(fresh.bytes);
    await expect(readFile(join(dir, orphan.name))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('preserves incomplete archives when a retained dump cannot be read', async () => {
    const { row, path } = await recoverySet();
    const orphan = (await createRouteArchive(files, dir, [row], now))!;
    const clock = new Date();
    const old = new Date(clock.getTime() - 3_600_001);
    await utimes(join(dir, orphan.name), old, old);
    await writeFile(path, 'damaged private dump');
    expect(() => sweepOrphanRouteArchives(dir, clock.getTime())).toThrow();
    expect(listRouteArchives(dir)).toEqual([]);
    expect(await readFile(join(dir, orphan.name))).toHaveLength(orphan.bytes);
  });

  it('fails closed on a changed cached manifest without pruning any recovery artifacts', async () => {
    const { manifest, path } = await recoverySet();
    const index = createRetainedManifestIndex(dir, settled);
    const pins = createRouteManifestPinReader(dir, index);
    expect(await pins()).toEqual(new Set());
    expect(await pins()).toEqual(new Set());
    // The second read was a cache hit.
    expect(decodes()).toBe(1);
    expect(index.size).toBe(1);
    await writeFile(path, 'not a gzip recovery set');
    await expect(pins()).rejects.toThrow();
    expect(() => pruneBackups(dir, 0, index)).toThrow();
    expect(() => pruneBackups(dir, 0)).toThrow();
    expect(listBackups(dir)).toHaveLength(1);
    expect(await readFile(join(dir, manifest.name))).toHaveLength(manifest.bytes);
  });
});

describe('retained manifest index', () => {
  const plain = (name: string) => saveDump(name, dump([]));
  const names = () => listBackups(dir).map((file) => file.name);
  async function oldArchive(row: RouteDumpRow) {
    const archive = (await createRouteArchive(files, dir, [row], now))!;
    const old = new Date(Date.now() - 3_600_001);
    await utimes(join(dir, archive.name), old, old);
    return archive;
  }

  it('decodes an unchanged set once after the two-second rule and returns the uncached listing', async () => {
    const { manifest } = await recoverySet();
    await plain('db-20261024-123457.json.gz');
    await plain('db-20261024-123458.json.gz');
    const index = createRetainedManifestIndex(dir, settled);
    const backup = createDbBackup({ db: database([]), dir, retention: () => 5, manifests: index });
    expect(backup.listRouteArchives()).toEqual(listRouteArchives(dir));
    expect(decodes()).toBe(6);
    vi.mocked(gunzipSync).mockClear();
    expect(backup.listRouteArchives().map((file) => file.name)).toEqual([manifest.name]);
    expect(decodes()).toBe(0);
    expect(await createRouteManifestPinReader(dir, index)()).toEqual(new Set());
    expect(decodes()).toBe(0);
  });

  it('reads again inside the two-second window, timed from the fstat however long decoding takes', async () => {
    const { manifest } = await recoverySet();
    let clock = Date.now() - 60_000;
    // Decoding takes two minutes on this clock.
    vi.mocked(gunzipSync).mockImplementation((...args) => { clock += 120_000; return realGunzip(...args); });
    const index = createRetainedManifestIndex(dir, () => clock);
    listRouteArchives(dir, index);
    expect(decodes()).toBe(1);
    expect(index.size).toBe(0);
    // The reading taken at the fstat was before the change time plus two seconds.
    listRouteArchives(dir, index);
    expect(decodes()).toBe(2);
    // The re-read observed the file well after its change time.
    expect(listRouteArchives(dir, index).map((file) => file.name)).toEqual([manifest.name]);
    expect(decodes()).toBe(2);
    expect(index.size).toBe(1);
    await plain('db-20261024-123457.json.gz');
    const inside = createRetainedManifestIndex(dir, unsettled);
    vi.mocked(gunzipSync).mockImplementation(realGunzip).mockClear();
    for (let call = 0; call < 3; call++) listRouteArchives(dir, inside);
    expect(decodes()).toBe(6);
    expect(inside.size).toBe(0);
  });

  it('reads only an added, replaced or touched dump, drops removed and pruned ones, and never serves older facts', async () => {
    const { manifest, path } = await recoverySet();
    await plain('db-20261024-123457.json.gz');
    const index = createRetainedManifestIndex(dir, settled);
    const list = () => listRouteArchives(dir, index).map((file) => file.name);
    const delta = (run: () => unknown) => { vi.mocked(gunzipSync).mockClear(); run(); return decodes(); };
    expect(delta(list)).toBe(2);
    await plain('db-20261024-123458.json.gz');
    expect(delta(list)).toBe(1);
    // Replaced by rename: same bytes, new inode.
    const staged = join(root, 'staged.json.gz');
    await writeFile(staged, await readFile(path));
    await rename(staged, path);
    expect(delta(list)).toBe(1);
    expect(list()).toEqual([manifest.name]);
    // Rewritten in place with a different size: the archive is no longer referenced.
    await writeFile(path, gzipSync(JSON.stringify(dump([]))));
    expect(delta(list)).toBe(1);
    expect(list()).toEqual([]);
    // Touched only.
    await utimes(join(dir, 'db-20261024-123457.json.gz'), new Date(), new Date());
    expect(delta(list)).toBe(1);
    expect(index.size).toBe(3);
    await rm(join(dir, 'db-20261024-123458.json.gz'));
    expect(delta(list)).toBe(0);
    expect(names()).toEqual(['db-20261024-123457.json.gz', 'db-20261024-123456.json.gz']);
    expect(index.size).toBe(2);
    expect(pruneBackups(dir, 1, index)).toEqual(['db-20261024-123456.json.gz']);
    expect(index.size).toBe(1);
  });

  it('remembers byte-determined decode failures and retries transient ones', async () => {
    const { manifest } = await recoverySet();
    const valid = gzipSync(JSON.stringify(dump([])));
    await writeFile(join(dir, 'db-20261024-123457.json.gz'), valid.subarray(0, valid.length - 8));
    await writeFile(join(dir, 'db-20261024-123458.json.gz'), gzipSync('{"version":'));
    await saveDump('db-20261024-123459.json.gz', { ...dump([]), version: 999 });
    const index = createRetainedManifestIndex(dir, settled);
    expect(listRouteArchives(dir, index).map((file) => file.name)).toEqual([manifest.name]);
    expect(decodes()).toBe(4);
    expect(index.size).toBe(4);
    expect(listRouteArchives(dir, index).map((file) => file.name)).toEqual([manifest.name]);
    expect(() => pruneBackups(dir, 0, index)).toThrow(new BackupError('unsupported dump version 999'));
    expect(decodes()).toBe(4);
    for (const name of ['db-20261024-123457.json.gz', 'db-20261024-123458.json.gz', 'db-20261024-123459.json.gz']) await rm(join(dir, name));
    // An allocation failure says nothing about the bytes.
    vi.mocked(gunzipSync).mockClear();
    await rename(join(dir, 'db-20261024-123456.json.gz'), join(dir, 'db-20261024-123500.json.gz'));
    vi.mocked(gunzipSync).mockImplementationOnce(() => { throw new RangeError('Array buffer allocation failed'); });
    expect(() => pruneBackups(dir, 0, index)).toThrow(new BackupError('Cannot read backup dump.'));
    expect(index.size).toBe(0);
    expect(names()).toEqual(['db-20261024-123500.json.gz']);
    expect(listRouteArchives(dir, index).map((file) => file.name)).toEqual([manifest.name]);
    expect(decodes()).toBe(2);
    expect(index.size).toBe(1);
  });

  it('remembers a dump whose validator throws a non-BackupError, without quoting it', async () => {
    const { row, manifest } = await recoverySet();
    const orphan = await oldArchive(row);
    const name = await dumpDatabase(database([]), dir, new Date('2026-10-24T12:35:00.000Z'));
    const path = join(dir, name);
    const value = JSON.parse(realGunzip(await readFile(path)).toString('utf8')) as Dump;
    value.tables.site_nav = [null as unknown as Record<string, unknown>];
    await writeFile(path, gzipSync(JSON.stringify(value)));
    // Restore and the CLI keep the authoritative read and still refuse this dump.
    expect(() => readDump(path)).toThrow();
    vi.mocked(gunzipSync).mockClear();
    const index = createRetainedManifestIndex(dir, settled);
    expect(() => index.facts(name)).toThrow(new BackupError('Cannot read backup dump.'));
    expect(index.size).toBe(1);
    expect(listRouteArchives(dir, index).map((file) => file.name)).toEqual([manifest.name]);
    await expect(createRouteManifestPinReader(dir, index)()).rejects.toThrow(new BackupError('Cannot read backup dump.'));
    expect(() => sweepOrphanRouteArchives(dir, Date.now(), index)).toThrow(new BackupError('Cannot read backup dump.'));
    expect(() => pruneBackups(dir, 0, index)).toThrow(new BackupError('Cannot read backup dump.'));
    expect(decodes()).toBe(2);
    expect(names()).toEqual([name, 'db-20261024-123456.json.gz']);
    expect(await readFile(join(dir, manifest.name))).toHaveLength(manifest.bytes);
    expect(await readFile(join(dir, orphan.name))).toHaveLength(orphan.bytes);
  });

  it('retries a dump whose validator throws a RangeError', async () => {
    const { manifest } = await recoverySet();
    const index = createRetainedManifestIndex(dir, settled);
    vi.mocked(validateRouteDumpRows).mockImplementationOnce(() => { throw new RangeError('Maximum call stack size exceeded'); });
    expect(() => pruneBackups(dir, 0, index)).toThrow(new BackupError('Cannot read backup dump.'));
    expect(index.size).toBe(0);
    expect(names()).toEqual(['db-20261024-123456.json.gz']);
    expect(listRouteArchives(dir, index).map((file) => file.name)).toEqual([manifest.name]);
    expect(decodes()).toBe(2);
    expect(index.size).toBe(1);
  });

  it('refuses an index built for another directory before reading or deleting anything', async () => {
    const { row, manifest } = await recoverySet();
    const orphan = await oldArchive(row);
    await plain('db-20261024-123457.json.gz');
    const other = createRetainedManifestIndex(join(root, 'elsewhere'), settled);
    const refusal = new BackupError('Retained manifest index belongs to another backup directory.');
    expect(() => sweepOrphanRouteArchives(dir, Date.now(), other)).toThrow(refusal);
    expect(() => pruneBackups(dir, 0, other)).toThrow(refusal);
    expect(() => listRouteArchives(dir, other)).toThrow(refusal);
    expect(() => createRouteManifestPinReader(dir, other)).toThrow(refusal);
    expect(() => createDbBackup({ db: database([]), dir, retention: () => 0, manifests: other })).toThrow(refusal);
    expect(decodes()).toBe(0);
    expect(names()).toEqual(['db-20261024-123457.json.gz', 'db-20261024-123456.json.gz']);
    expect(await readFile(join(dir, manifest.name))).toHaveLength(manifest.bytes);
    expect(await readFile(join(dir, orphan.name))).toHaveLength(orphan.bytes);
    expect(listRouteArchives(dir, createRetainedManifestIndex(`${dir}/`, settled)).map((file) => file.name)).toEqual([manifest.name]);
  });

  it.each(['same', 'different'] as const)('fails closed when a cached dump is swapped for undecodable bytes of %s size', async (size) => {
    const { row, manifest, path } = await recoverySet();
    const orphan = await oldArchive(row);
    const index = createRetainedManifestIndex(dir, settled);
    const pins = createRouteManifestPinReader(dir, index);
    expect(await pins()).toEqual(new Set());
    expect(index.size).toBe(1);
    const length = (await readFile(path)).length;
    await writeFile(path, size === 'same' ? Buffer.alloc(length, 0x41) : Buffer.from('undecodable'));
    expect((await readFile(path)).length === length).toBe(size === 'same');
    await expect(pins()).rejects.toThrow(BackupError);
    expect(() => sweepOrphanRouteArchives(dir, Date.now(), index)).toThrow(BackupError);
    expect(() => pruneBackups(dir, 0, index)).toThrow(BackupError);
    expect(listRouteArchives(dir, index)).toEqual([]);
    expect(decodes()).toBe(2);
    expect(names()).toEqual(['db-20261024-123456.json.gz']);
    expect(await readFile(join(dir, manifest.name))).toHaveLength(manifest.bytes);
    expect(await readFile(join(dir, orphan.name))).toHaveLength(orphan.bytes);
  });

  it.each(['hard link', 'symlink'] as const)('distrusts a cached dump that becomes a %s until the link is removed', async (kind) => {
    const { row, manifest, path } = await recoverySet();
    const orphan = await oldArchive(row);
    const index = createRetainedManifestIndex(dir, settled);
    const pins = createRouteManifestPinReader(dir, index);
    expect(listRouteArchives(dir, index).map((file) => file.name)).toEqual([manifest.name]);
    expect(index.size).toBe(1);
    const elsewhere = join(root, 'elsewhere.json.gz');
    if (kind === 'hard link') await link(path, elsewhere);
    else { await rename(path, elsewhere); await symlink(elsewhere, path); }
    expect(listRouteArchives(dir, index)).toEqual([]);
    await expect(pins()).rejects.toThrow(new BackupError('Invalid private route backup manifest.'));
    expect(() => sweepOrphanRouteArchives(dir, Date.now(), index)).toThrow(new BackupError('Cannot read backup dump.'));
    expect(() => pruneBackups(dir, 0, index)).toThrow(new BackupError('Cannot read backup dump.'));
    expect(decodes()).toBe(1);
    expect(names()).toEqual(['db-20261024-123456.json.gz']);
    expect(await readFile(join(dir, manifest.name))).toHaveLength(manifest.bytes);
    expect(await readFile(join(dir, orphan.name))).toHaveLength(orphan.bytes);
    if (kind === 'hard link') await rm(elsewhere);
    else { await rm(path); await rename(elsewhere, path); }
    expect(listRouteArchives(dir, index).map((file) => file.name)).toEqual([manifest.name]);
    expect(await pins()).toEqual(new Set());
    expect(decodes()).toBe(2);
  });

  it('retries an unreadable dump on every call without remembering the I/O failure', async () => {
    const { row, manifest, path } = await recoverySet();
    const orphan = await oldArchive(row);
    let failing = true;
    vi.mocked(openSync).mockImplementation((file, ...args) => {
      if (failing && file === path) throw Object.assign(new Error('synthetic I/O failure'), { code: 'EIO' });
      return realOpen(file, ...args);
    });
    const opens = () => vi.mocked(openSync).mock.calls.filter(([file]) => file === path).length;
    const index = createRetainedManifestIndex(dir, settled);
    const pins = createRouteManifestPinReader(dir, index);
    for (let call = 1; call <= 3; call++) {
      expect(listRouteArchives(dir, index)).toEqual([]);
      await expect(pins()).rejects.toThrow(BackupError);
      expect(() => sweepOrphanRouteArchives(dir, Date.now(), index)).toThrow(BackupError);
      expect(() => pruneBackups(dir, 0, index)).toThrow(BackupError);
      expect(opens()).toBe(4 * call);
    }
    expect(decodes()).toBe(0);
    expect(names()).toEqual([path.slice(dir.length + 1)]);
    expect(await readFile(join(dir, orphan.name))).toHaveLength(orphan.bytes);
    failing = false;
    expect(listRouteArchives(dir, index).map((file) => file.name)).toEqual([manifest.name]);
    expect(decodes()).toBe(1);
  });

  it('decodes a damaged dump once, never advertises it, and keeps sweep and prune fail-closed', async () => {
    const { row, manifest } = await recoverySet();
    const orphan = await oldArchive(row);
    const damaged = await saveDump('db-20261024-123457.json.gz', dump([]));
    await writeFile(damaged, 'damaged private dump');
    const index = createRetainedManifestIndex(dir, settled);
    expect(listRouteArchives(dir, index).map((file) => file.name)).toEqual([manifest.name]);
    expect(decodes()).toBe(2);
    vi.mocked(gunzipSync).mockClear();
    expect(listRouteArchives(dir, index).map((file) => file.name)).toEqual([manifest.name]);
    expect(() => sweepOrphanRouteArchives(dir, Date.now(), index)).toThrow(new BackupError('Cannot read backup dump.'));
    expect(() => pruneBackups(dir, 0, index)).toThrow(new BackupError('Cannot read backup dump.'));
    await expect(createRouteManifestPinReader(dir, index)()).rejects.toThrow(new BackupError('Cannot read backup dump.'));
    const backup = createDbBackup({ db: database([]), dir, retention: () => 5, manifests: index });
    expect(backup.sweepTempFiles()).toEqual([]);
    expect(decodes()).toBe(0);
    expect(names()).toEqual(['db-20261024-123457.json.gz', 'db-20261024-123456.json.gz']);
    expect(await readFile(join(dir, manifest.name))).toHaveLength(manifest.bytes);
    expect(await readFile(join(dir, orphan.name))).toHaveLength(orphan.bytes);
    // A repaired file has a new identity and is trusted again.
    await writeFile(damaged, gzipSync(JSON.stringify(dump([]))));
    expect(sweepOrphanRouteArchives(dir, Date.now(), index)).toEqual([orphan.name]);
    expect(decodes()).toBe(1);
  });

  it('retains shared archives until the last referring dump is pruned', async () => {
    const row = route(); await files.writeOriginal(source(row), original);
    const inspect = vi.spyOn(files, 'inspectOriginal').mockResolvedValue({ state: 'unreadable' });
    const manifest = (await createRouteArchive(files, dir, [row], now))!;
    await saveDump('db-20261024-123456.json.gz', dump([row], manifest));
    await saveDump('db-20261024-123457.json.gz', dump([row], manifest));
    const index = createRetainedManifestIndex(dir, settled);
    const pins = createRouteManifestPinReader(dir, index);
    expect(await pins()).toEqual(new Set([row.source_id]));
    expect(pruneBackups(dir, 1, index)).toEqual(['db-20261024-123456.json.gz']);
    expect(listRouteArchives(dir, index).map((entry) => entry.name)).toEqual([manifest.name]);
    expect(await pins()).toEqual(new Set([row.source_id]));
    expect(decodes()).toBe(2);
    inspect.mockRestore();
    const complete = (await createRouteArchive(files, dir, [row], new Date(now.getTime() + 2000)))!;
    await saveDump('db-20261024-123458.json.gz', dump([row], complete));
    expect(pruneBackups(dir, 1, index)).toEqual(['db-20261024-123457.json.gz']);
    expect(decodes()).toBe(3);
    expect(listRouteArchives(dir, index).map((entry) => entry.name)).toEqual([complete.name]);
    await expect(readFile(join(dir, manifest.name))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await pins()).toEqual(new Set());
    expect(decodes()).toBe(3);
  });

  it('decodes nothing for a missing or empty directory', async () => {
    const index = createRetainedManifestIndex(dir, settled);
    const pins = createRouteManifestPinReader(dir, index);
    for (const prepare of [async () => {}, () => mkdir(dir)]) {
      await prepare();
      expect(listRouteArchives(dir, index)).toEqual([]);
      expect(sweepOrphanRouteArchives(dir, Date.now(), index)).toEqual([]);
      expect(pruneBackups(dir, 0, index)).toEqual([]);
      expect(await pins()).toEqual(new Set());
    }
    expect(decodes()).toBe(0);
  });

  it('holds only the route archive name and pinned source ids, never dump tables', async () => {
    const row = route(); await files.writeOriginal(source(row), original);
    vi.spyOn(files, 'inspectOriginal').mockResolvedValue({ state: 'oversized' });
    const manifest = (await createRouteArchive(files, dir, [row], now))!;
    const sentinel = `private-${randomUUID()}`;
    const value = dump([row], manifest);
    value.tables.users = [{ username: sentinel, password_hash: sentinel }];
    await saveDump('db-20261024-123456.json.gz', value);
    const index = createRetainedManifestIndex(dir, settled);
    const facts = index.facts('db-20261024-123456.json.gz');
    expect(facts).toStrictEqual({ routeArchive: manifest.name, pins: [row.source_id] });
    expect(JSON.stringify(facts)).not.toContain(sentinel);
    expect(Object.isFrozen(facts) && Object.isFrozen(facts.pins)).toBe(true);
    // The retained entry is this object, not a decoded dump.
    expect(index.facts('db-20261024-123456.json.gz')).toBe(facts);
    expect(decodes()).toBe(1);
  });
});
