import { lstat, mkdir, readdir, readlink, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { readReleaseManifest, RELEASE_STAMP_RE, type ReleaseManifestV1 } from '../../site/src/lib/publication-manifest.js';
import { assertWorkWritable, type WorkCancellationOptions } from './work-cancellation.js';

export type ReleaseObservation =
  | { release: 'none' | 'unknown' }
  | { release: 'known'; manifest: ReleaseManifestV1 };

function missing(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT';
}

/** No error/path/content can escape through this optional diagnostic. */
function warnManifest(): void {
  try { console.warn('Release publication manifest unavailable; publication status may be unknown.'); }
  catch { /* A diagnostic cannot fail a build. */ }
}

/** Read current on every request. Cache only one immutable, validated release. */
export function createReleaseManifestReader(siteDir: string): { read(): Promise<ReleaseObservation> } {
  let cached: ReleaseManifestV1 | undefined;
  return {
    async read() {
      for (let attempt = 0; attempt < 2; attempt++) {
        let stamp: string;
        try {
          const target = resolve(siteDir, await readlink(join(siteDir, 'current')));
          stamp = basename(target);
          if (!RELEASE_STAMP_RE.test(stamp) || target !== resolve(siteDir, 'releases', stamp)) {
            cached = undefined;
            return { release: 'unknown' };
          }
        } catch (error) {
          cached = undefined;
          return { release: missing(error) ? 'none' : 'unknown' };
        }
        if (cached?.stamp === stamp) return { release: 'known', manifest: cached };
        cached = undefined;
        try {
          const manifest = await readReleaseManifest(join(siteDir, 'manifests', `${stamp}.json`), stamp);
          cached = manifest;
          return { release: 'known', manifest };
        } catch (error) {
          // Pruning may have removed the just-observed release. One fresh link
          // observation resolves that race; missing/invalid files are never cached.
          if (attempt === 0 && missing(error)) continue;
          return { release: 'unknown' };
        }
      }
      return { release: 'unknown' };
    },
  };
}

/** Both private sidecars use the same ownership and atomic visibility boundary.
 * Leave temporary files to the next guarded sweep, including after lease loss. */
export async function writeReleaseSidecar(
  siteDir: string, stamp: string, kind: 'publication' | 'media', json: string, work: WorkCancellationOptions,
): Promise<void> {
  if (!RELEASE_STAMP_RE.test(stamp)) throw new Error('Invalid release stamp');
  const directory = join(siteDir, 'manifests');
  const stem = kind === 'media' ? `${stamp}.media` : stamp;
  const temporary = join(directory, `.${stem}.partial`);
  assertWorkWritable(work);
  await mkdir(directory, { recursive: true });
  if (!(await lstat(directory)).isDirectory()) throw new Error('Invalid release manifest directory');
  assertWorkWritable(work);
  await writeFile(temporary, json, { flag: 'wx' });
  assertWorkWritable(work);
  await rename(temporary, join(directory, `${stem}.json`));
}

/** Called after release rename and before current flip; never gates promotion. */
export async function publishReleaseManifest(source: string, siteDir: string, stamp: string, work: WorkCancellationOptions): Promise<void> {
  try {
    const manifest = await readReleaseManifest(source, stamp);
    await writeReleaseSidecar(siteDir, stamp, 'publication', JSON.stringify(manifest), work);
  } catch { warnManifest(); }
}

/** Only call after successful old-release deletion; loss admits no new mutation. */
export async function removeReleaseManifest(siteDir: string, stamp: string, work: WorkCancellationOptions): Promise<void> {
  if (!RELEASE_STAMP_RE.test(stamp)) return;
  const directory = join(siteDir, 'manifests');
  try {
    if (!(await lstat(directory)).isDirectory()) return;
  } catch (error) { if (!missing(error)) warnManifest(); return; }
  for (const suffix of ['.json', '.media.json']) {
    assertWorkWritable(work);
    try { await rm(join(directory, stamp + suffix), { force: true }); }
    catch { warnManifest(); }
  }
}

/** Orphans and SIGKILL temporaries are optional cleanup, never build blockers. */
export async function sweepReleaseManifests(siteDir: string, work: WorkCancellationOptions): Promise<void> {
  try {
    const releases = new Set(await readdir(join(siteDir, 'releases')));
    let current: string | undefined;
    try { current = basename(await readlink(join(siteDir, 'current'))); }
    catch (error) { if (!missing(error)) return; }
    const directory = join(siteDir, 'manifests');
    if (!(await lstat(directory)).isDirectory()) return;
    for (const name of await readdir(directory)) {
      const temporary = name.startsWith('.');
      const stamp = (temporary ? /^\.(.+?)(?:\.media)?\.partial$/ : /^(.+?)(?:\.media)?\.json$/).exec(name)?.[1];
      if (!stamp || !RELEASE_STAMP_RE.test(stamp)) continue;
      if (!temporary && (stamp === current || releases.has(stamp))) continue;
      assertWorkWritable(work);
      await rm(join(directory, name), { force: true });
    }
  } catch (error) { if (!missing(error)) warnManifest(); }
}
